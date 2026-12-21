// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- desktop typecheck reaches this source through project references.
/// <reference path="../raw.d.ts" />

import { createHash } from 'node:crypto'
import { z } from 'zod'
import requirements from './sd15.requirements.txt?raw'

/** The only model recipe the initial Colab integration is allowed to run. */
export const colabSd15Recipe = {
  accelerator: 'T4',
  model: 'stable-diffusion-v1-5/stable-diffusion-v1-5',
  revision: '451f4fe16113bff5a5d2269ed5ad43b0592e9a14',
  width: 512,
  height: 512,
  steps: 20,
  strength: 0.6,
  guidanceScale: 7.5,
  scheduler: 'DPMSolverMultistepScheduler',
  input: 'input.png',
  task: 'task.json',
  script: 'sd15_img2img.py',
  requirements: 'sd15.requirements.txt',
  output: 'result.png',
  remoteDir: '/content',
  inputLimit: 10 * 1024 * 1024,
  outputLimit: 2 * 1024 * 1024,
  deadlineMs: 20 * 60_000,
} as const

const requestSchema = z.object({
  prompt: z.string().trim().min(1).max(2_000),
  seed: z.int().min(0).max(0xffff_ffff),
})

/** A checked task whose script takes only `task.json` and `input.png` from the task folder. */
export interface ColabSd15Task {
  recipe: typeof colabSd15Recipe
  script: string
  requirements: string
  task: string
}

export function colabSd15Task(request: z.input<typeof requestSchema>): ColabSd15Task {
  const parsed = requestSchema.parse(request)
  const recipe = colabSd15Recipe
  return {
    recipe,
    script: sd15Img2ImgScript,
    requirements,
    task: `${JSON.stringify(
      {
        model: recipe.model,
        revision: recipe.revision,
        prompt: parsed.prompt,
        seed: parsed.seed,
        width: recipe.width,
        height: recipe.height,
        steps: recipe.steps,
        strength: recipe.strength,
        guidanceScale: recipe.guidanceScale,
        scheduler: recipe.scheduler,
      },
      null,
      2,
    )}\n`,
  }
}

/**
 * This runs in Colab's fixed /content directory. It deliberately has no arguments that could choose a model, path,
 * code, output name, or accelerator: the host writes the fixed files from `colabSd15Recipe` before calling it.
 */
const requirementsSha256 = createHash('sha256').update(requirements).digest('hex')

