"""
Runs Hugging Face diffusers pipelines for the PiCreation diffusers plugin, keeping the last model loaded between runs.

The protocol is one JSON object per line: requests `{id, method, params}` on stdin; on stdout answers `{id, result}` or
`{id, error: {code, message, data?}}`, and `{id, event, ...}` events of a running request. stdout carries nothing else,
so whatever the libraries print goes to stderr, which the kernel writes to the app's log. The server exits when stdin
closes, which the kernel does when it stops the server and when it is gone itself.

Methods: `hello`; `generate`, `generate_video`, `remove_background`, `segment`, `layered` and `relight`, one at a time, each answered when its
picture or video is written with the GPU memory the process keeps (`reserved`, bytes); `unload`, which lets go of the
model and its memory, answered once it is free, after the run going on if there is one; `cancel {id}`; `shutdown`. A
`generate` with `init` redraws that picture, with `mask` too only where the mask is white; one with `reference` changes
that picture as the prompt says, on a model that edits by instruction; one with `preview` rewrites that PNG now and then
while it samples, and its progress event then says `preview: true`; its `vram` (`auto`, `low`, `lowest`) is how its
model may be placed, and its `out_of_memory` error's `data.placed` (`gpu`, `model`, `sequential`, `group`) how it was.
`loras` are `{path, strength}` for the model's family; a LoRA stays loaded while runs name it and is unloaded by the
first that does not. `generate_video` takes `preview` (Wan's middle frame) and `vram` as `generate` does, loads
`model.path` as the diffusers pipeline class `model.cls`, starts from the picture `first` and ends on `last` when given,
encodes `frames` frames at `fps` to `output` (MP4) with the FFmpeg at `ffmpeg`, writes the first frame to `poster`, and
answers with the seed, size, frames and fps it made; one that would not fit the GPU even in groups of layers fails
before it reaches the GPU with `too_large`, whose `data` has the memory it `needed`, the GPU's `total`, and its `width`,
`height` and `frames`.
`remove_background` cuts the subject of `input` out onto transparency with a BiRefNet model; `segment` writes a mask,
white on the object, of what `points` (`{x, y, include}` in the picture's pixels) pick out of `input` with a SAM 2
model.
"""

import ctypes
import functools
import gc
import hashlib
import importlib.util
import inspect
import json
import os
import random
import re
import subprocess
import sys
import threading
import time
import traceback

# The protocol gets its own copy of stdout; fd 1 then points at stderr, so stray prints never break a line.
protocol = os.fdopen(os.dup(1), "w", buffering=1, encoding="utf-8")
os.dup2(2, 1)
sys.stdout = sys.stderr

import warnings  # noqa: E402

import diffusers  # noqa: E402
import numpy  # noqa: E402
import psutil  # noqa: E402
import torch  # noqa: E402
import torch.nn.functional as F  # noqa: E402
import transformers  # noqa: E402
from diffusers.hooks import apply_group_offloading  # noqa: E402
from diffusers.pipelines.ltx.pipeline_ltx_condition import LTXVideoCondition  # noqa: E402
from PIL import Image  # noqa: E402
from safetensors.torch import load_file  # noqa: E402

# Progress shows in the app, not as bars in the log; deprecation notices are for whoever upgrades the lock, not the user.
diffusers.utils.logging.disable_progress_bar()
if os.getenv("HF_HUB_OFFLINE") == "1":
    # Tokenizer truncation warnings may quote prompts. Studio runs should not put those in application logs.
    diffusers.utils.logging.set_verbosity_error()
    transformers.utils.logging.set_verbosity_error()
warnings.filterwarnings("ignore", category=FutureWarning)
# diffusers warns on every `to()` that these modules should stay in float32 even when it lists none, which SDXL's VAE
# upcast does on every run.
for handler in diffusers.utils.logging.get_logger("diffusers").handlers:
    handler.addFilter(lambda record: "kept in float32: []" not in record.getMessage())

write_lock = threading.Lock()


def send(message):
    with write_lock:
        protocol.write(json.dumps(message, ensure_ascii=False) + "\n")


class Failure(Exception):
    def __init__(self, code, message, data=None):
        super().__init__(message)
        self.code = code
        self.data = data


class Cancelled(Exception):
    pass


DEVICE = "cuda"

# The pipeline per family, and the precision it runs at: SD 1.5 and SDXL were trained for half precision, SD3, Flux and
# Qwen-Image for bfloat16, whose range their activations need.
FAMILIES = {
    "sd1": ("StableDiffusionPipeline", torch.float16),
    "sdxl": ("StableDiffusionXLPipeline", torch.float16),
    "sd3": ("StableDiffusion3Pipeline", torch.bfloat16),
    "flux": ("FluxPipeline", torch.bfloat16),
    "qwen-image-edit": ("DiffusionPipeline", torch.bfloat16),
}
# Families that change a picture as an instruction says rather than draw from noise. Their folders load as the pipeline
# their model_index.json names, which takes the picture as a reference; a text-to-image pipeline would drop that.
EDITS = {"qwen-image-edit"}

# The app's sampler names and the diffusers schedulers they are; only the UNet families (SD 1.5, SDXL) can swap them.
SAMPLERS = {
    "euler": ("EulerDiscreteScheduler", {}),
    "euler_a": ("EulerAncestralDiscreteScheduler", {}),
    "dpmpp_2m": ("DPMSolverMultistepScheduler", {}),
    "dpmpp_2m_sde": ("DPMSolverMultistepScheduler", {"algorithm_type": "sde-dpmsolver++"}),
    "ddim": ("DDIMScheduler", {}),
    "unipc": ("UniPCMultistepScheduler", {}),
}

