"""
Runs Hugging Face diffusers pipelines for the PiCreation diffusers plugin, keeping the last model loaded between runs.

The protocol is one JSON object per line: requests `{id, method, params}` on stdin; on stdout answers `{id, result}` or
`{id, error: {code, message}}`, and `{id, event, ...}` events of a running request. stdout carries nothing else, so
whatever the libraries print goes to stderr, which the kernel writes to the app's log. The server exits when stdin
closes, which the kernel does when it stops the server and when it is gone itself.

Methods: `hello`; `generate`, one at a time, answered when the picture is written with the GPU memory the process
keeps (`reserved`, bytes); `unload`, which lets go of the model and its memory, answered once it is free, after the
`generate` running if there is one; `cancel {id}`; `shutdown`. A
`generate` with `init` redraws that picture, with `mask` too only where the mask is white; one with `preview` rewrites
that PNG now and then while it samples, and its progress event then says `preview: true`. `loras` are `{path, strength}`
for the model's family; a LoRA stays loaded while runs name it and is unloaded by the first that does not.
"""

import ctypes
import gc
import inspect
import json
import os
import random
import sys
import threading
import traceback

# The protocol gets its own copy of stdout; fd 1 then points at stderr, so stray prints never break a line.
protocol = os.fdopen(os.dup(1), "w", buffering=1, encoding="utf-8")
os.dup2(2, 1)
sys.stdout = sys.stderr

import warnings  # noqa: E402

import diffusers  # noqa: E402
import torch  # noqa: E402
from PIL import Image  # noqa: E402

# Progress shows in the app, not as bars in the log; deprecation notices are for whoever upgrades the lock, not the user.
diffusers.utils.logging.disable_progress_bar()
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
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class Cancelled(Exception):
    pass


# The pipeline per family, and the precision it runs at: SD 1.5 and SDXL were trained for half precision, SD3 and Flux
# for bfloat16, whose range their activations need.
FAMILIES = {
    "sd1": ("StableDiffusionPipeline", torch.float16),
    "sdxl": ("StableDiffusionXLPipeline", torch.float16),
    "sd3": ("StableDiffusion3Pipeline", torch.bfloat16),
    "flux": ("FluxPipeline", torch.bfloat16),
}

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
}
# About a dozen previews a run: each copies the latents off the GPU and writes a PNG while the GPU waits.
PREVIEWS = 12

# What a run needs on the GPU besides the weights: activations and the VAE's decode at about 1 MP.
HEADROOM = 3 * 2**30


class Loaded:
    key = None
    pipe = None
    scheduler = None
    # The LoRAs loaded into the pipeline, by path, with the adapter name each has there, and the names given so far.
    loras = {}
    adapters = 0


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
    loaded.key = loaded.pipe = loaded.scheduler = None
    loaded.loras = {}
    # An offloaded pipeline is held in cycles by its hooks; only a collection frees its memory.
    gc.collect()
    tidy()


def module_bytes(module):
    return sum(p.numel() * p.element_size() for p in module.parameters())


def place(pipe):
    """Keeps the whole pipeline on the GPU when it fits beside what is in use; else each model in turn, else layer by layer."""
    free, _ = torch.cuda.mem_get_info()
    sizes = [module_bytes(m) for m in pipe.components.values() if isinstance(m, torch.nn.Module)]
    if sum(sizes) + HEADROOM < free:
        pipe.to("cuda")
        how = "on the GPU"
    elif max(sizes) + HEADROOM < free:
        pipe.enable_model_cpu_offload()
        how = "with model CPU offload"
    else:
        pipe.enable_sequential_cpu_offload()
        how = "with sequential CPU offload"
    pipe.vae.enable_tiling()
    print(f"loaded {sum(sizes) / 2**30:.1f} GB of weights {how} ({free / 2**30:.1f} GB free)", file=sys.stderr)