const sd15Img2ImgScript = String.raw`from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import struct
import subprocess
import sys
from pathlib import Path

MODEL = "stable-diffusion-v1-5/stable-diffusion-v1-5"
REVISION = "451f4fe16113bff5a5d2269ed5ad43b0592e9a14"
WIDTH = 512
HEIGHT = 512
STEPS = 20
STRENGTH = 0.6
GUIDANCE_SCALE = 7.5
SCHEDULER = "DPMSolverMultistepScheduler"
INPUT_LIMIT = 10 * 1024 * 1024
OUTPUT_LIMIT = 2 * 1024 * 1024
ROOT = Path("/content")
REQUIREMENTS = ROOT / "sd15.requirements.txt"
VENV = ROOT / ".picreation-sd15-venv"
EXPECTED_REQUIREMENTS_SHA256 = "${requirementsSha256}"
STATIC_BODY = "import runpy, sys; sys.argv = ['/content/sd15_img2img.py', '--prepared']; runpy.run_path('/content/sd15_img2img.py', run_name='__main__')"


def fail(message: str) -> None:
    raise ValueError(message)


def task(root: Path) -> dict[str, object]:
    task_file = root / "task.json"
    if task_file.stat().st_size > 16 * 1024:
        fail("task.json is too large")
    parsed = json.loads(task_file.read_text(encoding="utf-8"))
    if not isinstance(parsed, dict):
        fail("task.json must be an object")
    expected = {"model", "revision", "prompt", "seed", "width", "height", "steps", "strength", "guidanceScale", "scheduler"}
    if set(parsed) != expected:
        fail("task.json has unexpected fields")
    if parsed["model"] != MODEL or parsed["revision"] != REVISION:
        fail("task.json does not name the approved model")
    if parsed["width"] != WIDTH or parsed["height"] != HEIGHT or parsed["steps"] != STEPS or parsed["strength"] != STRENGTH:
        fail("task.json does not use the approved image settings")
    if parsed["guidanceScale"] != GUIDANCE_SCALE or parsed["scheduler"] != SCHEDULER:
        fail("task.json does not use the approved scheduler")
    if not isinstance(parsed["prompt"], str) or not 0 < len(parsed["prompt"].strip()) <= 2000:
        fail("prompt must be between 1 and 2000 characters")
    if isinstance(parsed["seed"], bool) or not isinstance(parsed["seed"], int) or not 0 <= parsed["seed"] <= 0xFFFFFFFF:
        fail("seed must be an unsigned 32-bit integer")
    return parsed


def input_png(root: Path) -> None:
    input_file = root / "input.png"
    if input_file.stat().st_size > INPUT_LIMIT:
        fail("input.png is too large")
    header = input_file.read_bytes()[:24]
    if len(header) != 24 or header[:8] != b"\x89PNG\r\n\x1a\n" or header[12:16] != b"IHDR":
        fail("input.png must be a PNG")
    width, height = struct.unpack(">II", header[16:24])
    if (width, height) != (WIDTH, HEIGHT):
        fail("input.png must be 512 by 512")


def prepared_python() -> Path:
    if not REQUIREMENTS.is_file():
        fail("the locked requirements file is missing")
    requirements_sha256 = hashlib.sha256(REQUIREMENTS.read_bytes()).hexdigest()
    if requirements_sha256 != EXPECTED_REQUIREMENTS_SHA256:
        fail("the locked requirements file does not match this PiCreation release")

    python = VENV / "bin" / "python"
    marker = VENV / ".picreation-sd15-requirements-sha256"
    if python.is_file() and marker.is_file() and marker.read_text(encoding="ascii").strip() == requirements_sha256:
        return python
    if VENV.exists():
        shutil.rmtree(VENV)
    # The notebook image provides pip but may omit ensurepip. Install only into the isolated interpreter.
    subprocess.run([sys.executable, "-m", "venv", "--without-pip", str(VENV)], check=True)
    subprocess.run(
        [
            sys.executable,
            "-m",
            "pip",
            "--python",
            str(python),
            "install",
            "--quiet",
            "--disable-pip-version-check",
            "--no-input",
            "--no-cache-dir",
            "--only-binary",
            ":all:",
            "--require-hashes",
            "-r",
            str(REQUIREMENTS),
        ],
        check=True,
    )
    marker.write_text(requirements_sha256 + "\n", encoding="ascii")
    return python


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--prepared", action="store_true")
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--check-root")
    # An IPython cell inherits the notebook server's argv. Only the separate script runs with explicit flags.
    args = parser.parse_args(None if "__file__" in globals() else [])
    if args.check_root and not args.check:
        fail("--check-root only works with --check")
    root = Path(args.check_root).resolve() if args.check_root else ROOT
    values = task(root)
    input_png(root)
    if args.check:
        print("validated SD 1.5 task")
        return
    if not args.prepared:
        subprocess.run([str(prepared_python()), "-I", "-c", STATIC_BODY], check=True)
        return

    try:
        import torch
        from diffusers import DPMSolverMultistepScheduler, StableDiffusionImg2ImgPipeline
        from PIL import Image
    except ImportError as error:
        fail("the locked Diffusers environment is not installed: " + str(error))

    if not torch.cuda.is_available():
        fail("a CUDA T4 runtime is required")
    device_name = torch.cuda.get_device_name(0)
    if "T4" not in device_name.upper() or torch.cuda.get_device_properties(0).total_memory < 14 * 1024**3:
        fail("this task requires an NVIDIA T4 runtime")

    input_file = root / "input.png"
    output_file = root / "result.png"
    image = Image.open(input_file)
    image.load()
    if image.format != "PNG" or image.mode != "RGB" or image.size != (WIDTH, HEIGHT):
        fail("input.png must be an RGB 512 by 512 PNG")
    pipe = StableDiffusionImg2ImgPipeline.from_pretrained(
        MODEL,
        revision=REVISION,
        torch_dtype=torch.float16,
        use_safetensors=True,
        variant="fp16",
    ).to("cuda")
    pipe.scheduler = DPMSolverMultistepScheduler.from_config(pipe.scheduler.config, algorithm_type="dpmsolver++")
    if pipe.safety_checker is None:
        fail("the model safety checker is unavailable")
    generated = pipe(
        prompt=values["prompt"],
        image=image,
        strength=STRENGTH,
        num_inference_steps=STEPS,
        guidance_scale=GUIDANCE_SCALE,
        generator=torch.Generator(device="cuda").manual_seed(values["seed"]),
    )
    if generated.nsfw_content_detected and any(generated.nsfw_content_detected):
        fail("the safety checker rejected this image")
    generated.images[0].convert("RGB").save(output_file, format="PNG", optimize=True)
    if output_file.stat().st_size > OUTPUT_LIMIT:
        output_file.unlink()
        fail("result.png is too large")
    header = output_file.read_bytes()[:24]
    if len(header) != 24 or header[:8] != b"\x89PNG\r\n\x1a\n" or header[12:16] != b"IHDR":
        fail("result.png is not a PNG")
    width, height = struct.unpack(">II", header[16:24])
    if (width, height) != (WIDTH, HEIGHT):
        fail("result.png is not 512 by 512")


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        if "__file__" not in globals():
            raise
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
`