# Latent channels to RGB, and the bias after, from ComfyUI's comfy/latent_formats.py: a look at the picture while it
# samples that costs a small matrix product instead of a VAE decode.
PREVIEW = {
    "sd1": ([[0.3512, 0.2297, 0.3227], [0.3250, 0.4974, 0.2350], [-0.2829, 0.1762, 0.2721], [-0.2120, -0.2616, -0.7177]], [0, 0, 0]),
    "sdxl": (
        [[0.3651, 0.4232, 0.4341], [-0.2533, -0.0042, 0.1068], [0.1076, 0.1111, -0.0362], [-0.3165, -0.2492, -0.2188]],
        [0.1084, -0.0175, -0.0011],
    ),
    # Wan 2.1's 16-channel latents, which Wan 2.2's 14B models share; TI2V 5B's 48 channels have no factors here.
    "wan": (
        [
            [-0.1299, -0.1692, 0.2932],
            [0.0671, 0.0406, 0.0442],
            [0.3568, 0.2548, 0.1747],
            [0.0372, 0.2344, 0.1420],
            [0.0313, 0.0189, -0.0328],
            [0.0296, -0.0956, -0.0665],
            [-0.3477, -0.4059, -0.2925],
            [0.0166, 0.1902, 0.1975],
            [-0.0412, 0.0267, -0.1364],
            [-0.1293, 0.0740, 0.1636],
            [0.0680, 0.3019, 0.1128],
            [0.0032, 0.0581, 0.0639],
            [-0.1251, 0.0927, 0.1699],
            [0.0060, -0.0633, 0.0005],
            [0.3477, 0.2275, 0.2950],
            [0.1984, 0.0913, 0.1861],
        ],
        [-0.1835, -0.0868, -0.3360],
    ),
}
# About a dozen previews a run: each copies the latents off the GPU and writes a PNG while the GPU waits.
PREVIEWS = 12

# What a run of a picture needs on the GPU besides the weights: activations and the VAE's decode at about 1 MP. A
# video's depends on its size and length (placement.py).
HEADROOM = 3 * 2**30
# The video transformers that build a dense attention mask over all their tokens, as diffusers 0.43 writes them, and so
# need memory that grows with the square of the video's size and length: HunyuanVideo-1.5's attention processor. The
# others pass none to their self-attention, or one row for all queries (HunyuanVideo).
DENSE_MASK = {"HunyuanVideo15Transformer3DModel"}
# The video VAEs whose decode, tiled in space only, takes every frame of a tile at once, and so needs memory that grows
# with the video's length: HunyuanVideo-1.5's. Wan's and CogVideoX's decode a few frames at a time; LTX-Video's took
# 6.4 GiB of PyTorch's cache beside its weights for 121 frames, its floor's worth.
WHOLE_LENGTH_DECODE = {"AutoencoderKLHunyuanVideo15"}
# The tile, in pixels, that diffusers 0.43 gives HunyuanVideo-1.5's VAE, and the largest the server decodes in; a run
# whose decode would not fit the GPU in it decodes in smaller ones (decode_tile).
VAE_TILE = 256

# The video encoders to write with, best first, with settings that keep the picture close to the frames, as the steps-video
# plugin picks them: H.264 only where the machine's FFmpeg has libx264, which the app's LGPL build leaves out; that build
# has SVT-AV1 and libvpx, which MP4 holds as well.
ENCODERS = [
    ("libx264", ["-crf", "18", "-preset", "medium"]),
    ("libsvtav1", ["-crf", "24", "-preset", "8"]),
    ("libvpx-vp9", ["-crf", "24", "-b:v", "0", "-row-mt", "1", "-deadline", "good", "-cpu-used", "4"]),
]

# SAM 2 and BiRefNet see a picture at this size, normalised as ImageNet's pictures, as they were trained.
TASK_SIZE = 1024
IMAGENET = ([0.485, 0.456, 0.406], [0.229, 0.224, 0.225])
# A picture's SAM 2 embedding, by model and picture file hash, is kept this long after its last use, so each further
# click on the picture decodes a mask in milliseconds instead of analysing it again; at most this many are kept, as each
# holds about 17 MB of GPU memory.
EMBEDDING_SECONDS = 600
EMBEDDINGS = 8


class Loaded:
    key = None
    pipe = None
    scheduler = None
    # The guider the folder's config made, for the pipelines guided by one (HunyuanVideo-1.5); each run copies it.
    guider = None
    # The LoRAs loaded into the pipeline, by path, with the adapter name each has there, and the names given so far.
    loras = {}
    adapters = 0
    # SAM 2 embeddings of pictures: (model key, file hash) to [embeddings, when last used].
    embeddings = {}
    # How `place` put the pipeline on the GPU (`gpu`, `model` or `sequential`), told with running out of memory so the
    # plugin offers only a `vram` mode that places it differently; None for the models that do one task.
    placed = None


loaded = Loaded()
# `unloads` are the ids of the unload requests that came while a generate ran, answered once it has ended; the lock
# keeps one from arriving between the run's end and its look at them, where it would never be answered.
running = {"id": None, "cancel": False, "unloads": []}
running_lock = threading.Lock()
# CPU offload copies the weights back to the CPU after every run, and glibc keeps the freed copies: without handing them
# back, the process grows by a model's size each run until the system's out-of-memory killer stops it.
trim = getattr(ctypes.CDLL(None), "malloc_trim", None) if sys.platform == "linux" else None


def tidy():
    """Hands back what the last run freed: the allocator's cached GPU blocks, and the C heap's pages."""
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    if trim:
        trim(0)


def unload():
    loaded.key = loaded.pipe = loaded.scheduler = loaded.guider = loaded.placed = None
    loaded.loras = {}
    loaded.embeddings = {}
    # An offloaded pipeline is held in cycles by its hooks; only a collection frees its memory.
    gc.collect()
    tidy()


def module_bytes(module):
    return sum(p.numel() * p.element_size() for p in module.parameters())


