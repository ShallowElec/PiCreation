"""
Which variant of a diffusers folder's weights to load. It reads only file names, so it runs and is tested without
diffusers; server.py passes its answer to `from_pretrained`.
"""

import os
import re

# fp16 weights as diffusers and transformers name them: `model.fp16.safetensors`, the parts
# `model.fp16-00001-of-00002.safetensors`, and the older `model-00001-of-00002.fp16.safetensors`.
HALF = re.compile(r"\.fp16(-\d{5}-of-\d{5})?\.(safetensors|bin)$|-\d{5}-of-\d{5}\.fp16\.(safetensors|bin)$")


def variant(folder):
    """
    `fp16` when `folder` or one of its subfolders holds fp16 weights, else None. Without it diffusers loads only weights
    of no variant, and the site kit downloads just the fp16 ones of a folder that has them for every component; with it,
    diffusers 0.43 loads the fp16 weights of each component folder that has them and the others' plain ones.
    """
    folders = [folder, *(os.path.join(folder, name) for name in os.listdir(folder))]
    return "fp16" if any(os.path.isdir(f) and any(HALF.search(name) for name in os.listdir(f)) for f in folders) else None