def load(model, rid):
    key = (model["path"], model["architecture"])
    if loaded.key == key:
        return loaded.pipe
    send({"id": rid, "event": "progress", "phase": "load"})
    unload()
    family = FAMILIES.get(model["architecture"])
    if not family:
        raise Failure("model", f"unsupported family {model['architecture']}")
    cls, dtype = getattr(diffusers, family[0]), family[1]
    path = model["path"]
    try:
        if os.path.isdir(path):
            pipe = diffusers.AutoPipelineForText2Image.from_pretrained(path, torch_dtype=dtype)
        else:
            pipe = cls.from_single_file(path, torch_dtype=dtype)
    except torch.cuda.OutOfMemoryError:
        raise
    except (OSError, ValueError, KeyError, RuntimeError) as error:
        raise Failure("model", str(error)) from error
    place(pipe)
    loaded.key, loaded.pipe, loaded.scheduler = key, pipe, pipe.scheduler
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
            raise Failure("lora", f"{os.path.basename(lora['path'])}: {error}") from error
        loaded.loras[lora["path"]] = name
    if loras:
        pipe.set_adapters([loaded.loras[lora["path"]] for lora in loras], [lora["strength"] for lora in loras])


def write_preview(latents, family, path):
    factors, bias = PREVIEW[family]
    rgb = torch.einsum("chw,cr->hwr", latents[0].float().cpu(), torch.tensor(factors)) + torch.tensor(bias)
    temp = f"{path}.part.png"
    Image.fromarray(((rgb + 1) / 2).clamp(0, 1).mul(255).byte().numpy()).save(temp)
    # The app reads the file as soon as it hears of it; a rename never shows it half written.
    os.replace(temp, path)


def generate(rid, p):
    base = load(p["model"], rid)
    if running["cancel"]:
        raise Cancelled()
    family = p["model"]["architecture"]
    use_loras(base, p.get("loras", []))
    # Redrawing and inpainting run the same models through another pipeline, sharing them rather than loading again.
    pipe = (
        diffusers.AutoPipelineForInpainting.from_pipe(base)
        if p.get("mask")
        else diffusers.AutoPipelineForImage2Image.from_pipe(base)
        if p.get("init")
        else base
    )
    use_sampler(pipe, family, p.get("sampler", ""), p.get("scheduler", ""))
    pipe.set_progress_bar_config(disable=True)
    seed = p["seed"] if isinstance(p.get("seed"), int) and p["seed"] >= 0 else random.randrange(2**32)
    # Sizes go down to the grid the VAE and the transformer work on: 8 pixels, 16 for SD3's 2×2 patches of latents and
    # Flux's packed latents.
    grid = 16 if family in ("sd3", "flux") else 8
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
                write_preview(tensors["latents"], family, preview)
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


def hello():
    cuda = torch.cuda.is_available()
    return {
        "torch": torch.__version__,
        "diffusers": diffusers.__version__,
        "device": torch.cuda.get_device_name(0) if cuda else None,
        "vram": torch.cuda.get_device_properties(0).total_memory if cuda else 0,
    }


def made(rid, p):
    """The answer to a generate: what it made, or why it did not."""
    try:
        return {"result": generate(rid, p)}
    except Cancelled:
        return {"error": {"code": "cancelled", "message": "cancelled"}}
    except torch.cuda.OutOfMemoryError as error:
        return {"error": {"code": "out_of_memory", "message": str(error).splitlines()[0]}}
    except Failure as error:
        return {"error": {"code": error.code, "message": str(error)}}
    except Exception as error:  # noqa: BLE001 - whatever failed, the caller is waiting for this request's answer
        traceback.print_exc()
        return {"error": {"code": "error", "message": f"{type(error).__name__}: {error}"}}


def run(rid, p):
    answer = made(rid, p)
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
        elif method == "generate":
            if running["id"] is not None:
                send({"id": rid, "error": {"code": "busy", "message": "another picture is being made"}})
                continue
            if not torch.cuda.is_available():
                send({"id": rid, "error": {"code": "no_gpu", "message": "PyTorch cannot reach a CUDA GPU"}})
                continue
            running.update(id=rid, cancel=False)
            threading.Thread(target=run, args=(rid, params), daemon=True).start()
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
