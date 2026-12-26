"""Single-image TripoSR reconstruction with no Hub access or runtime compilation."""

import numpy as np
from PIL import Image, ImageOps

from worker import fail, progress, verified


# Pin again at the descriptor used by each native loader, independent of the request.
MODEL = '429e2c6b22a0923967459de24d67f05962b235f79cde6b032aa7ed2ffcd970ee'
FOREGROUND = '309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8'
MEAN = (0.485, 0.456, 0.406)
STD = (0.229, 0.224, 0.225)


def inspect(p):
    spec = p['spec']
    if (len(p['media']) != 1 or spec.keys() != {'kind', 'resolution', 'texture', 'fill', 'background'}
            or type(spec['resolution']) is not int or spec['resolution'] not in (96, 128, 192, 256)
            or type(spec['texture']) is not int or spec['texture'] not in (0, 512, 1024, 2048)
            or type(spec['fill']) not in (int, float) or not 0.5 <= spec['fill'] <= 1
            or spec['background'] not in ('remove', 'alpha', 'keep')):
        fail(4)
    if (p['width'], p['height']) != (768, 768):
        fail(3)
    if p['check']:
        _image(p)


def _image(p):
    mode = p['spec']['background']
    try:
        with Image.open(p['media'][0], formats=('JPEG', 'PNG', 'WEBP')) as source:
            if (getattr(source, 'is_animated', False) or min(source.size) < 32 or max(source.size) > 8192
                    or source.width * source.height > 4096**2):
                fail(20)
            ImageOps.exif_transpose(source, in_place=True)
            if source.has_transparency_data:
                rgba = source.convert('RGBA')
                low, high = rgba.getchannel('A').getextrema()
                if high == 0:
                    fail(22)
                if low != high or mode == 'keep':
                    return rgba
            if mode == 'alpha':
                fail(21)
            return source.convert('RGB')
    except (OSError, SyntaxError, ValueError, Image.DecompressionBombError):
        fail(2)


def _foreground(path, image):
    # U²-Netp's first output is the fused foreground map. Use rembg's per-image normalization.
    with verified(path, FOREGROUND) as stream:
        import onnxruntime as ort
        session = ort.InferenceSession(stream.read(), providers=['CPUExecutionProvider'])
    pixels = np.asarray(image.resize((320, 320), Image.Resampling.LANCZOS), dtype=np.float32)
    pixels /= max(1, pixels.max())
    pixels -= MEAN
    pixels /= STD
    inputs = {session.get_inputs()[0].name: pixels.transpose(2, 0, 1)[None]}
    mask = session.run([session.get_outputs()[0].name], inputs)[0][0, 0]
    low, high = mask.min(), mask.max()
    if not high - low > 1e-6:
        fail(22)
    mask = ((mask - low) * (255 / (high - low))).round().astype(np.uint8)
    return Image.fromarray(mask).resize(image.size, Image.Resampling.LANCZOS)


def prepare(p):
    image = _image(p)
    spec = p['spec']
    box = (0, 0, image.width, image.height)
    if spec['background'] != 'keep':
        if image.mode == 'RGBA':
            box = image.getchannel('A').getbbox()
        else:
            mask = _foreground(p['files']['foreground'], image)
            image.putalpha(mask)
            # Ignore faint resampling halos when fitting the subject, not when compositing it.
            box = mask.point(lambda value: 255 if value >= 8 else 0).getbbox()
        if not box:
            fail(22)
    width, height = box[2] - box[0], box[3] - box[1]
    scale = 512 * spec['fill'] / max(width, height)
    size = (max(1, round(width * scale)), max(1, round(height * scale)))
    fitted = image.resize(size, Image.Resampling.BILINEAR, box=box)
    canvas = Image.new('RGB', (512, 512), (127, 127, 127))
    canvas.paste(fitted, ((512 - fitted.width) // 2, (512 - fitted.height) // 2),
                 mask=fitted if fitted.mode == 'RGBA' else None)
    return canvas


def surface(density, color):
    from skimage.measure import marching_cubes

    if not np.isfinite(density).all() or not density.min() < 25 < density.max():
        fail(23)
    # scikit-image describes winding with a left-hand rule. glTF needs CCW from outside.
    vertices, faces, _, _ = marching_cubes(density, 25, gradient_direction='ascent', allow_degenerate=False)
    if not len(faces):
        fail(23)
    # TripoSR's reference camera is on +X, with +Y right and +Z up. This cyclic permutation
    # preserves handedness, and its inverse lets the baker sample the original neural field.
    vertices = np.stack((vertices[:, 1], vertices[:, 2], vertices[:, 0]), axis=1)
    vertices *= 2 / (density.shape[0] - 1)
    vertices -= 1
    low, high = vertices.min(axis=0), vertices.max(axis=0)
    origin = (low + high) * 0.5
    origin[1] = low[1]
    radius = (high - low).max() * 0.5
    if not radius > 0:
        fail(23)
    vertices -= origin
    vertices /= radius

    def sample(points):
        positions = points * radius + origin
        return color(positions[:, [2, 0, 1]])

    return vertices, np.ascontiguousarray(faces, dtype=np.int32), sample


def run(p):
    if not {'model', 'foreground'} <= p['files'].keys():
        fail(5)
    image = prepare(p)
    progress(0.04)
    with verified(p['files']['model'], MODEL) as stream:
        import torch
        state = torch.load(stream, map_location='cpu', weights_only=True)
    from model3d.triposr import TripoSR
    from model3d.finish import finish

    with torch.inference_mode():
        with torch.device('meta'):
            model = TripoSR()
        model.load_state_dict(state, strict=True, assign=True)
        del state
        device = p['device']
        model.eval().to(device)
        progress(0.15)
        pixels = np.asarray(image, dtype=np.float32) / 255
        pixels -= MEAN
        pixels /= STD
        field = model(torch.from_numpy(pixels).permute(2, 0, 1)[None].to(device))
        del model
        progress(0.30)
        vertices, faces, sample = surface(field.density(p['spec']['resolution']), field.color)
        progress(0.70)
        return finish(p, vertices, faces, sample)
