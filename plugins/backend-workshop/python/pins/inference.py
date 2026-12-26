"""Track first-frame points and render their visible overlays at source size and timing."""

from PIL import Image, ImageOps

from clips import encode, frames, probe
from overlay import clockwise, composite, texture
from worker import fail, progress


def sticker(p, check=False):
    if p['spec']['mode'] == 'points':
        return None
    try:
        with Image.open(p['media'][1], formats=('PNG', 'JPEG', 'WEBP')) as image:
            if getattr(image, 'n_frames', 1) != 1:
                fail(2)
            if max(image.size) > 8192 or image.width * image.height > 4096**2:
                fail(3)
            if check:
                image.verify()
                return None
            ImageOps.exif_transpose(image, in_place=True)
            return texture(image, p['spec']['opacity'])
    except Image.DecompressionBombError:
        fail(3)
    except (OSError, SyntaxError, ValueError):
        fail(2)


def inspect(p):
    spec = p['spec']
    points = [(pt['x'], pt['y']) for pt in spec['points']]
    mode = spec['mode']
    if len(p['media']) != (1 if mode == 'points' else 2) or len(set(points)) != len(points):
        fail(4)
    if (mode == 'stamp' and len(points) != 1) or (mode == 'surface' and (len(points) != 4 or not clockwise(points))):
        fail(4)
    width, height, _, _ = probe(p, p['media'][0])
    if min(width, height) < 64:
        fail(3)
    sticker(p, check=True)


def run(p):
    from tracking import track

    path = p['media'][0]
    _, _, fps, count = probe(p, path)
    # Decode twice rather than retaining a window of full-resolution originals in RAM.
    pins = track(p, frames(p, path), count)
    image = sticker(p)

    def painted():
        for index, (frame, row) in enumerate(zip(frames(p, path), pins, strict=True), 1):
            yield composite(frame, row, p['spec'], image)
            progress(0.85 + 0.15 * index / count)

    output = encode(p, 'pins.webm', painted(), fps, audio=path)
    return {'outputs': [output], 'studioData': {'pinFrames': pins}}
