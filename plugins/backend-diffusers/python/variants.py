"""
Which variant of a diffusers folder's weights to load. It reads only file names, so it runs and is tested without
diffusers; server.py passes its answer to `from_pretrained`.
"""

import json
import os
import re

# fp16 weights as diffusers and transformers name them: `model.fp16.safetensors`, the parts
# `model.fp16-00001-of-00002.safetensors`, and the older `model-00001-of-00002.fp16.safetensors`.
HALF = re.compile(r"\.fp16(-\d{5}-of-\d{5})?\.(safetensors|bin)$|-\d{5}-of-\d{5}\.fp16\.(safetensors|bin)$")


def variant(folder):
    """
    `fp16` when the folders diffusers looks in hold fp16 weights, else None. For a pipeline folder those are the
    subfolders its `model_index.json` names, as diffusers 0.43 counts them (`_identify_model_variants`): given a
    variant none of them has, it refuses to load; given one some have, it loads their fp16 weights and the others'
    plain ones. A component folder, which has no `model_index.json`, is looked in itself. Without a variant diffusers
    loads only weights of no variant, and the site kit downloads just the fp16 ones of a folder that has them for every
    component.
    """
    index = os.path.join(folder, "model_index.json")
    if os.path.isfile(index):
        with open(index, encoding="utf-8") as f:
            components = json.load(f)
        folders = [os.path.join(folder, name) for name in os.listdir(folder) if name in components]
    else:
        folders = [folder]
    return "fp16" if any(os.path.isdir(f) and any(HALF.search(name) for name in os.listdir(f)) for f in folders) else None