def place(pipe, vram, headroom=HEADROOM):
    """
    Keeps the whole pipeline on the GPU when it fits beside what is in use; else each model in turn, else layer by layer.
    The user's `vram` setting rules out the faster ways: `low` keeps at most one model on the GPU, `lowest` one layer.
    """
    free, _ = torch.cuda.mem_get_info()
    sizes = [module_bytes(m) for m in pipe.components.values() if isinstance(m, torch.nn.Module)]
    # Set before the move, which can itself run out of memory.
    if vram == "auto" and sum(sizes) + headroom < free:
        loaded.placed, how = "gpu", "on the GPU"
        pipe.to("cuda")
    elif vram != "lowest" and max(sizes) + headroom < free:
        loaded.placed, how = "model", "with model CPU offload"
        pipe.enable_model_cpu_offload()
    else:
        loaded.placed, how = "sequential", "with sequential CPU offload"
        pipe.enable_sequential_cpu_offload()
    pipe.vae.enable_tiling()
    print(f"loaded {sum(sizes) / 2**30:.1f} GB of weights {how} ({free / 2**30:.1f} GB free)", file=sys.stderr)


def decode_tile(pipe, p):
    """
    The square tile, in pixels, that a VAE of WHOLE_LENGTH_DECODE decodes the run `p` in: the largest whose decode,
    beside the VAE's weights, leaves the GPU its reserve. None for the other VAEs, which keep diffusers' tiles.
    """
    vae = pipe.vae
    if type(vae).__name__ not in WHOLE_LENGTH_DECODE:
        return None
    placement = vendored("placement")
    _, total = torch.cuda.mem_get_info()
    budget = total - placement.reserve(total) - module_bytes(vae)
    # diffusers' tiled decode moves by three quarters of a tile's latents and keeps that many pixels of each tile only
    # when the quarter is a whole number of latents: tiles step by its compression over its overlap, 64 pixels.
    step = round(vae.spatial_compression_ratio / vae.tile_overlap_factor)
    size = (p["height"], p["width"])
    return placement.tile(budget, p["frames"], size, VAE_TILE, step, vae.config.block_out_channels[0], vae.dtype.itemsize)


def run_need(pipe, p, tile):
    """
    What a video run of `p`'s size and length needs on the GPU beside the weights, read off the loaded pipeline, when
    its VAE decodes in `tile`s (decode_tile).
    """
    placement = vendored("placement")
    transformer, vae = pipe.transformer, pipe.vae
    decoded = 0
    if tile:
        # Its decoder ends at the encoder's first channels, and tiles only a picture wider or taller than a tile.
        size = (min(p["height"], tile), min(p["width"], tile))
        decoded = placement.decode(p["frames"], size, vae.config.block_out_channels[0], vae.dtype.itemsize)
    if type(transformer).__name__ not in DENSE_MASK:
        return placement.need(decoded=decoded)
    config = transformer.config
    patch = (config.patch_size_t, config.patch_size, config.patch_size)
    spatial, temporal = pipe.vae_scale_factor_spatial, pipe.vae_scale_factor_temporal
    video = placement.video_tokens(p["width"], p["height"], p["frames"], spatial, temporal, patch)
    # Its prompts are padded to these lengths, and the picture's tokens are there also without a picture, zeroed.
    text = pipe.tokenizer_max_length + pipe.tokenizer_2_max_length + pipe.vision_num_semantic_tokens
    return placement.need(video + text, transformer.dtype.itemsize, decoded)


def plan_video(pipe, vram, p):
    """
    How the video pipeline is to be placed for the run `p`, and what the run needs beside the weights; a run that would
    not fit the GPU however it is placed fails here, before the GPU is used. The memory this process holds counts as
    free, as it is what the pipeline already on the GPU takes.
    """
    free, total = torch.cuda.mem_get_info()
    free += torch.cuda.memory_reserved()
    sizes = {name: module_bytes(m) for name, m in pipe.components.items() if isinstance(m, torch.nn.Module)}
    placement = vendored("placement")
    needed = run_need(pipe, p, decode_tile(pipe, p))
    how = placement.plan(sizes, needed, free, total, vram)
    if how is None:
        data = {"needed": placement.least(sizes, needed), "total": total, **{k: p[k] for k in ("width", "height", "frames")}}
        raise Failure("too_large", placement.refusal(**data), data)
    return how, needed


def place_video(pipe, how, needed):
    """
    Places the video pipeline as `how` says: on the GPU or one model at a time as `place` does, or, as video models
    compute far more per weight than picture models, in groups of layers instead of one by one, as diffusers' memory
    guide advises: the transformers layer by layer, overlapping each copy with the layer before when the system memory
    holds the pinned copies that takes, the VAE whole on the GPU. The text and image encoders (UMT5 and CLIP for Wan, T5
    for LTX-Video and CogVideoX, Qwen2.5-VL and ByT5 for HunyuanVideo-1.5) go layer by layer too, without a stream:
    diffusers' block level splits only lists of blocks that are a module's own children, and these keep theirs inside a
    child (T5's `encoder.block`), so it would move all of an 11 GB UMT5-XXL at once, the very module that did not fit.
    They run once a prompt, so the many small copies cost little; the largest one is UMT5's 2 GB token embedding.
    """
    free, _ = torch.cuda.mem_get_info()
    modules = {name: m for name, m in pipe.components.items() if isinstance(m, torch.nn.Module)}
    sizes = {name: module_bytes(m) for name, m in modules.items()}
    # Set before the move, which can itself run out of memory.
    loaded.placed = how
    if how == "gpu":
        said = "on the GPU"
        pipe.to("cuda")
    elif how == "model":
        said = "with model CPU offload"
        pipe.enable_model_cpu_offload()
    else:
        # Wan 2.2's A14B models have two transformers, one for the noisy steps and one for the rest.
        denoisers = [name for name in modules if name.startswith("transformer")]
        system = vendored("placement").system_memory(psutil.virtual_memory().available)
        stream = system >= 2 * sum(sizes[name] for name in denoisers)
        said = f"with group offload{' on a stream' if stream else ''}"
        cuda, cpu = torch.device("cuda"), torch.device("cpu")
        for name, module in modules.items():
            if name in denoisers:
                module.enable_group_offload(onload_device=cuda, offload_device=cpu, offload_type="leaf_level", use_stream=stream)
            elif name == "vae":
                module.to(cuda)
            else:
                apply_group_offloading(module, onload_device=cuda, offload_device=cpu, offload_type="leaf_level")
    pipe.vae.enable_tiling()
    weights, run, free = (n / 2**30 for n in (sum(sizes.values()), needed, free))
    print(f"loaded {weights:.1f} GB of weights {said} for a run needing {run:.1f} GB more ({free:.1f} GB free)", file=sys.stderr)


