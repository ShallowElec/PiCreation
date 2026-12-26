"""Offline adaptation of One-to-All Animation 1.3B-v2 inference (Apache-2.0; see NOTICE).
Copyright 2025 The Wan Team and The HuggingFace Team. All rights reserved.
"""

import gc
import hashlib
import html
import json
from pathlib import Path
import sys

import ftfy
import numpy as np
from safetensors import safe_open
import sentencepiece
import torch
from accelerate import cpu_offload
from diffusers import AutoencoderKLWan, FlowMatchEulerDiscreteScheduler
from transformers import UMT5Config, UMT5EncoderModel

from model import OneToAll, rotations, tokens
from motion import character, draw, extract


NEGATIVE = ("black background, Aerial view, aerial view, overexposed, low quality, deformation, "
            "a poor composition, bad hands, bad teeth, bad eyes, bad limbs, distortion")


def verified(parts):
    paths = {}
    for key, part in parts.items():
        try:
            with open(part["path"], "rb") as file:
                if hashlib.file_digest(file, "sha256").hexdigest() != part["sha256"]:
                    raise SystemExit(5)
        except OSError:
            raise SystemExit(5) from None
        paths[key] = part["path"]
    return paths


def load(model, paths, device, shared=False):
    # Construct on meta; convert one tensor at a time before moving it. In particular
    # never materialize a second, full-precision 22.7 GB copy of the text encoder.
    weights = {}
    for path in paths:
        with safe_open(path, framework="pt", device="cpu") as shard:
            for name in shard.keys():
                weights[name] = shard.get_tensor(name).bfloat16().to(device)
    if shared:
        weights["encoder.embed_tokens.weight"] = weights["shared.weight"]
    model.requires_grad_(False)
    model.load_state_dict(weights, strict=True, assign=True)
    return model.eval()


def text_encoder():
    # Wan-AI/Wan2.1-T2V-1.3B-Diffusers, text_encoder/config.json.
    return UMT5EncoderModel(UMT5Config(vocab_size=256384, d_model=4096, d_ff=10240, d_kv=64, num_heads=64,
                                       num_layers=24, tie_word_embeddings=False, scalable_attention=True))


def prompt_tokens(prompt, tokenizer_path):
    tokenizer = sentencepiece.SentencePieceProcessor(model_file=tokenizer_path)
    clean = " ".join(html.unescape(html.unescape(ftfy.fix_text(prompt))).split())
    ids = tokenizer.encode([clean, NEGATIVE], add_eos=True, num_threads=1)
    if len(ids[0]) > 512:
        raise SystemExit(8)
    return torch.nn.utils.rnn.pad_sequence([torch.tensor(row) for row in ids], batch_first=True)


def encode_text(ids, files, device):
    with torch.device("meta"):
        model = text_encoder()
    stream = torch.cuda.mem_get_info()[0] < 13 * 2**30
    load(model, (files[f"text{i}"] for i in range(1, 6)), "cpu" if stream else device, shared=True)
    if stream:
        cpu_offload(model, execution_device=device)
    ids = ids.to(device)
    mask = ids.ne(0)
    encoded = model(input_ids=ids, attention_mask=mask).last_hidden_state
    encoded.masked_fill_(~mask[..., None], 0)
    return torch.nn.functional.pad(encoded, (0, 0, 0, 512 - encoded.shape[1]))


def windows(frames):
    # Wan needs 4n+1 frames. Balance the last two windows instead of denoising a
    # tiny tail. Only the final window may extend past the real end (by <=3).
    groups = (frames - 5 + 3) // 4
    count = (groups + 18) // 19
    length, extra = divmod(groups, count)
    start = 0
    for i in range(count):
        end = start + 5 + 4 * (length + (i < extra))
        yield start, end
        start = end - 5


