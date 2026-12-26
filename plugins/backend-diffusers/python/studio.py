"""Offline Qwen-Image-Layered and IC-Light. No model repository Python or serialized Python objects are loaded."""

import math
from pathlib import Path

import diffusers
import numpy as np
import torch
import transformers
from PIL import Image, ImageOps
from safetensors import safe_open


class StudioError(ValueError):
    """An actionable input, model or device problem, without paths or the prompt."""


# Explicit components: a local pipeline's model_index.json must not be able to select a custom pipeline or module.
def load_layered(folder, dtype=torch.bfloat16):
    root = Path(folder)
    options = {"use_safetensors": True, "local_files_only": True}
    pipe = diffusers.QwenImageLayeredPipeline(
        scheduler=diffusers.FlowMatchEulerDiscreteScheduler.from_pretrained(root / "scheduler", local_files_only=True),
        tokenizer=transformers.Qwen2Tokenizer.from_pretrained(root / "tokenizer", local_files_only=True),
        processor=transformers.Qwen2VLProcessor.from_pretrained(root / "processor", local_files_only=True),
        text_encoder=transformers.Qwen2_5_VLForConditionalGeneration.from_pretrained(root / "text_encoder", dtype=dtype, **options),
        vae=diffusers.AutoencoderKLQwenImage.from_pretrained(root / "vae", torch_dtype=dtype, **options),
        transformer=diffusers.QwenImageTransformer2DModel.from_pretrained(root / "transformer", torch_dtype=dtype, **options),
    )
    # One RGBA layer per decode, even when all eight are requested.
    pipe.vae.enable_slicing()
    return pipe


@torch.no_grad()
def merge_offset(unet, offset, background):
    """IC-Light publishes *deltas* to SD 1.5. Start the extra foreground/background channels at zero before adding them."""
    conv = unet.conv_in
    channels = 12 if background else 8
    expanded = torch.nn.Conv2d(channels, conv.out_channels, conv.kernel_size, conv.stride, conv.padding, dtype=conv.weight.dtype)
    expanded.weight.zero_()
    expanded.weight[:, :4].copy_(conv.weight)
    expanded.bias = conv.bias
    unet.conv_in = expanded
    weights = unet.state_dict()
    with safe_open(offset, framework="pt", device="cpu") as delta:
        if weights.keys() != set(delta.keys()):
            raise StudioError("IC-Light 权重和底模不匹配，请使用官方 SD 1.5 模型文件夹")
        for name, weight in weights.items():
            change = delta.get_tensor(name)
            if change.shape != weight.shape:
                raise StudioError("IC-Light 权重形状不匹配：单图打光使用 FC，背景融合使用 FBC")
            weight.add_(change)


def load_relight(folder, offset, background, dtype=torch.float16):
    from diffusers.pipelines.stable_diffusion.safety_checker import StableDiffusionSafetyChecker

    root = Path(folder)
    variant = "fp16" if (root / "unet/diffusion_pytorch_model.fp16.safetensors").is_file() else None
    options = {"use_safetensors": True, "local_files_only": True, "variant": variant}
    unet = diffusers.UNet2DConditionModel.from_pretrained(root / "unet", torch_dtype=dtype, **options)
    merge_offset(unet, offset, background)
    pipe = diffusers.StableDiffusionImg2ImgPipeline(
        unet=unet,
        vae=diffusers.AutoencoderKL.from_pretrained(root / "vae", torch_dtype=dtype, **options),
        text_encoder=transformers.CLIPTextModel.from_pretrained(root / "text_encoder", dtype=dtype, **options),
        tokenizer=transformers.CLIPTokenizer.from_pretrained(root / "tokenizer", local_files_only=True),
        safety_checker=StableDiffusionSafetyChecker.from_pretrained(root / "safety_checker", dtype=dtype, **options),
        feature_extractor=transformers.CLIPImageProcessor.from_pretrained(root / "feature_extractor", local_files_only=True),
        scheduler=diffusers.DPMSolverMultistepScheduler(
            num_train_timesteps=1000, beta_start=0.00085, beta_end=0.012, algorithm_type="sde-dpmsolver++",
            use_karras_sigmas=True, steps_offset=1,
        ),
    )
    pipe.vae.enable_slicing()
    return pipe


def inputs(p):
    with Image.open(p["input"]) as source:
        if "layers" in p:
            # Use the real input, not the size of the recipe card. Even eight such layers fit the 256 MP stack limit.
            if max(source.size) > 8192 or source.width * source.height > 16 * 1024**2:
                raise StudioError("生成式拆层支持长边不超过 8192 像素、总像素不超过 16 MP 的图片，请缩小后重试")
            # Diffusers fits the source to the square bucket's area, then rounds each side to the nearest 32.
            if min(source.size) * p["resolution"]**2 <= max(source.size) * 16**2:
                raise StudioError("图片过窄，无法生成图层，请调整宽高比后重试")
        picture = ImageOps.exif_transpose(source).convert("RGBA")
    if "layers" in p:
        return picture, None
    low, high = picture.getchannel("A").getextrema()
    if low == 255 or high == 0:
        raise StudioError("IC-Light 需要有透明区域和可见主体的前景，请先抠图或选择透明图层")
    if "background" not in p:
        return picture, None
    with Image.open(p["background"]) as source:
        backdrop = ImageOps.fit(ImageOps.exif_transpose(source).convert("RGB"), picture.size, method=Image.Resampling.LANCZOS)
    return picture, backdrop


