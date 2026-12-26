"""StarVector-1B, Moonbox INT8 ONNX release. See NOTICE-vector for provenance."""

import os
from io import BytesIO
from pathlib import Path

from PIL import Image

from art import from_svg, raster, validate
from worker import fail, picture, progress


def _image(p, *, decode):
    try:
        with Image.open(p["media"][0], formats=("PNG", "JPEG", "WEBP")) as image:
            if getattr(image, "is_animated", False):
                fail(2)
            w, h = image.size
            if max(w, h) > 8192 or w * h > 4096**2 or (w, h) != (p["width"], p["height"]):
                fail(3)
            if not decode:
                image.verify()
                return
            side = max(w, h)
            if image.has_transparency_data or w != h:
                square = Image.new("RGB", (side, side), "white")
                rgb = image.convert("RGBA") if image.has_transparency_data else image
                square.paste(rgb, ((side - w) // 2, (side - h) // 2), rgb if rgb.mode == "RGBA" else None)
            else:
                square = image if image.mode == "RGB" else image.convert("RGB")
            return square.resize((224, 224), Image.Resampling.BICUBIC)
    except (OSError, SyntaxError, ValueError, Image.DecompressionBombError):
        fail(2)


def inspect(p):
    if len(p["media"]) != 1 or p["spec"].keys() - {"kind", "art"}:
        fail(4)
    _image(p, decode=False)
    if "art" in p["spec"]:
        try:
            validate(p["spec"]["art"], p["width"], p["height"])
        except ValueError:
            fail(4)


def _generate(p):
    files = p["files"]
    # The host verifies all five digests. ORT opens the external initializer by its relative
    # name, so the verified sidecar must be exactly the one the pinned graph will open.
    if files.keys() != {"decoder", "weights", "image", "embed", "tokenizer"}:
        fail(5)
    decoder = Path(files["decoder"])
    if decoder.with_name("decoder.onnx.data") != Path(files["weights"]) or decoder.is_symlink():
        fail(5)

    import numpy as np
    import onnxruntime as ort
    from tokenizers import Tokenizer

    ort.disable_telemetry_events()
    options = ort.SessionOptions()
    options.intra_op_num_threads = min(8, max(1, (os.cpu_count() or 4) // 2))
    # Every next token grows the cache by one; its memory pattern will not be reused.
    options.enable_mem_pattern = False

    def session(key):
        return ort.InferenceSession(files[key], options, providers=["CPUExecutionProvider"])

    progress(0.05)
    rgb = np.asarray(_image(p, decode=True), dtype=np.float32) / 255
    rgb -= np.array([0.48145466, 0.4578275, 0.40821073], np.float32)
    rgb /= np.array([0.26862954, 0.26130258, 0.27577711], np.float32)
    prefix, = session("image").run(None, {"image": rgb.transpose(2, 0, 1)[None]})
    if prefix.shape != (1, 257, 2048) or not np.isfinite(prefix).all():
        fail(5)
    progress(0.12)
    tokenizer = Tokenizer.from_file(files["tokenizer"])
    ids = tokenizer.encode("<svg", add_special_tokens=False).ids
    if tokenizer.get_vocab_size() != 49156 or ids != [46, 3672]:
        fail(5)
    embedder = session("embed")

    def embed(tokens):
        values, = embedder.run(None, {"input_ids": np.asarray([tokens], dtype=np.int64)})
        if values.shape != (1, len(tokens), 2048):
            fail(5)
        return values.astype(np.float16, copy=False)

    hidden = np.concatenate((prefix, embed(ids)), axis=1, dtype=np.float16)
    model = session("decoder")
    past = [f"past_key_values.{i}" for i in range(24)]
    outputs = ["logits", *(f"present.{i}" for i in range(24))]
    if ({v.name for v in model.get_inputs()} != {"inputs_embeds", "position_ids", *past}
            or {v.name for v in model.get_outputs()} != set(outputs)):
        fail(5)
    # GPTBigCode's multi-query attention packs K and V together in each layer.
    cache = [np.empty((1, 0, 256), dtype=np.float16)] * len(past)
    offset = 0
    limit = 4000
    for step in range(limit):
        if step % 16 == 0:
            progress(0.2 + 0.7 * step / limit)
        end = offset + hidden.shape[1]
        logits, *cache = model.run(outputs, {
            "inputs_embeds": hidden, "position_ids": np.arange(offset, end, dtype=np.int64)[None],
            **dict(zip(past, cache, strict=True)),
        })
        if logits.shape != (1, 49156) or any(c.shape != (1, end, 256) or c.dtype != np.float16 for c in cache):
            fail(5)
        token = int(logits.argmax())
        if not np.isfinite(logits[0, token]):
            fail(9)
        if token == 0:
            break
        ids.append(token)
        # BPE merges the start of </svg> with a preceding /> or >. A fixed token suffix misses it.
        if "</svg>" in tokenizer.decode(ids[-6:], skip_special_tokens=False):
            break
        offset, hidden = end, embed([token])
    return tokenizer.decode(ids, skip_special_tokens=False)


def run(p):
    w, h = p["width"], p["height"]
    generated = "art" not in p["spec"]
    if generated:
        text = _generate(p)
        try:
            art = from_svg(text, w, h)
        except (ValueError, IndexError, ArithmeticError):
            fail(20)
    else:
        art = p["spec"]["art"]
    progress(0.94)
    png = raster(art, w, h)
    if generated:
        with Image.open(BytesIO(png), formats=("PNG",)) as preview:
            if preview.getbbox() is None:
                fail(9)
    name = "vector.png"
    (Path(p["dir"]) / name).write_bytes(png)
    progress(1)
    return {"outputs": [picture(name, w, h)], "studioData": {"art": art}}
