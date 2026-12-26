"""Stream ProPainter windows, compositing only the user's full-resolution selection."""

from itertools import islice, repeat, zip_longest
from math import isclose

import numpy as np
import psutil
from PIL import Image, UnidentifiedImageError
from scipy.ndimage import binary_dilation

from clips import encode, frames, probe
from worker import fail, progress


def _mask(image, grow):
    gray = image.convert('L')
    if 'A' in image.getbands() or 'transparency' in image.info:
        alpha = image.convert('RGBA').getchannel('A')
        gray = Image.composite(gray, Image.new('L', image.size), alpha)
    active = np.asarray(gray) >= 128
    # scipy treats zero iterations as "until convergence", not zero growth.
    return binary_dilation(active, iterations=grow) if grow else active


def _selection(p, path, video, grow):
    try:
        with Image.open(path, formats=('PNG', 'JPEG', 'WEBP')) as image:
            if image.size != video[:2] or getattr(image, 'is_animated', False):
                fail(22)
            active = _mask(image, grow)
            if not active.any() or active.all():
                fail(21)
            return active
    except UnidentifiedImageError:
        w, h, fps, count = probe(p, path)
        if (w, h) != video[:2] or count != video[3] or not isclose(fps, video[2], rel_tol=1e-4, abs_tol=.001):
            fail(22)
        return None
    except (OSError, SyntaxError, ValueError, Image.DecompressionBombError):
        fail(2)


def _capacity(p, size, count):
    w, h = size
    area = w * h
    # RAFT forms and normalizes a float32 all-pairs correlation matrix, one pair at a time.
    # The recurrent decoder upsamples 32 channels for all inter-frame flows at once.
    element = 2 if p['device'] == 'cuda' else 4
    peak = max(8 * (area // 64) ** 2, 32 * (count - 1) * area * element)
    work = peak + 12 * area * count * element + 512 * 2**20
    # Keep both the originals and the padded working batch, never the whole movie.
    ram = 4 * count * (p['width'] * p['height'] + area) + 512 * 2**20
    if ram + (work if p['device'] == 'cpu' else 0) > psutil.virtual_memory().available:
        fail(6)
    return work


def inspect(p):
    spec = p['spec']
    grow, window, scale = (spec.get(k) for k in ('grow', 'window', 'scale'))
    if not (len(p['media']) == 2 and type(grow) is int and 0 <= grow <= 64
            and type(window) is int and 10 <= window <= 80
            and type(scale) in (int, float) and .1 <= scale <= 1):
        fail(4)
    source, mask = p['media']
    video = probe(p, source)
    width, height, fps, count = video
    if count < 2:
        fail(20)
    still = _selection(p, mask, video, grow)
    inner = tuple(max(1, int(side * scale + .5)) for side in (width, height))
    # RAFT's coarsest correlation map needs at least two samples on each axis.
    padded = tuple(max(128, (side + 7) // 8 * 8) for side in inner)
    work = _capacity(p, padded, min(count, window))
    p['clip'] = fps, count, still, inner, padded, work


def _working(image, size, padded):
    w, h = size
    if image.shape[:2] != (h, w):
        picture = Image.fromarray(image)
        if image.ndim == 2:
            # Downsampling with nearest can lose a thin stroke entirely. Keep any covered cell.
            image = np.asarray(picture.convert('L').resize(size, Image.Resampling.BOX)) > 0
        else:
            image = np.asarray(picture.resize(size, Image.Resampling.BICUBIC))
    if padded == size:
        return image
    borders = [(0, padded[1] - h), (0, padded[0] - w)]
    if image.ndim == 3:
        borders.append((0, 0))
    return np.pad(image, borders, mode='edge')


def _paint(batch, span, inner, padded, paint, advance):
    w, h = padded
    colors = np.empty((len(batch), h, w, 3), dtype=np.uint8)
    masks = np.empty((len(batch), h, w), dtype=bool)
    for i, (frame, active) in enumerate(batch):
        colors[i] = _working(frame, inner, padded)
        if i and active is batch[0][1]:
            masks[i] = masks[0]
        else:
            masks[i] = _working(active, inner, padded)
    repairs = paint(colors, masks, span, advance)
    for (source, active), repaired in zip(batch[span], repairs, strict=True):
        if not active.any():
            yield source
            continue
        restored = repaired[:inner[1], :inner[0]]
        if source.shape != restored.shape:
            restored = np.asarray(Image.fromarray(restored).resize(source.shape[1::-1], Image.Resampling.BICUBIC))
        # Overlap is context for the next window. Never feed it our own edits.
        yield np.where(active[..., None], restored, source)


def render(p, paint):
    """Provide lookbehind and lookahead, emitting each original frame exactly once."""
    _, count, still, inner, padded, _ = p['clip']
    spec = p['spec']
    source, mask = p['media']
    masks = (repeat(still, count) if still is not None else
             (_mask(Image.fromarray(rgb), spec['grow']) for rgb in frames(p, mask, alpha=True)))
    pairs = zip_longest(frames(p, source), masks)
    window = spec['window']
    halo = min(5, window // 4)
    batch = []
    read = emitted = 0
    changed = background = False
    while read < count:
        take = min(count - read, window - len(batch))
        for rgb, active in islice(pairs, take):
            if rgb is None or active is None:
                fail(22)
            batch.append((rgb, active))
            read += 1
        if read != count and len(batch) != window:
            fail(3)
        start = halo if emitted else 0
        stop = len(batch) if read == count else window - halo
        span = slice(start, stop)
        if not background:
            background = any(not active.all() for _, active in batch[span])
        if read == count and not background:
            fail(21)
        if any(active.any() for _, active in batch[span]):
            changed = True

            def advance(part):
                progress((emitted + (stop - start) * part) / count)

            yield from _paint(batch, span, inner, padded, paint, advance)
        else:
            for frame, _ in batch[span]:
                yield frame
        emitted += stop - start
        progress(emitted / count)
        del batch[:stop - halo]
    if next(pairs, None) is not None:
        fail(22)
    if not changed:
        fail(21)


def run(p):
    from painter import Painter
    fps, _, _, _, _, work = p['clip']
    painter = Painter(p, work)
    return {'outputs': [encode(p, 'clean.webm', render(p, painter), fps, audio=p['media'][0])]}
