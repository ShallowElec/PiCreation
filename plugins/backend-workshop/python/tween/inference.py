"""One local TPS-Inbetween job. Preflight decodes headers without importing the networks."""

from pathlib import Path
from pickle import UnpicklingError

from PIL import Image, ImageOps

from worker import fail, picture, progress, verified


def _page(path, size, *, header=False):
    try:
        with Image.open(path, formats=('JPEG', 'PNG', 'WEBP')) as image:
            if getattr(image, 'n_frames', 1) != 1:
                fail(2)
            oriented = image.size[::-1] if image.getexif().get(274) in (5, 6, 7, 8) else image.size
            if oriented != size or min(size) < 64 or max(size) > 4096:
                fail(3)
            if header:
                return
            ImageOps.exif_transpose(image, in_place=True)
            if not image.has_transparency_data:
                return image.convert('RGB')
            layer = image.convert('RGBA')
            paper = Image.new('RGB', size, 'white')
            paper.paste(layer, mask=layer.getchannel('A'))
            return paper
    except Image.DecompressionBombError:
        fail(3)
    except (OSError, ValueError, SyntaxError):
        fail(2)


def inspect(p):
    count, fps = p['spec'].get('count'), p['spec'].get('fps')
    if (len(p['media']) != 2 or type(count) is not int or not 1 <= count <= 12
            or type(fps) is not int or not 1 <= fps <= 30):
        fail(4)
    if p.get('fps') != fps or p.get('duration') != (count + 2) / fps:
        fail(3)
    for path in p['media']:
        _page(path, (p['width'], p['height']), header=True)


def _load(p, key, architecture):
    import torch

    try:
        with verified(p['files'][key], p['hashes'][key]) as stream:
            state = torch.load(stream, map_location='cpu', weights_only=True)
        if key == 'gluestick' and 'model' in state:
            state = {name.split('matcher.', 1)[1].removeprefix('module.'): value
                     for name, value in state['model'].items() if 'matcher.' in name}
        with torch.device('meta'):
            net = architecture()
        # Drop only the unconsumed training / auxiliary heads. Every inference
        # parameter must come from the verified checkpoint, including BN buffers.
        net.load_state_dict({k: state[k] for k in net.state_dict()}, assign=True)
    except (KeyError, UnpicklingError):
        fail(5)
    return net.eval().to(p['device'])


def drawings(p):
    import numpy as np
    import torch
    from torch.nn import functional as F

    width, height = p['width'], p['height']
    pages = [_page(path, (width, height)) for path in p['media']]
    gray = [np.array(page.convert('L')) for page in pages]
    # The coarsest IFNet level subsamples by 16. Add white outside the page,
    # rather than resizing thin strokes or changing the exported dimensions.
    tensors = []
    for image in gray:
        x = torch.from_numpy(image).to(device=p['device'], dtype=torch.float32).div_(255)[None, None]
        if width % 16 or height % 16:
            x = F.pad(x, (0, -width % 16, 0, -height % 16), value=1)
        tensors.append(x)
    return pages, gray, tensors


def _matches(p, gray, tensors):
    from matching import GlueStick, SuperPoint, wireframe

    extractor = _load(p, 'superpoint', SuperPoint)
    views = []
    for index, (image, pixels) in enumerate(zip(tensors, gray)):
        view = wireframe(extractor, image, pixels)
        if not len(view.points):
            fail(20)
        views.append(view)
        progress(0.1 * (index + 1))
    matcher = _load(p, 'gluestick', GlueStick)
    h, w = tensors[0].shape[-2:]
    pairs = matcher(*views, tensors[0].new_tensor((w, h)))
    if not len(pairs[0]):
        fail(20)
    return pairs


def synthesize(p, pages, tensors, pairs):
    import numpy as np
    import torch
    from clips import encoder
    from tps import TPSInbetween

    net = _load(p, 'weights', TPSInbetween)
    progress(0.3)
    width, height, count = p['width'], p['height'], p['spec']['count']
    extras = []
    with encoder(p, ['preview.webm'], p['fps']) as sink:
        sink.write([np.asarray(pages[0])])
        frames = net(1 - tensors[0], 1 - tensors[1], pairs, count)
        for i, ink in enumerate(frames, 1):
            page = ink[0, 0, :height, :width]
            if not torch.isfinite(page).all():
                fail(9)
            pixels = ((1 - page) * 255).round_().to(torch.uint8).cpu().numpy()
            name = f'frame-{i:02d}.png'
            with (Path(p['dir']) / name).open('xb') as file:
                Image.fromarray(pixels).save(file, 'PNG')
            extras.append(picture(name, width, height))
            sink.write([np.broadcast_to(pixels[:, :, None], (height, width, 3))])
            progress(0.3 + 0.65 * i / count)
        sink.write([np.asarray(pages[1])])
    progress(1)
    return {'outputs': [*sink.outputs, *extras]}


def run(p):
    import cv2
    import torch

    cv2.setNumThreads(2)
    torch.set_num_threads(min(4, torch.get_num_threads()))
    with torch.inference_mode():
        pages, gray, tensors = drawings(p)
        pairs = _matches(p, gray, tensors)
        return synthesize(p, pages, tensors, pairs)
