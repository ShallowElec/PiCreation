"""BootsTAPIR v2 at the official PyTorch demo's 256 × 256 inference resolution."""

from itertools import batched, chain
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile

import cv2
import numpy as np
import torch

from worker import fail, progress, verified


SIDE = 256
BATCH = 20
CONTEXT = 6


def load(p):
    # Only the audited PyTorch modules, never a model directory or the rest of the research repository.
    root = 'tapnet-ceedd60bb9f6c9f7c74796e4445aff6c6ddf7c9b/tapnet/'
    with TemporaryDirectory(dir=p['dir']) as source:
        package = Path(source) / 'tapnet'
        (package / 'torch').mkdir(parents=True)
        with verified(p['files']['tapnet'], p['hashes']['tapnet']) as stream, ZipFile(stream) as archive:
            for file in ('__init__.py', 'torch/__init__.py', 'torch/nets.py', 'torch/utils.py', 'torch/tapir_model.py'):
                (package / file).write_bytes(archive.read(root + file))
        sys.path.insert(0, source)
        try:
            from tapnet.torch.tapir_model import TAPIR
        finally:
            sys.path.pop(0)

    with torch.device('meta'):
        model = TAPIR(pyramid_level=1, feature_extractor_chunk_size=4)
    with verified(p['files']['weights'], p['hashes']['weights']) as checkpoint:
        model.load_state_dict(torch.load(checkpoint, map_location='cpu', weights_only=True), assign=True)
    return model.eval().to(p['device'])


def pin_frames(tracks, occlusion, distance):
    # The two heads independently reject occlusion and unreliable localization.
    visible = ((1 - occlusion.sigmoid()) * (1 - distance.sigmoid()) > 0.5).T.cpu().tolist()
    coords = (tracks.transpose(0, 1) / SIDE).cpu()
    if not coords.isfinite().all():
        fail(9)
    # Test bounds before clamping so a lost target never turns into a sticker stuck to the edge.
    return [
        [[round(min(1, max(0, x)), 6), round(min(1, max(0, y)), 6), ok and 0 <= x <= 1 and 0 <= y <= 1]
         for (x, y), ok in zip(row, flags)]
        for row, flags in zip(coords.tolist(), visible)
    ]


def feature_batches(model, images, device):
    def resize(frame):
        mode = cv2.INTER_AREA if min(frame.shape[:2]) >= SIDE else cv2.INTER_LINEAR
        return cv2.resize(frame, (SIDE, SIDE), interpolation=mode)

    for batch in batched(map(resize, images), BATCH):
        video = torch.from_numpy(np.stack(batch)).to(device, torch.float32).div_(127.5).sub_(1)[None]
        yield video, model.get_feature_grids(video, False, refinement_resolutions=[(SIDE, SIDE)])


def window(before, current, after):
    if before is None and after is None:
        return current

    def extend(level):
        parts = [getattr(current, level)[0]]
        if before is not None:
            parts.insert(0, getattr(before, level)[0][:, -CONTEXT:])
        if after is not None:
            parts.append(getattr(after, level)[0][:, :CONTEXT])
        # Initialization and refinement share the very same 256-pixel grid.
        return (torch.cat(parts, dim=1),) * 2

    return type(current)(extend('lowres'), extend('hires'), current.resolutions)


@torch.inference_mode()
def track(p, images, count):
    torch.set_num_threads(min(4, torch.get_num_threads()))
    cv2.setNumThreads(2)
    model = load(p)
    points = p['spec']['points']
    query = torch.tensor([[0, pt['y'] * SIDE, pt['x'] * SIDE] for pt in points],
                         dtype=torch.float32, device=p['device'])[None]
    batches = feature_batches(model, images, p['device'])
    video, current = next(batches)
    # Never re-seed a window from the last estimate, which could be entirely occluded.
    reference = model.get_query_features(video, False, query, current)
    del video
    before = None
    result = []
    for _, after in chain(batches, [(None, None)]):
        grids = window(before, current, after)
        prediction = model.estimate_trajectories((SIDE, SIDE), False, grids, reference,
                                                query if before is None else None, query_chunk_size=len(points))
        start = 0 if before is None else CONTEXT
        end = start + current.lowres[0].shape[1]
        # One refinement level: the final iteration is the model's only refined prediction.
        result.extend(pin_frames(*(prediction[key][-1][0, :, start:end]
                                   for key in ('tracks', 'occlusion', 'expected_dist'))))
        del grids
        progress(0.85 * len(result) / count)
        before, current = current, after
    if len(result) != count:
        fail(3)
    for pin, pt in zip(result[0], points):
        pin[:2] = [pt['x'], pt['y']]
    return result
