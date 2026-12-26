"""Full-size line extraction using JKLinenet v1.0.0 (see NOTICE-ink)."""

from pathlib import Path

from PIL import Image

from worker import fail, picture, progress, verified


def _page(path, *, decode):
    try:
        with Image.open(path, formats=("PNG", "JPEG", "WEBP")) as source:
            if getattr(source, "is_animated", False):
                fail(2)
            if max(source.size) > 8192 or source.width * source.height > 4096**2:
                fail(3)
            if not decode:
                return source.size
            import numpy as np
            if source.has_transparency_data:
                rgba = source if source.mode == "RGBA" else source.convert("RGBA")
                paper = Image.new("RGB", source.size, "white")
                paper.paste(rgba, mask=rgba)
                return np.array(paper)
            return np.array(source if source.mode == "RGB" else source.convert("RGB"))
    except (OSError, SyntaxError, ValueError, Image.DecompressionBombError):
        fail(2)


def inspect(p):
    style = p["spec"].get("style")
    if type(style) is not int or style not in (0, 1) or not 1 <= len(p["media"]) <= 12:
        fail(4)
    for index, path in enumerate(p["media"]):
        size = _page(path, decode=False)
        if index == 0 and size != (p["width"], p["height"]):
            fail(3)


def _starts(length):
    last = max(length - 512, 0)
    return [*range(0, last, 384), last]


def _extract(model, path, style, window, advance):
    import numpy as np
    import torch
    from torch.nn import functional as F

    pixels = torch.from_numpy(_page(path, decode=True)).permute(2, 0, 1)
    _, height, width = pixels.shape
    scale = 320 / max(height, width)
    h, w = max(1, round(height * scale)), max(1, round(width * scale))
    rgb = pixels.unsqueeze(0).float().div_(255)
    del pixels
    small = F.interpolate(rgb, size=(h, w), mode="bilinear", align_corners=False)
    page = model.e_sem_page.encode_page(F.pad(small, (0, 320 - w, 0, 320 - h), value=1))

    # Overlap the 512px crops at native resolution, including a final edge-aligned crop.
    ink = np.zeros((height, width), dtype=np.float32)
    weight = np.zeros_like(ink)
    ys, xs = _starts(height), _starts(width)
    for row, y in enumerate(ys):
        for col, x in enumerate(xs):
            area = np.s_[y:y + 512, x:x + 512]
            crop = rgb[..., area[0], area[1]]
            ch, cw = crop.shape[-2:]
            if ch < 512 or cw < 512:
                crop = F.pad(crop, (0, 512 - cw, 0, 512 - ch), value=1)
            # The page encoder is stride 8; the ROI includes the white padding.
            roi = np.array([x, y, x + 512, y + 512], dtype=np.float32) * (scale / 8)
            probs = model(crop, page, roi.tolist(), style)[0, 0].sigmoid_().numpy()
            ink[area] += probs[:ch, :cw] * window[:ch, :cw]
            weight[area] += window[:ch, :cw]
            advance((row * len(xs) + col + 1) / (len(ys) * len(xs)))

    ink /= weight
    if not np.isfinite(ink).all():
        fail(9)
    np.subtract(1, ink, out=ink)
    ink *= 255
    np.rint(ink, out=ink)
    return Image.fromarray(ink.astype(np.uint8))


def run(p):
    with verified(p["files"]["weights"], p["hashes"]["weights"]) as stream:
        import numpy as np
        import torch
        from jklinenet import JKLinenet

        torch.set_num_threads(min(4, torch.get_num_threads()))
        state = torch.load(stream, map_location="cpu", weights_only=True)
    with torch.device("meta"):
        model = JKLinenet()
    model.load_state_dict(state, strict=True, assign=True)
    model.eval()
    hann = np.hanning(514)[1:-1].astype(np.float32)
    window = np.outer(hann, hann)
    style = torch.tensor([[p["spec"]["style"]]], dtype=torch.float32)
    outputs = []
    with torch.inference_mode():
        for index, path in enumerate(p["media"]):
            def advance(fraction):
                progress((index + fraction) / len(p["media"]))

            image = _extract(model, path, style, window, advance)
            name = f"ink-{index + 1}.png"
            image.save(Path(p["dir"]) / name)
            outputs.append(picture(name, *image.size))
    return {"outputs": outputs}
