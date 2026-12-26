"""MuseTalk 1.5 single-step latent inpainting. Adapted from TMElyralab/MuseTalk (MIT, see ../NOTICE)."""

import math

import numpy as np
import torch
from diffusers import AutoencoderKL, UNet2DConditionModel
from PIL import Image
from transformers import WhisperConfig, WhisperFeatureExtractor
from transformers.models.whisper.modeling_whisper import WhisperEncoder


def networks(state, decoder, speech, device):
    """Construct only the fixed published architectures; no model directory, config or Python from a repository."""
    with torch.device('meta'):
        unet = UNet2DConditionModel(sample_size=64, in_channels=8, cross_attention_dim=384)
        vae = AutoencoderKL(sample_size=256, block_out_channels=(128, 256, 512, 512), layers_per_block=2,
                            down_block_types=('DownEncoderBlock2D',) * 4, up_block_types=('UpDecoderBlock2D',) * 4)
    unet.load_state_dict(state, assign=True)
    # The FT-MSE release predates Diffusers' attention layer rename.
    keys = {'.query.': '.to_q.', '.key.': '.to_k.', '.value.': '.to_v.', '.proj_attn.': '.to_out.0.'}
    for name in list(decoder):
        for old, new in keys.items():
            if old in name:
                decoder[name.replace(old, new)] = decoder.pop(name)
                break
    vae.load_state_dict(decoder, assign=True)
    encoder = WhisperEncoder(WhisperConfig())
    prefix = 'model.encoder.'
    encoder.load_state_dict({k[len(prefix):]: v for k, v in speech.items() if k.startswith(prefix)}, assign=True)
    # Preserve the VAE's full dynamic range; only the much larger U-Net uses half precision on CUDA.
    unet.to(device=device, dtype=torch.float32 if device == 'cpu' else torch.float16)
    return unet.eval(), vae.to(device).eval(), encoder.eval()


def speech_features(encoder, sound):
    """All five Whisper Tiny hidden states, sampled at 50 Hz in consecutive 30-second segments."""
    extractor = WhisperFeatureExtractor()
    samples = np.frombuffer(sound, dtype='<f4')
    parts = []
    for start in range(0, len(samples), 480000):
        segment = samples[start:start + 480000]
        mel = extractor(segment, sampling_rate=16000, return_tensors='pt').input_features
        states = encoder(mel, output_hidden_states=True).hidden_states
        parts.append(torch.stack(states, dim=2)[0, :math.ceil(len(segment) / 320)])
    # At the training rate of 25 fps, two frames of left context = four 20 ms features.
    # Keep that real-time window at other frame rates instead of rounding the video clock.
    return torch.cat([parts[0].new_zeros((4, 5, 384)), *parts, parts[0].new_zeros((6, 5, 384))])


def mouth_mask():
    # Keep the full face as model context but blend only inside the mouth guide, below the nose.
    y, x = np.ogrid[:256, :256]
    radius = np.hypot((x + 0.5 - 128) / 80, (y + 0.5 - 184) / 42)
    t = np.clip((1 - radius) / 0.30, 0, 1)
    return Image.fromarray(np.rint(255 * t * t * (3 - 2 * t)).astype(np.uint8))


class MuseTalk:
    @torch.inference_mode()
    def __init__(self, unet, vae, encoder, sound, fps):
        self.unet, self.vae, self.fps = unet, vae, fps
        self.hidden = speech_features(encoder, sound).to(unet.device, unet.dtype)
        angle = torch.arange(50)[:, None] * torch.exp(torch.arange(0, 384, 2) * (-math.log(10000) / 384))
        self.position = torch.stack((angle.sin(), angle.cos()), dim=2).reshape(1, 50, 384).to(unet.device, unet.dtype)
        self.step = torch.zeros(1, dtype=torch.long, device=unet.device)
        self.mask = mouth_mask()

    @torch.inference_mode()
    def __call__(self, face, frame):
        index = math.floor(frame * 50 / self.fps)
        prompt = self.hidden[index:index + 10].reshape(1, 50, 384) + self.position
        rgb = np.array(face.resize((256, 256), Image.Resampling.LANCZOS))
        image = torch.from_numpy(rgb).to(self.vae.device, self.vae.dtype).permute(2, 0, 1).div_(127.5).sub_(1)
        # Channels 0:4 encode the blacked-out lower half; 4:8 encode the complete reference face.
        pair = image.repeat(2, 1, 1, 1)
        pair[0, :, 128:] = -1
        scale = self.vae.config.scaling_factor
        latents = self.vae.encode(pair).latent_dist.sample().reshape(1, 8, 32, 32).mul_(scale)
        prediction = self.unet(latents.to(self.unet.dtype), self.step, encoder_hidden_states=prompt).sample
        result = self.vae.decode(prediction.to(self.vae.dtype) / scale).sample[0]
        pixels = result.add_(1).mul_(127.5).clamp_(0, 255).round_().byte().permute(1, 2, 0).cpu().numpy()
        if self.mask.size != face.size:
            self.mask = self.mask.resize(face.size, Image.Resampling.BILINEAR)
        face.paste(Image.fromarray(pixels).resize(face.size, Image.Resampling.BICUBIC), mask=self.mask)
        return face
