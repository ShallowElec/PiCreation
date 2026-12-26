"""Exercise the real inference and media path with small CPU networks and no pretrained files."""

import sys
import wave
from pathlib import Path

import numpy as np
import torch
from diffusers import AutoencoderKL, UNet2DConditionModel
from PIL import Image
from transformers import WhisperConfig
from transformers.models.whisper.modeling_whisper import WhisperEncoder

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from clip import check
from lip import align, audio_input, capture, probe, render
from musetalk import MuseTalk


torch.set_num_threads(2)
torch.manual_seed(400)
ffmpeg, directory = sys.argv[1], Path(sys.argv[2])
p = dict(ffmpeg=ffmpeg, dir=str(directory), video=str(directory / 'source.webm'), audio=str(directory / 'dub.wav'),
         width=128, height=80, face=[0, 0, 0.5, 1], offset=-0.12)
fps, count = probe(p)
assert (fps, count) == (25, 8)
assert align(p, fps, count) == (0, 1920)
with wave.open(p['audio']) as source:
    original = np.frombuffer(source.readframes(7680), dtype='<i2')
track = np.fromfile(directory / 'aligned.pcm', dtype='<i2').reshape(-1, 2)
assert np.max(np.abs(track[:1920, 0] - original[-1920:] * 2 ** -0.5)) < 2
assert not track[1920:].any()
p['offset'] = 0.08
interval = align(p, fps, count)
assert interval == (3840, 11520)
sound = capture([ffmpeg, *audio_input(p), '-ac', '1', '-ar', '16000', '-f', 'f32le', '-'], 'audio')
unet = UNet2DConditionModel(sample_size=64, in_channels=8, block_out_channels=(8, 8, 16, 16), layers_per_block=1,
                            norm_num_groups=4, attention_head_dim=2, cross_attention_dim=384)
vae = AutoencoderKL(block_out_channels=(8, 8, 8, 8), down_block_types=('DownEncoderBlock2D',) * 4,
                    up_block_types=('UpDecoderBlock2D',) * 4, norm_num_groups=4, layers_per_block=1, sample_size=256)
edit = MuseTalk(unet.eval(), vae.eval(), WhisperEncoder(WhisperConfig()).eval(), sound, fps)
face = Image.new('RGB', (64, 80), '#432816')
before = np.array(face)
after = np.array(edit(face, 3))
assert (before[:40] == after[:40]).all() and (before[:, :10] == after[:, :10]).all()
assert (before[54:60, 29:35] != after[54:60, 29:35]).any()
assert render(p, fps, count, interval, edit) == 8
check(ffmpeg, directory / 'dub.webm')
