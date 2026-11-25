"""
Runs Hugging Face diffusers pipelines for the PiCreation diffusers plugin, keeping the last model loaded between runs.

The protocol is one JSON object per line: requests `{id, method, params}` on stdin; on stdout answers `{id, result}` or
`{id, error: {code, message}}`, and `{id, event, ...}` events of a running request. stdout carries nothing else, so
whatever the libraries print goes to stderr, which the plugin writes to the app's log. The server exits when stdin
closes, which is when the plugin host is gone.

Methods: `hello`; `generate`, one at a time, answered when the picture is written; `cancel {id}`; `shutdown`.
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


# The pipeline per family, and the precision it runs at: SD 1.5 and SDXL were trained for half precision.
FAMILIES = {
    "sd1": ("StableDiffusionPipeline", torch.float16),
    "sdxl": ("StableDiffusionXLPipeline", torch.float16),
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

# What a run needs on the GPU besides the weights: activations and the VAE's decode at about 1 MP.
HEADROOM = 3 * 2**30


class Loaded:
    key = None
    pipe = None
    scheduler = None


loaded = Loaded()
running = {"id": None, "cancel": False}
# CPU offload copies the weights back to the CPU after every run, and glibc keeps the freed copies: without handing them
# back, the process grows by a model's size each run until the system's out-of-memory killer stops it.
trim = getattr(ctypes.CDLL(None), "malloc_trim", None) if sys.platform == "linux" else None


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
    pipe.set_progress_bar_config(disable=True)
    print(f"loaded {sum(sizes) / 2**30:.1f} GB of weights {how} ({free / 2**30:.1f} GB free)", file=sys.stderr)


def load(model, rid):
    key = (model["path"], model["architecture"])
    if loaded.key == key:
        return loaded.pipe
    send({"id": rid, "event": "progress", "phase": "load"})
    loaded.key = loaded.pipe = loaded.scheduler = None
    # An offloaded pipeline is held in cycles by its hooks; only a collection frees its memory before the next loads.
    gc.collect()
    torch.cuda.empty_cache()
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


def generate(rid, p):
    pipe = load(p["model"], rid)
    if running["cancel"]:
        raise Cancelled()
    family = p["model"]["architecture"]
    use_sampler(pipe, family, p.get("sampler", ""), p.get("scheduler", ""))
    seed = p["seed"] if isinstance(p.get("seed"), int) and p["seed"] >= 0 else random.randrange(2**32)
    # Sizes go down to the grid the VAE and the transformer work on: 8 pixels, 16 for Flux's packed latents.
    grid = 16 if family == "flux" else 8
    width, height = p["width"] // grid * grid, p["height"] // grid * grid

    def on_step(_pipe, step, _timestep, _tensors):
        if running["cancel"]:
            raise Cancelled()
        total = _pipe.num_timesteps
        send({"id": rid, "event": "progress", "phase": "decode" if step + 1 >= total else "sample", "step": step + 1, "steps": total})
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
    # Flux takes no negative prompt in its distilled guidance; each pipeline gets only what it accepts.
    accepted = inspect.signature(pipe.__call__).parameters
    image = pipe(**{k: v for k, v in args.items() if k in accepted and v is not None}).images[0]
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


def run(rid, p):
    try:
        send({"id": rid, "result": generate(rid, p)})
    except Cancelled:
        send({"id": rid, "error": {"code": "cancelled", "message": "cancelled"}})
    except torch.cuda.OutOfMemoryError as error:
        send({"id": rid, "error": {"code": "out_of_memory", "message": str(error).splitlines()[0]}})
    except Failure as error:
        send({"id": rid, "error": {"code": error.code, "message": str(error)}})
    except Exception as error:  # noqa: BLE001 - whatever failed, the caller is waiting for this request's answer
        traceback.print_exc()
        send({"id": rid, "error": {"code": "error", "message": f"{type(error).__name__}: {error}"}})
    finally:
        running["id"] = None
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
        if trim:
            trim(0)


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