def check_layer_size(path):
    # The editor opens the saved composite as well as each layer. PNG overhead can put a 16 MP RGBA file over its cap.
    if Path(path).stat().st_size > 64 * 1024**2:
        raise StudioError("拆层结果中有单张 PNG 超过 64 MiB，请缩小原图后重试")


def save_layers(layers, p, size, check):
    # Diffusers drops the extra latent (the original input) itself. Qwen's official PPTX exporter places the
    # remaining RGBA images in the order returned, adding each on top of its predecessors.
    if len(layers) != len(p["files"]) or any(layer.mode != "RGBA" for layer in layers):
        raise StudioError("生成式拆层未返回所需的 RGBA 图层，请检查模型文件和运行环境")
    composite = Image.new("RGBA", size)
    for path, layer in zip(p["files"], layers, strict=True):
        check()
        if layer.size != size:
            layer = layer.resize(size, Image.Resampling.LANCZOS)
        layer.save(path)
        check_layer_size(path)
        composite.alpha_composite(layer)
    return composite


def light_field(size, p):
    """Extend IC-Light's directional gradients to any point on the canvas, before the VAE and denoising."""
    width, height = size
    x, y = np.linspace(-1, 1, width, dtype=np.float32), np.linspace(-1, 1, height, dtype=np.float32)
    level = np.clip(0.5 + (p["x"] - 0.5) * x + (p["y"] - 0.5) * y[:, None], 0, 1)
    # A black gel still has a directional shadow; keep a small neutral floor for the source.
    color = np.frombuffer(bytes.fromhex(p["color"][1:]), dtype=np.uint8).astype(np.float32)
    return 127 + p["strength"] * (level[:, :, None] * (16 + color * (239 / 255)) - 127)


def relight(pipe, picture, backdrop, p, args, check, device):
    # Keep the foreground's field of view and restore the exact canvas and original matte after the native SD pass.
    scale = min(1024 / max(picture.size), math.sqrt(512 * 768 / (picture.width * picture.height)))
    size = tuple(max(64, round(side * scale / 64) * 64) for side in picture.size)
    foreground = picture.resize(size, Image.Resampling.LANCZOS)
    matte = Image.new("RGB", size, (127,) * 3)
    matte.paste(foreground, mask=foreground.getchannel("A"))
    field = light_field(size, p)
    conditioning = [np.asarray(matte)]
    if backdrop is not None:
        # FBC sees the actual uploaded background as the second four VAE channels, not a prompt describing it.
        background = np.asarray(backdrop.resize(size, Image.Resampling.LANCZOS))
        conditioning.append(background)
        field = 0.6 * background + 0.4 * field
    # IC-Light uses 127 as exactly zero for the transparent regions. Encode once, including the lighting initialization.
    pixels = torch.from_numpy(np.stack([*conditioning, field])).movedim(-1, 1).to(device=device, dtype=pipe.vae.dtype)
    codes = pipe.vae.encode(pixels.div_(127).sub_(1)).latent_dist.mode() * pipe.vae.config.scaling_factor
    concat = codes[:-1].flatten(0, 1).unsqueeze(0)
    check()

    def condition(_module, args):
        # Guidance duplicates the noisy sample. Both predictions must see the very same extra channels.
        sample, *rest = args
        return (torch.cat((sample, concat.expand(sample.shape[0], -1, -1, -1)), dim=1), *rest)

    # Keep the normal Diffusers sampler, callbacks and Accelerate offload hooks. The per-picture condition is
    # scoped to this run; cancellation must not leave it on the cached model.
    handle = pipe.unet.register_forward_pre_hook(condition)
    try:
        # Img2img skips the early timesteps. Compensate so the requested number of denoising steps actually runs.
        result = pipe(image=codes[-1:], strength=0.85, num_inference_steps=math.ceil(p["steps"] / 0.85), guidance_scale=2.0, **args)
    finally:
        handle.remove()
    if result.nsfw_content_detected and result.nsfw_content_detected[0]:
        raise StudioError("SD 1.5 安全检查未通过，请更换输入图片或描述")
    rendered = result.images[0].resize(picture.size, Image.Resampling.LANCZOS)
    base = picture.convert("RGB") if backdrop is None else backdrop
    if backdrop is not None:
        base.paste(picture, mask=picture.getchannel("A"))
    output = Image.blend(base, rendered, p["strength"])
    if backdrop is None:
        output.putalpha(picture.getchannel("A"))
    return output


@torch.inference_mode()
def render(pipe, pictures, p, seed, on_step, check, device="cuda"):
    picture, backdrop = pictures
    args = {"prompt": p["prompt"].strip(), "generator": torch.Generator("cpu").manual_seed(seed), "callback_on_step_end": on_step}
    check()
    if "layers" in p:
        # Auto-caption can itself run hundreds of token steps, before there is any diffusion callback.
        handle = pipe.text_encoder.register_forward_pre_hook(lambda *_: check())
        try:
            images = pipe(
                image=picture, layers=p["layers"], resolution=p["resolution"], num_inference_steps=p["steps"],
                true_cfg_scale=4.0, negative_prompt=" ", cfg_normalize=True, use_en_prompt=True, **args,
            ).images[0]
        finally:
            handle.remove()
        output = save_layers(images, p, picture.size, check)
    else:
        output = relight(pipe, picture, backdrop, p, args, check, device)
    check()
    output.save(p["output"])
    if "layers" in p:
        check_layer_size(p["output"])
    check()
    return {"seed": seed, "width": picture.width, "height": picture.height}
