"""Fit one full-strength NLUT on the first frame, then stream it over the whole take."""

import base64
import re
from contextlib import closing
from itertools import chain
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

from worker import fail, picture, progress


SIDE = 17


def _image(path, expected=None, *, check=False):
    try:
        with Image.open(path, formats=('JPEG', 'PNG', 'WEBP')) as im:
            if getattr(im, 'is_animated', False):
                fail(2)
            if (expected and im.size != expected) or max(im.size) > 8192 or im.width * im.height > 4096**2:
                fail(3)
            if check:
                im.verify()
            else:
                return im.convert('RGBA' if im.has_transparency_data else 'RGB')
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
        fail(2)


def inspect(p):
    spec, media = p['spec'], p['media']
    if type(spec.get('strength')) not in (int, float) or not 0 <= spec['strength'] <= 1:
        fail(4)
    if len(media) != (1 if 'lut' in spec else 2):
        fail(4)
    if 'lut' in spec:
        if not isinstance(spec['lut'], str) or not re.fullmatch(r'[A-Za-z0-9+/]{39304}', spec['lut']):
            fail(4)
    elif p['check']:
        _image(media[1], check=True)
    if p.get('fps'):
        from clips import probe
        probe(p, media[0])
    elif p['check']:
        _image(media[0], (p['width'], p['height']), check=True)


def _grade(p, first):
    spec = p['spec']
    # C-order [blue, green, red, channel] matches both .cube and Pillow's trilinear sampler.
    identity = np.indices((SIDE,) * 3, dtype=np.float32)[::-1].transpose(1, 2, 3, 0) / (SIDE - 1)
    if 'lut' in spec:
        lut = spec['lut']
        table = np.frombuffer(base64.b64decode(lut, validate=True), '<u2').reshape(identity.shape)
    else:
        from nlut import fit
        residual = fit(p, first, _image(p['media'][1]))
        # The checkpoint uses 33 samples per axis. Every other node includes both endpoints.
        values = identity + residual[:, ::2, ::2, ::2].transpose(1, 2, 3, 0)
        table = np.rint(values.clip(0, 1) * 65535).astype('<u2')
        lut = base64.b64encode(table.tobytes()).decode('ascii')
    # Mix once, before interpolation, and render from the same quantized table that we save.
    strength = spec['strength']
    blended = table.astype(np.float32) * (strength / 65535) + identity * (1 - strength)
    return lut, ImageFilter.Color3DLUT(SIDE, blended.ravel())


def run(p):
    source = p['media'][0]
    if p.get('fps'):
        from clips import encode, frames, probe
        _, _, fps, count = probe(p, source)
        with closing(frames(p, source, alpha=True)) as stream:
            first = Image.fromarray(next(stream))
            lut, transform = _grade(p, first)
            start = 0 if 'lut' in p['spec'] else 0.75

            def graded():
                images = chain((first,), map(Image.fromarray, stream))
                for i, image in enumerate(images, 1):
                    yield np.asarray(image.filter(transform))
                    if i % max(1, count // 100) == 0:
                        progress(start + (1 - start) * i / count)

            output = encode(p, 'grade.webm', graded(), fps, audio=source)
    else:
        first = _image(source, (p['width'], p['height']))
        lut, transform = _grade(p, first)
        first.filter(transform).save(Path(p['dir']) / 'grade.png')
        output = picture('grade.png', *first.size)
    return {'outputs': [output], 'studioData': {'lut': lut}}