def animate(model, vae, embeddings, image, reference, poses, steps, seed, output):
    """Stream successive windows to the encoder. Keep only the last five frames for token replacement."""
    height, width = image.shape[:2]
    device, dtype = embeddings.device, embeddings.dtype
    generator = torch.Generator(device=device).manual_seed(seed)
    mean = embeddings.new_tensor(vae.config.latents_mean).view(1, 16, 1, 1, 1)
    std = embeddings.new_tensor(vae.config.latents_std).view_as(mean)

    def pixels(rgb):
        return torch.from_numpy(rgb).permute(3, 0, 1, 2)[None].to(device, dtype).div_(127.5).sub_(1)

    def encode(rgb):
        return (vae.encode(rgb).latent_dist.mode() - mean) / std

    # Align-to-reference uses a black mask, encoded by the same VAE as the image.
    picture = pixels(image[None])
    black = encode(torch.full_like(picture, -1))
    blank = model.image(torch.cat((black, black), dim=1))
    condition = model.image(torch.cat((encode(picture), black), dim=1))
    prefix = tokens(model.input_hint_block(pixels(draw(reference, width, height, reference=True)[None])))
    text = model.condition_embedder.text_embedder(embeddings)
    scheduler = FlowMatchEulerDiscreteScheduler(shift=7.0, num_train_timesteps=1000, use_dynamic_shifting=False)
    plan = list(windows(len(poses)))
    previous = None
    for chunk, (start, end) in enumerate(plan):
        size = end - start
        valid = min(end, len(poses)) - start
        controls = np.empty((size, height, width, 3), dtype=np.uint8)
        for i, pose in enumerate(poses[start:end]):
            controls[i] = draw(pose, width, height)
        controls[valid:] = controls[valid - 1]
        # The pose stem depends on neither timestep nor CFG; run it just once per window.
        hint = torch.cat((prefix, tokens(model.input_hint_block(pixels(controls)))))
        del controls
        latent_frames = 1 + (size - 1) // 4
        latent = torch.randn(1, 16, latent_frames, height // 8, width // 8, device=device, dtype=dtype, generator=generator)
        angles = rotations(latent_frames + 1, height // 16, width // 16, device)
        skip = 0
        if previous is not None:
            latent[:, :, :2] = encode(previous)
            skip = 2
        scheduler.set_timesteps(steps, device=device)
        for i, t in enumerate(scheduler.timesteps):
            noise = model(latent, t, text, condition, blank, hint, angles, previous is not None)
            latent[:, :, skip:] = scheduler.step(noise[:, :, skip:], t, latent[:, :, skip:], return_dict=False)[0]
            print("step", chunk * steps + i + 1, len(plan) * steps)
        frames = vae.decode(latent * std + mean, return_dict=False)[0].clamp_(-1, 1)
        if not torch.isfinite(frames).all():
            raise ArithmeticError("non-finite video")
        begin = 5 if previous is not None else 0
        previous = frames[:, :, -5:].clone() if end < len(poses) else None
        rgb = frames[0, :, begin:valid].permute(1, 2, 3, 0)
        rgb.add_(1).mul_(127.5).round_().byte().contiguous().cpu().numpy().tofile(output)
        del frames, rgb, hint


@torch.inference_mode()
def main(config):
    if not torch.cuda.is_available() or not torch.cuda.is_bf16_supported(including_emulation=False):
        raise SystemExit(6)
    device = torch.device("cuda:0")
    if torch.cuda.get_device_properties(device).total_memory < 11.5 * 2**30:
        raise SystemExit(7)
    job = json.loads(config.read_text(encoding="utf8"))
    image = character(job["character"], job["width"], job["height"])
    files = verified(job["files"])
    ids = prompt_tokens(job["prompt"], files["tokenizer"])
    raw = config.with_name("frames")
    reference, poses = extract(files, image, raw, job["frames"])
    raw.unlink()
    print("text")
    embeddings = encode_text(ids, files, device)
    gc.collect()
    torch.cuda.empty_cache()
    with torch.device("meta"):
        vae = AutoencoderKLWan()
        model = OneToAll()
    load(vae, [files["vae"]], device)
    vae.enable_tiling()
    load(model, [files["animation1"], files["animation2"]], device)
    with config.with_name("animation.rgb").open("wb") as output:
        animate(model, vae, embeddings, image, reference, poses, job["steps"], job["seed"], output)


if __name__ == "__main__":
    try:
        main(Path(sys.argv[1]))
    except (torch.OutOfMemoryError, MemoryError):
        raise SystemExit(7) from None
    except OSError:
        raise SystemExit(9) from None