@functools.cache
def vendored(name):
    """A module of ours beside this file: the server runs isolated (-I), so its folder is not on the module path."""
    spec = importlib.util.spec_from_file_location(name, os.path.join(os.path.dirname(os.path.abspath(__file__)), f"{name}.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def load_pipeline(model, vram):
    architecture, path = model["architecture"], model["path"]
    family = FAMILIES.get(architecture)
    if not family:
        raise Failure("model", f"unsupported family {architecture}")
    cls, dtype = getattr(diffusers, family[0]), family[1]
    if not os.path.isdir(path):
        pipe = cls.from_single_file(path, torch_dtype=dtype)
    elif architecture in EDITS:
        pipe = cls.from_pretrained(path, torch_dtype=dtype, variant=vendored("variants").variant(path))
    else:
        pipe = diffusers.AutoPipelineForText2Image.from_pretrained(path, torch_dtype=dtype, variant=vendored("variants").variant(path))
    place(pipe, vram)
    return pipe


def load_video(model, vram, p):
    path, name = model["path"], model["cls"]
    cls = getattr(diffusers, name, None)
    if cls is None:
        raise Failure("model", f"unsupported pipeline {name}")
    # The folder loads as the class asked for, which may not be its own: the text-to-video folder of a model that also
    # starts from a picture loads as its image-to-video pipeline.
    extra = {}
    if name.startswith("Wan"):
        # Wan's VAE decodes in float32, as the diffusers Wan docs load it, for the quality of its frames.
        vae = os.path.join(path, "vae")
        extra["vae"] = diffusers.AutoencoderKLWan.from_pretrained(vae, torch_dtype=torch.float32, variant=vendored("variants").variant(vae))
    pipe = cls.from_pretrained(path, torch_dtype=torch.bfloat16, variant=vendored("variants").variant(path), **extra)
    place_video(pipe, *plan_video(pipe, vram, p))
    return pipe


def load_birefnet(model):
    birefnet = vendored("birefnet").from_state_dict(load_file(model["path"]))
    return birefnet.to(DEVICE, torch.float16 if DEVICE == "cuda" else torch.float32)


# SAM 2.1's four sizes differ only in their image encoder, the rest being transformers' defaults, so weights downloaded
# without their config.json still load. By the width of the encoder's first stage and its number of blocks: the blocks
# per stage, the heads per stage, the window per stage, the blocks that attend globally and the background size of the
# window positional embedding, as Hugging Face's facebook/sam2.1-hiera-* configs give them.
SAM2_SIZES = {
    (96, 12): ([1, 2, 7, 2], [1, 2, 4, 8], [8, 4, 14, 7], [5, 7, 9], [7, 7]),  # tiny
    (96, 16): ([1, 2, 11, 2], [1, 2, 4, 8], [8, 4, 14, 7], [7, 10, 13], [7, 7]),  # small
    (112, 24): ([2, 3, 16, 3], [2, 4, 8, 16], [8, 4, 14, 7], [12, 16, 20], [14, 14]),  # base-plus
    (144, 48): ([2, 6, 36, 4], [2, 4, 8, 16], [8, 4, 16, 8], [23, 33, 43], [7, 7]),  # large
}


def sam2_config(state):
    """The config of the SAM 2.1 size the weights in `state` are of."""
    width = state["vision_encoder.backbone.patch_embed.projection.weight"].shape[0]
    blocks = len({k.split(".")[3] for k in state if k.startswith("vision_encoder.backbone.blocks.")})
    if (width, blocks) not in SAM2_SIZES:
        raise ValueError(f"not a SAM 2.1 size: an image encoder {width} wide with {blocks} blocks")
    stages, heads, windows, global_blocks, background = SAM2_SIZES[width, blocks]
    dims = [width * 2**stage for stage in range(4)]
    backbone = transformers.Sam2HieraDetConfig(
        hidden_size=width,
        blocks_per_stage=stages,
        embed_dim_per_stage=dims,
        num_attention_heads_per_stage=heads,
        window_size_per_stage=windows,
        global_attention_blocks=global_blocks,
        window_positional_embedding_background_size=background,
    )
    vision = transformers.Sam2VisionConfig(backbone_config=backbone, backbone_channel_list=dims[::-1])
    return transformers.Sam2Config(vision_config=vision)


def load_sam2(model):
    state = load_file(model["path"])
    # transformers imports the model's module on first use, which must not happen under a device context: the imports
    # it runs then fail.
    sam2, config = transformers.Sam2Model, sam2_config(state)
    # Made on the GPU, its random initial weights cost no CPU time before the real ones replace them.
    with torch.device(DEVICE):
        sam = sam2(config)
    # The weights also hold the video model's memory, which picking objects in one picture does not use; nothing the
    # image model has may be missing.
    missing, _ = sam.load_state_dict(state, strict=False)
    if missing:
        raise ValueError(f"not SAM 2.1 weights: {len(missing)} tensors missing, such as {missing[0]}")
    return sam.eval()


# The models that do one task on a picture, by family; the others are diffusers pipelines.
TASK_MODELS = {"birefnet": load_birefnet, "sam2": load_sam2}


def frugal_enough(placed, how):
    """Whether a pipeline `placed` one way takes no more GPU memory than placing it `how` would."""
    order = vendored("placement").PLACEMENTS
    return order.index(placed) >= order.index(how)


def load(model, rid, vram="auto", p=None):
    # A video model is named by the pipeline class to load it as, the others by their family. A model placed for another
    # mode is loaded again, so a lower mode chosen after running out of memory takes effect. So is a video model placed
    # for a run that needed less than the run `p` does; one placed more frugally than `p` needs is kept, so that runs of
    # different sizes do not load it again each time.
    video = "cls" in model
    key = (model["path"], model["cls"] if video else model["architecture"], vram)
    if loaded.key == key and (not video or frugal_enough(loaded.placed, plan_video(loaded.pipe, vram, p)[0])):
        return loaded.pipe
    send({"id": rid, "event": "progress", "phase": "load"})
    unload()
    task = None if video else TASK_MODELS.get(model["architecture"])
    try:
        pipe = load_video(model, vram, p) if video else task(model) if task else load_pipeline(model, vram)
    except torch.cuda.OutOfMemoryError:
        raise
    except (OSError, ValueError, KeyError, RuntimeError) as error:
        raise Failure("model", vendored("said").said(error)) from error
    loaded.key, loaded.pipe, loaded.scheduler = key, pipe, getattr(pipe, "scheduler", None)
    loaded.guider = getattr(pipe, "guider", None)
    return pipe


def use_sampler(pipe, family, sampler, scheduler):
    pipe.scheduler = loaded.scheduler
    if family not in ("sd1", "sdxl") or sampler not in SAMPLERS:
        return
    name, options = SAMPLERS[sampler]
    karras = {"use_karras_sigmas": True} if scheduler == "karras" else {}
    pipe.scheduler = getattr(diffusers, name).from_config(loaded.scheduler.config, **options, **karras)


def use_loras(pipe, loras):
    """
    Makes these LoRAs, at their strengths, the ones in use: loads those not loaded and unloads the rest, so LoRAs used
    once do not stay in memory. Adapter names are never reused, since a load that failed can leave its name behind.
    """
    wanted = {lora["path"] for lora in loras}
    unused = [name for path, name in loaded.loras.items() if path not in wanted]
    if unused:
        pipe.delete_adapters(unused)
        loaded.loras = {path: name for path, name in loaded.loras.items() if path in wanted}
    for lora in loras:
        if lora["path"] in loaded.loras:
            continue
        loaded.adapters += 1
        name = f"lora{loaded.adapters}"
        try:
            pipe.load_lora_weights(lora["path"], adapter_name=name)
        except torch.cuda.OutOfMemoryError:
            raise
        except (OSError, ValueError, KeyError, RuntimeError) as error:
            raise Failure("lora", f"{os.path.basename(lora['path'])}: {vendored('said').said(error)}") from error
        loaded.loras[lora["path"]] = name
    if loras:
        pipe.set_adapters([loaded.loras[lora["path"]] for lora in loras], [lora["strength"] for lora in loras])


def write_preview(latent, family, path):
    """A look at one picture's latents, channels × height × width, as a PNG at `path`."""
    factors, bias = PREVIEW[family]
    rgb = torch.einsum("chw,cr->hwr", latent.float().cpu(), torch.tensor(factors)) + torch.tensor(bias)
    temp = f"{path}.part.png"
    Image.fromarray(((rgb + 1) / 2).clamp(0, 1).mul(255).byte().numpy()).save(temp)
    # The app reads the file as soon as it hears of it; a rename never shows it half written.
    os.replace(temp, path)


def generate(rid, p):
    base = load(p["model"], rid, p.get("vram", "auto"))
    if running["cancel"]:
        raise Cancelled()
    family = p["model"]["architecture"]
    use_loras(base, p.get("loras", []))
    # Redrawing and inpainting run the same models through another pipeline, sharing them rather than loading again.
    pipe = (
        base
        if family in EDITS
        else diffusers.AutoPipelineForInpainting.from_pipe(base)
        if p.get("mask")
        else diffusers.AutoPipelineForImage2Image.from_pipe(base)
        if p.get("init")
        else base
    )
    use_sampler(pipe, family, p.get("sampler", ""), p.get("scheduler", ""))
    pipe.set_progress_bar_config(disable=True)
    seed = p["seed"] if isinstance(p.get("seed"), int) and p["seed"] >= 0 else random.randrange(2**32)
    # Sizes go down to the grid the VAE and the transformer work on: 8 pixels, 16 for SD3's 2×2 patches of latents and
    # Flux's and Qwen-Image's packed latents.
    grid = 16 if family in ("sd3", "flux", "qwen-image-edit") else 8
    width, height = p["width"] // grid * grid, p["height"] // grid * grid
    preview = p.get("preview") if family in PREVIEW else None
    every = max(1, -(-p["steps"] // PREVIEWS))

    def on_step(_pipe, step, _timestep, tensors):
        if running["cancel"]:
            raise Cancelled()
        total = _pipe.num_timesteps
        event = {"id": rid, "event": "progress", "phase": "decode" if step + 1 >= total else "sample", "step": step + 1, "steps": total}
        if preview and step + 1 < total and (step + 1) % every == 0:
            # A preview is a nicety: one that cannot be written leaves the run to go on without it.
            try:
                write_preview(tensors["latents"][0], family, preview)
                event["preview"] = True
            except OSError as error:
                print(f"preview not written: {error}", file=sys.stderr)
        send(event)
        return {}

    args = {
        "prompt": p["prompt"],
        "negative_prompt": p.get("negative") or None,
        "num_inference_steps": p["steps"],
        "guidance_scale": p["cfg"],
        "width": width,
        "height": height,
        "generator": torch.Generator("cpu").manual_seed(seed),
        "callback_on_step_end": on_step,
    }
    if p.get("init"):
        args["image"] = Image.open(p["init"]["path"]).convert("RGB").resize((width, height), Image.Resampling.LANCZOS)
        args["strength"] = p["init"]["strength"]
    if p.get("mask"):
        args["mask_image"] = Image.open(p["mask"]).convert("L").resize((width, height), Image.Resampling.LANCZOS)
    if family in EDITS:
        args["image"] = Image.open(p["reference"]).convert("RGB")
        # Qwen-Image-Edit is guided by true classifier-free guidance, which it runs only when given a negative prompt.
        args["true_cfg_scale"] = p["cfg"]
        args["negative_prompt"] = p.get("negative") or " "
        args["guidance_scale"] = None
    # Flux takes no negative prompt in its distilled guidance; each pipeline gets only what it accepts.
    accepted = inspect.signature(pipe.__call__).parameters
    try:
        image = pipe(**{k: v for k, v in args.items() if k in accepted and v is not None}).images[0]
    finally:
        # A pipeline made with from_pipe shares the models but not the base's offload hooks, so it leaves the last model
        # it ran on the GPU, also when cancelled or out of memory; the base puts every model back where offloading keeps
        # them.
        if pipe is not base:
            base.maybe_free_model_hooks()
    image.save(p["output"])
    return {"seed": seed, "width": image.width, "height": image.height}


def flow_shift(config, shift):
    """The scheduler options that set its flow shift: Wan's UniPC names it `flow_shift`, flow-matching Euler `shift`."""
    if shift is None:
        return {}
    return {"flow_shift": shift} if "flow_shift" in config else {"shift": shift}


@functools.cache
def encoder(ffmpeg):
    """The first of ENCODERS that the FFmpeg at `ffmpeg` has, as its arguments; its list starts after a line of dashes."""
    try:
        listed = subprocess.run([ffmpeg, "-hide_banner", "-encoders"], capture_output=True, text=True, check=True).stdout
    except (OSError, subprocess.CalledProcessError) as error:
        raise Failure("encode", f"FFmpeg could not be run: {error}") from error
    rows = re.split(r"^ -+$", listed, maxsplit=1, flags=re.MULTILINE)[-1]
    names = set(re.findall(r"^ V\S{5} +(\S+)", rows, flags=re.MULTILINE))
    for name, options in ENCODERS:
        if name in names:
            return ["-c:v", name, *options]
    raise Failure("encode", f"FFmpeg has none of the video encoders {', '.join(name for name, _ in ENCODERS)}")


def encode(rid, video, fps, p):
    """Streams the frames, height × width × RGB in 0–1, to FFmpeg, which writes an MP4 that plays while it loads."""
    send({"id": rid, "event": "progress", "phase": "encode"})
    height, width = video.shape[1:3]
    command = [
        *[p["ffmpeg"], "-hide_banner", "-loglevel", "error", "-y"],
        *["-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{width}x{height}", "-r", str(fps), "-i", "-"],
        *[*encoder(p["ffmpeg"]), "-pix_fmt", "yuv420p", "-movflags", "+faststart", p["output"]],
    ]
    # SVT-AV1 prints its banner and settings to stderr past -loglevel, which would fill the app's log on every video.
    ffmpeg = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, env={**os.environ, "SVT_LOG": "1"})
    try:
        for frame in video:
            if running["cancel"]:
                raise Cancelled()
            ffmpeg.stdin.write(pixels(frame).tobytes())
        ffmpeg.stdin.close()
        code = ffmpeg.wait()
    except OSError:
        # FFmpeg stops reading when it fails; its exit code says so, and the log why.
        code = ffmpeg.wait()
    except Cancelled:
        ffmpeg.kill()
        ffmpeg.wait()
        raise
    if code != 0:
        raise Failure("encode", f"FFmpeg could not encode the video (exit code {code})")


def pixels(frame):
    """A frame in 0–1 as 8-bit RGB."""
    return numpy.ascontiguousarray((frame * 255).round().clip(0, 255).astype(numpy.uint8))


def generate_video(rid, p):
    model = p["model"]
    pipe = load(model, rid, p.get("vram", "auto"), p)
    if running["cancel"]:
        raise Cancelled()
    # Set for each run, as the pipeline stays loaded for runs of other sizes and lengths.
    tile = decode_tile(pipe, p)
    if tile:
        latent = tile // pipe.vae.spatial_compression_ratio
        pipe.vae.enable_tiling(
            tile_sample_min_height=tile, tile_sample_min_width=tile, tile_latent_min_height=latent, tile_latent_min_width=latent
        )
        print(f"decoding in {tile}×{tile} tiles", file=sys.stderr)
    pipe.set_progress_bar_config(disable=True)
    seed = p["seed"] if isinstance(p.get("seed"), int) and p["seed"] >= 0 else random.randrange(2**32)
    frames, fps = p["frames"], p["fps"]
    # A scheduler of the run's own, with the request's flow shift and steps that tell their progress and cancel: the
    # HunyuanVideo-1.5 pipelines take no step callback, but every pipeline steps its scheduler once a step.
    config = loaded.scheduler.config
    scheduler = type(loaded.scheduler).from_config(config, **flow_shift(config, p.get("flow_shift")))
    sample = scheduler.step
    preview = p.get("preview") if model["cls"].startswith("Wan") else None
    every = max(1, -(-p["steps"] // PREVIEWS))
    done = 0

    def step(*args, **kwargs):
        nonlocal done
        if running["cancel"]:
            raise Cancelled()
        stepped = sample(*args, **kwargs)
        done, total = done + 1, len(scheduler.timesteps)
        event = {"id": rid, "event": "progress", "phase": "decode" if done >= total else "sample", "step": done, "steps": total}
        latents = stepped[0]
        # Its middle frame; only Wan 2.1's latents, batch × channels × frames × height × width, have factors.
        if preview and done < total and done % every == 0 and latents.ndim == 5 and latents.shape[1] == len(PREVIEW["wan"][0]):
            try:
                write_preview(latents[0, :, latents.shape[2] // 2], "wan", preview)
                event["preview"] = True
            except OSError as error:
                print(f"preview not written: {error}", file=sys.stderr)
        send(event)
        return stepped

    scheduler.step = step
    pipe.scheduler = scheduler
    # HunyuanVideo-1.5 takes no `guidance_scale`: its guider holds the scale, which the recipe's CFG sets for this run.
    if loaded.guider is not None:
        pipe.guider = loaded.guider.new(guidance_scale=p["cfg"])
    first, last = (Image.open(p[k]).convert("RGB") if p.get(k) else None for k in ("first", "last"))
    args = {
        "prompt": p["prompt"],
        "negative_prompt": p.get("negative") or None,
        "num_inference_steps": p["steps"],
        "guidance_scale": p["cfg"],
        "width": p["width"],
        "height": p["height"],
        "num_frames": frames,
        "frame_rate": fps,
        "generator": torch.Generator("cpu").manual_seed(seed),
        "output_type": "np",
    }
    if model["cls"] == "LTXConditionPipeline":
        # LTX's condition pipeline takes its pictures as conditions on the frames they become.
        pictures = [(0, first), (frames - 1, last)]
        args["conditions"] = [LTXVideoCondition(image=image, frame_index=index) for index, image in pictures if image] or None
    else:
        args["image"], args["last_image"] = first, last
    # HunyuanVideo-1.5's image-to-video pipeline takes its size from the picture; each pipeline gets only what it accepts.
    accepted = inspect.signature(pipe.__call__).parameters
    try:
        video = pipe(**{k: v for k, v in args.items() if k in accepted and v is not None}).frames[0]
    except BaseException:
        # A pipeline puts its offloaded models back only when it ends, so one cancelled or out of memory would leave its
        # last model on the GPU.
        pipe.maybe_free_model_hooks()
        raise
    Image.fromarray(pixels(video[0])).save(p["poster"])
    encode(rid, video, fps, p)
    return {"seed": seed, "width": video.shape[2], "height": video.shape[1], "frames": len(video), "fps": fps}


def picture_tensor(path):
    """The picture at `path` as RGB on the device, 1 × 3 × height × width in 0–1."""
    picture = Image.open(path).convert("RGB")
    return torch.from_numpy(numpy.array(picture)).to(DEVICE).permute(2, 0, 1).unsqueeze(0).float().div(255)


def model_input(picture):
    """`picture` as SAM 2 and BiRefNet take it: at their size, normalised."""
    x = F.interpolate(picture, size=(TASK_SIZE, TASK_SIZE), mode="bilinear", align_corners=False, antialias=True)
    mean, std = (torch.tensor(v, device=x.device).view(1, 3, 1, 1) for v in IMAGENET)
    return (x - mean) / std


def box_blur(x, radius):
    """The mean over a square 2 × radius + 1 wide, one dimension at a time, the edges repeated beyond the picture."""
    side = 2 * radius + 1
    x = F.avg_pool2d(F.pad(x, (radius, radius, 0, 0), mode="replicate"), (1, side), stride=1)
    return F.avg_pool2d(F.pad(x, (0, 0, radius, radius), mode="replicate"), (side, 1), stride=1)


def blur_fusion(picture, fg, bg, alpha, radius):
    blurred_alpha = box_blur(alpha, radius)
    blurred_fg = box_blur(fg * alpha, radius) / (blurred_alpha + 1e-5)
    blurred_bg = box_blur(bg * (1 - alpha), radius) / (1 - blurred_alpha + 1e-5)
    fg = blurred_fg + alpha * (picture - alpha * blurred_fg - (1 - alpha) * blurred_bg)
    return fg.clamp(0, 1), blurred_bg


def foreground(picture, alpha):
    """
    The subject's own colours where the matte is partly transparent, as in hair: the picture there mixes them with the
    background's, which would show as a fringe on a new background. Approximate fast foreground colour estimation (Forte
    and Pitié, 2021), as BiRefNet's authors use it: a wide pass, then a narrow one from its estimates.
    """
    fg, bg = blur_fusion(picture, picture, picture, alpha, 90)
    return blur_fusion(picture, fg, bg, alpha, 6)[0]


def remove_background(rid, p):
    model = load(p["model"], rid)
    picture = picture_tensor(p["input"])
    if running["cancel"]:
        raise Cancelled()
    with torch.inference_mode():
        logits = model(model_input(picture).to(next(model.parameters()).dtype))
        alpha = F.interpolate(logits.float().sigmoid(), size=picture.shape[2:], mode="bilinear", align_corners=False).clamp(0, 1)
        rgba = torch.cat([foreground(picture, alpha), alpha], dim=1)
    pixels = rgba[0].permute(1, 2, 0).mul(255).round().byte().cpu().numpy()
    Image.fromarray(pixels, "RGBA").save(p["output"])
    return {"width": pixels.shape[1], "height": pixels.shape[0]}


def file_hash(path):
    digest = hashlib.sha256()
    with open(path, "rb") as file:
        for block in iter(lambda: file.read(2**20), b""):
            digest.update(block)
    return digest.hexdigest()


def embeddings_of(model, picture, path):
    """The SAM 2 embedding of the picture at `path`, analysed now unless a recent click on the same file left it."""
    now = time.monotonic()
    kept = loaded.embeddings
    for key in [key for key, (_, used) in kept.items() if now - used > EMBEDDING_SECONDS]:
        del kept[key]
    key = (loaded.key, file_hash(path))
    if key not in kept:
        while len(kept) >= EMBEDDINGS:
            del kept[min(kept, key=lambda k: kept[k][1])]
        kept[key] = [model.get_image_embeddings(model_input(picture)), now]
    kept[key][1] = now
    return kept[key][0]


def segment(rid, p):
    model = load(p["model"], rid)
    picture = picture_tensor(p["input"])
    height, width = picture.shape[2:]
    points = p["points"]
    if running["cancel"]:
        raise Cancelled()
    with torch.inference_mode():
        embeddings = embeddings_of(model, picture, p["input"])
        scale = torch.tensor([TASK_SIZE / width, TASK_SIZE / height], device=DEVICE)
        coords = torch.tensor([[point["x"], point["y"]] for point in points], device=DEVICE, dtype=torch.float32) * scale
        labels = torch.tensor([1 if point["include"] else 0 for point in points], device=DEVICE, dtype=torch.int64)
        # One click may mean a part or the whole, so SAM then offers three masks and its best guess is kept; more clicks
        # settle it, and SAM's authors ask for a single mask then.
        out = model(
            image_embeddings=embeddings,
            input_points=coords.view(1, 1, -1, 2),
            input_labels=labels.view(1, 1, -1),
            multimask_output=len(points) == 1,
        )
        best = out.iou_scores[0, 0].argmax()
        logits = out.pred_masks[0, 0, best].float().view(1, 1, *out.pred_masks.shape[-2:])
        mask = F.interpolate(logits, size=(height, width), mode="bilinear", align_corners=False)[0, 0] > 0
    Image.fromarray(mask.byte().mul(255).cpu().numpy(), "L").save(p["output"])
    return {"width": width, "height": height}


def studio(rid, p):
    tools = vendored("studio")
    model, vram = p["model"], p.get("vram", "auto")
    layered = "layers" in p
    key = (model["path"], model["architecture"], model.get("offset"), "background" in p, vram)

    def check():
        if running["cancel"]:
            raise Cancelled()

    def on_step(pipe, step, _timestep, _tensors):
        check()
        total = pipe.num_timesteps
        send({"id": rid, "event": "progress", "phase": "decode" if step + 1 == total else "sample", "step": step + 1, "steps": total})
        return {}

    success = False
    try:
        if layered and not torch.cuda.is_bf16_supported(including_emulation=False):
            raise tools.StudioError("生成式拆层需要原生支持 BF16 的 NVIDIA 显卡")
        if torch.cuda.get_device_properties(0).total_memory < (7.5 if layered else 3.5) * 2**30:
            raise tools.StudioError("生成式拆层至少需要 8 GB 显存，重新打光至少需要 4 GB 显存")
        try:
            pictures = tools.inputs(p)
        except OSError as error:
            raise tools.StudioError("无法读取输入图片，请重新选择") from error
        check()
        if loaded.key != key:
            send({"id": rid, "event": "progress", "phase": "load"})
            unload()
            available = vendored("placement").system_memory(psutil.virtual_memory().available)
            needed = 54 if layered else 4
            if available < needed * 2**30:
                raise tools.StudioError(f"模型分批加载需要约 {needed} GB 可用系统内存，请先释放内存")
            try:
                pipe = tools.load_layered(model["path"]) if layered else tools.load_relight(model["path"], model["offset"], "background" in p)
                check()
                place(pipe, vram, 8 * 2**30 if layered else HEADROOM)
            except (torch.cuda.OutOfMemoryError, tools.StudioError):
                raise
            except (OSError, ValueError, KeyError, RuntimeError) as error:
                raise Failure("model", vendored("said").said(error)) from error
            loaded.pipe, loaded.key = pipe, key
        seed = p["seed"] if isinstance(p.get("seed"), int) and p["seed"] >= 0 else random.randrange(2**32)
        result = tools.render(loaded.pipe, pictures, p, seed, on_step, check)
        success = True
        return result
    except tools.StudioError as error:
        raise Failure("studio", str(error)) from error
    finally:
        if not success:
            # A failed denoising pass can leave Accelerate hooks half way through moving a model.
            if loaded.key == key:
                unload()
            for path in [p["output"], *p.get("files", [])]:
                try:
                    os.unlink(path)
                except FileNotFoundError:
                    pass


# The requests that use the GPU: one runs at a time, and each answers once its picture is written.
RUNS = {
    "generate": generate, "generate_video": generate_video, "remove_background": remove_background, "segment": segment,
    "layered": studio, "relight": studio,
}


def hello():
    cuda = torch.cuda.is_available()
    return {
        "torch": torch.__version__,
        "diffusers": diffusers.__version__,
        "device": torch.cuda.get_device_name(0) if cuda else None,
        "vram": torch.cuda.get_device_properties(0).total_memory if cuda else 0,
        "video": True,
    }


def made(task, rid, p):
    """The answer to a run: what it made, or why it did not."""
    try:
        return {"result": task(rid, p)}
    except Cancelled:
        return {"error": {"code": "cancelled", "message": "cancelled"}}
    except torch.cuda.OutOfMemoryError as error:
        placed = {"data": {"placed": loaded.placed}} if loaded.placed else {}
        return {"error": {"code": "out_of_memory", "message": str(error).splitlines()[0], **placed}}
    except Failure as error:
        data = {"data": error.data} if error.data else {}
        return {"error": {"code": error.code, "message": str(error), **data}}
    except Exception as error:  # noqa: BLE001 - whatever failed, the caller is waiting for this request's answer
        traceback.print_exc()
        return {"error": {"code": "error", "message": f"{type(error).__name__}: {error}"}}


def run(task, rid, p):
    answer = made(task, rid, p)
    tidy()
    with running_lock:
        running["id"] = None
        unloads, running["unloads"] = running["unloads"], []
    if unloads:
        unload()
    # Measured after the tidy and any unload, so it is what the process keeps until the next run.
    if "result" in answer:
        answer["result"]["reserved"] = torch.cuda.memory_reserved()
    send({"id": rid, **answer})
    for uid in unloads:
        send({"id": uid, "result": {}})


def main():
    for line in sys.stdin:
        request = json.loads(line)
        rid, method, params = request["id"], request["method"], request.get("params") or {}
        if method == "hello":
            send({"id": rid, "result": hello()})
        elif method in RUNS:
            if running["id"] is not None:
                send({"id": rid, "error": {"code": "busy", "message": "another picture is being made"}})
                continue
            if not torch.cuda.is_available():
                send({"id": rid, "error": {"code": "no_gpu", "message": "PyTorch cannot reach a CUDA GPU"}})
                continue
            running.update(id=rid, cancel=False)
            threading.Thread(target=run, args=(RUNS[method], rid, params), daemon=True).start()
        elif method == "unload":
            with running_lock:
                deferred = running["id"] is not None
                if deferred:
                    running["unloads"].append(rid)
            if not deferred:
                unload()
                send({"id": rid, "result": {}})
        elif method == "cancel":
            if running["id"] == params.get("id"):
                running["cancel"] = True
            send({"id": rid, "result": {}})
        elif method == "shutdown":
            send({"id": rid, "result": {}})
            break
        else:
            send({"id": rid, "error": {"code": "method", "message": f"unknown method {method}"}})
    # A generation still running is abandoned with the process.
    os._exit(0)


if __name__ == "__main__":
    main()
