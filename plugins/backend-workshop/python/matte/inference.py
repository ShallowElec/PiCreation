"""Stream MatAnyone 2 alpha into a straight foreground, matte and composited video."""

import json
import re
import sys
from contextlib import closing
from pathlib import Path
from zipfile import ZipFile

import cv2
import numpy as np
from PIL import Image, ImageOps, UnidentifiedImageError

from clips import encode_many, frames, probe
from worker import fail, progress, verified

FORMATS = ('PNG', 'JPEG', 'WEBP')
SOURCE = 'MatAnyone2-0079197acd6d16a741f71558809c06c586c579e0'


def guidance(p, path, size):
    try:
        image = Image.open(path, formats=FORMATS)
    except UnidentifiedImageError:
        # The tracker returns a grayscale movie. Its later frames are not prompts.
        with closing(frames(p, path, alpha=True)) as stream:
            image = Image.fromarray(next(stream))
    with image:
        ImageOps.exif_transpose(image, in_place=True)
        if image.size != size:
            fail(3)
        channel = image.convert('RGBA').getchannel('A') if image.has_transparency_data else None
        if channel is None or channel.getextrema()[0] == 255:
            channel = image.convert('L')
        selected = np.asarray(channel) >= 128
        if not selected.any() or selected.all():
            fail(20)
        return selected.astype(np.uint8) * 255


def backdrop(spec, size, path=None):
    if spec['background'] == 'transparent':
        return None
    background = Image.new('RGB', size, spec['color'])
    if spec['background'] == 'image':
        with Image.open(path, formats=FORMATS) as image:
            ImageOps.exif_transpose(image, in_place=True)
            layer = ImageOps.fit(image.convert('RGBA'), size, Image.Resampling.LANCZOS)
            background.paste(layer, mask=layer)
    return background


def inspect(p):
    spec, media = p['spec'], p['media']
    mode = spec.get('background')
    if (mode not in ('image', 'color', 'transparent') or len(media) != (3 if mode == 'image' else 2)
            or not re.fullmatch('#[0-9a-fA-F]{6}', str(spec.get('color')))):
        fail(4)
    size = probe(p, media[0])[:2]
    try:
        p['_mask'] = guidance(p, media[1], size)
        p['_background'] = backdrop(spec, size, *media[2:])
    except (OSError, Image.DecompressionBombError, SyntaxError, ValueError):
        fail(2)


def _processor(p):
    files, hashes = p['files'], p['hashes']
    # Only the reviewed package from this exact release goes on the isolated worker's path.
    with verified(files['source'], hashes['source']) as stream, ZipFile(stream) as archive:
        for name in archive.namelist():
            if re.fullmatch(rf'{SOURCE}/matanyone2/(?:[a-z_]+/)*[a-z0-9_]+\.py', name):
                archive.extract(name, p['dir'])
    with verified(files['config'], hashes['config']) as stream:
        config = json.load(stream)

    root = str(Path(p['dir']) / SOURCE)
    sys.path.insert(0, root)
    try:
        from matanyone2 import InferenceCore
        from matanyone2.model import matanyone2
    finally:
        sys.path.remove(root)

    import torch
    from omegaconf import OmegaConf
    from safetensors.torch import load_model

    # encode_image uses a module-level default, which can otherwise select MPS during a CPU job.
    matanyone2.device = torch.device(p['device'])
    cfg = OmegaConf.create(config['cfg'])
    # The checkpoint already includes both encoders. Do not fetch ImageNet weights.
    cfg.model.pretrained_resnet = False
    # There can be fewer memory keys than the default top-k on a small first frame.
    cfg.top_k = min(cfg.top_k, ((p['width'] + 15) // 16) * ((p['height'] + 15) // 16))
    model = matanyone2.MatAnyone2(cfg, single_object=config['single_object'])
    load_model(model, files['weights'], strict=True)
    return InferenceCore(model, device=p['device'])


def _predictions(p):
    core = _processor(p)
    import torch
    from matanyone2.utils.inference_utils import gen_dilate, gen_erosion

    device = p['device']
    mask = gen_erosion(gen_dilate(p.pop('_mask'), 10, 10), 10, 10)
    with (closing(frames(p, p['media'][0])) as stream, torch.inference_mode(),
          torch.autocast(device, enabled=device == 'cuda')):
        for index, rgb in enumerate(stream):
            frame = torch.from_numpy(rgb).permute(2, 0, 1).to(device, dtype=torch.float32).div_(255)
            if index == 0:
                core.step(frame, torch.from_numpy(mask).to(device), objects=[1], delete_buffer=False)
                # Reuse image features for the reference ten warmups and first prediction.
                # Never write the prompt or a warmup as an extra frame of the movie.
                for i in range(11):
                    result = core.step(frame, first_frame_pred=True, delete_buffer=i == 10)
                    progress((i + 1) / 110)
            else:
                result = core.step(frame)
            yield rgb, core.output_prob_to_mask(result).float().cpu().numpy()


def composite(rgb, alpha, background):
    if alpha.shape != rgb.shape[:2] or not np.isfinite(alpha).all():
        fail(9)
    # MatAnyone predicts only alpha; the demo's green preview is not a foreground.
    # Recover straight edge colours with the same two-scale Forte/Pitié estimate as BiRefNet.
    cover = alpha[:, :, None]
    clear = 1 - cover
    front = back = rgb
    for side in (181, 13):
        def blur(plane):
            return cv2.blur(plane, (side, side), borderType=cv2.BORDER_REPLICATE)

        share = blur(alpha)[:, :, None]
        near = blur(front * cover) / (share + 1e-5)
        back = blur(back * clear) / (1 - share + 1e-5)
        front = near + cover * (rgb - cover * near - clear * back)
        np.clip(front, 0, 255, out=front)
    foreground = np.rint(front, out=front).astype(np.uint8)
    matte = np.rint(alpha * 255).astype(np.uint8)
    if background is None:
        video = np.dstack((foreground, matte))
    else:
        video = np.asarray(Image.composite(Image.fromarray(foreground), background, Image.fromarray(matte)))
    return video, np.broadcast_to(matte[:, :, None], rgb.shape), foreground


def export(p, pairs, background):
    source = p['media'][0]
    _, _, fps, count = probe(p, source)

    def layers():
        for index, (rgb, alpha) in enumerate(pairs, start=1):
            yield composite(rgb, alpha, background)
            progress(0.1 + 0.88 * index / count)

    names = ['matte.webm', 'alpha.webm', 'foreground.webm']
    return {'outputs': encode_many(p, names, layers(), fps, audio=source)}


def run(p):
    with closing(_predictions(p)) as pairs:
        return export(p, pairs, p.pop('_background'))
