"""Run the user's verified CorridorKey 2.0 release locally. See NOTICE-keyer."""

import errno
import json
import math
import re
import shutil
import sys
from functools import partial
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile

from clips import encoder, frames, probe
from worker import fail, progress, verified


def first_hint(path, size):
    from PIL import Image, ImageOps

    try:
        with Image.open(path, formats=('PNG', 'JPEG', 'WEBP')) as image:
            if getattr(image, 'is_animated', False) or max(image.size) > 4096:
                fail(2)
            ImageOps.exif_transpose(image, in_place=True)
            if image.size != size:
                fail(3)
            if image.has_transparency_data:
                alpha = image.convert('RGBA').getchannel('A')
                if alpha.getextrema()[0] < 255:
                    return alpha
            # An opaque RGBA drawing is a luminance matte, not an all-white alpha hint.
            return image.copy() if image.mode == 'I;16' else image.convert('L')
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
        fail(2)


def inspect(p):
    spec, media = p['spec'], p['media']
    hint = spec.get('hint')
    if (hint not in ('none', 'image', 'video') or type(spec.get('lowMemory')) is not bool
            or len(media) != (1 if hint == 'none' else 2)):
        fail(4)
    w, h, fps, count = probe(p, media[0])
    if hint == 'image':
        first_hint(media[1], (w, h))
    if hint == 'video':
        mw, mh, rate, length = probe(p, media[1])
        if (w, h, count) != (mw, mh, length) or not math.isclose(rate, fps, abs_tol=0.001, rel_tol=0.0001):
            fail(3)


def _link(source, target):
    try:
        target.hardlink_to(source)
    except OSError as error:
        if error.errno not in (errno.EXDEV, errno.EPERM, errno.EACCES, errno.ENOTSUP):
            raise
        # The model library and job directory can be on different volumes.
        shutil.copyfile(source, target)
    return target


def _runtime(files, root):
    # Copy only the two upstream packages and NVIDIA's pinned snapshot files. No imports from
    # the user's model directories, neighbouring Python files, or Hugging Face's module cache.
    release = json.loads(Path(__file__).with_name('release.json').read_text('utf-8'))
    for key, packages in [('source', ('corridorkey/', 'third_party/MoGe/moge/')), ('utils3d', ('utils3d/',))]:
        with verified(files[key], release['artifacts'][key]['sha256']) as stream, ZipFile(stream) as archive:
            for member in archive.infolist():
                name = member.filename.partition('/')[2]
                if not name.startswith(packages) or not name.endswith('.py'):
                    continue
                if not re.fullmatch(r'(?:\w+/)+[\w.]+\.py', name):
                    fail(5)
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(archive.read(member))
    radio = root / 'cradio'
    radio.mkdir()
    for name, asset in release['radio'].items():
        with verified(files[name], asset['sha256']) as stream:
            (radio / name).write_bytes(stream.read())
    _link(files['cradio'], radio / 'model.safetensors')
    weights = Path(files['weights'])
    if weights.suffix != '.safetensors':
        weights = _link(weights, root / 'weights.safetensors')
    sys.path.insert(0, str(root))
    from corridorkey import runtime, video_io

    paths = runtime.RuntimePaths(package_root=root, weights=weights, foundation_stats=Path(files['stats']),
                                 moge_checkpoint=Path(files['moge']), rvm_ckpt=Path(files['rvm']), cradio_dir=radio)
    return runtime, video_io, paths


class ClipCapture:
    """CorridorKey's sequential capture protocol, using the same managed decoder and PTS as preflight."""

    def __init__(self, p, plate, advance, slot):
        import cv2

        path = p['media'][0 if slot == plate else 1]
        w, h, fps, self.remaining = probe(p, path)
        self.properties = {cv2.CAP_PROP_FPS: fps, cv2.CAP_PROP_FRAME_COUNT: self.remaining,
                           cv2.CAP_PROP_FRAME_WIDTH: w, cv2.CAP_PROP_FRAME_HEIGHT: h}
        self.stream = frames(p, path)
        self.advance = advance if slot == plate else None

    def isOpened(self):
        return self.stream is not None

    def get(self, key):
        return self.properties[key]

    def read(self):
        frame = next(self.stream, None)
        if frame is None:
            return False, None
        self.remaining -= 1
        if not self.remaining:
            next(self.stream, None)  # Wait for FFmpeg to finish and check its status.
        if self.advance:
            self.advance()
        return True, frame[..., ::-1]

    def release(self):
        self.stream.close()
        self.stream = None


def track_writer(sink):
    """Pair the native single-frame BGR and straight BGRA passes before either is compressed."""
    import numpy as np

    pending = {}

    class Track:
        def __init__(self, path, fps, size, config, *, channels, color_trc):
            self.channels = channels

        def write_many(self, batch):
            if len(batch) != 1 or self.channels in pending:
                fail(9)
            frame = batch[0]
            rgb = np.empty(frame.shape, np.uint8)
            np.right_shift(frame[..., 2::-1], 8, out=rgb[..., :3], casting='unsafe')
            if self.channels == 4:
                np.right_shift(frame[..., 3], 8, out=rgb[..., 3], casting='unsafe')
            pending[self.channels] = rgb
            if len(pending) == 2:
                cutout, foreground = pending.pop(4), pending.pop(3)
                alpha = np.broadcast_to(cutout[..., 3:4], foreground.shape)
                sink.write((cutout, alpha, foreground))

        def release(self):
            pending.pop(self.channels, None)

    return Track


def _profile(p, runtime, video_io, model, cache, count):

    cfg = runtime.InferenceConfig(outputs={'cutout', 'fg'}, temp_dir=cache, num_frames=count,
                                  seed=p['seed'], carry_hint=p['spec']['hint'] != 'video')
    shape = tuple(video_io.ceil_to_multiple(p[k], cfg.shape_quantum) for k in ('height', 'width'))
    runtime.apply_auto_vram(cfg, shape, count)
    if p['spec']['lowMemory']:
        cfg.low_vram = True
        cfg.hann_chunk = min(8, cfg.hann_chunk)
        cfg.hann_stride = max(1, cfg.hann_chunk // 2)
    # Reserve room for the native feature maps before np.memmap can exhaust the volume.
    layer = model.stage1
    bytes_per_token = 2 * layer.rvm_dim
    if cfg.low_vram:
        cfg.low_vram_foundation_chunk = min(cfg.low_vram_foundation_chunk, cfg.hann_chunk)
        bytes_per_token += 4 * (layer.moge_dim + layer.cradio_dim) + 2 * layer.d_16 * 16
    required = count * (shape[0] // 64) * (shape[1] // 64) * bytes_per_token
    if shutil.disk_usage(cache).free < required:
        fail(20)
    return cfg


def run(p):
    import numpy as np
    import torch

    w, h, fps, count = probe(p, p['media'][0])
    if p['device'] != 'cuda' or not torch.cuda.is_available() or torch.cuda.get_device_capability()[0] < 8:
        fail(8)
    if w * h > 2560 * 1440 and torch.cuda.mem_get_info()[1] < 6_000_000_000:
        fail(21)
    with TemporaryDirectory(dir=p['dir']) as directory:
        cache = Path(directory)
        runtime, io, paths = _runtime(p['files'], cache)
        progress(0.05)
        model = runtime.load_model(paths, device='cuda')
        cfg = _profile(p, runtime, io, model, cache, count)
        progress(0.15)
        # RVM and stage 1 each read the source once. Staging adds the foundations and stage 2.
        total, done = count * (4 if cfg.low_vram else 2), 0

        def advance():
            nonlocal done
            done += 1
            progress(0.15 + 0.8 * done / total)

        # Native settings logs stay in the temporary directory and contain only private slot names.
        plate, mask = str(cache / 'plate'), str(cache / 'mask')
        io.cv2.VideoCapture = partial(ClipCapture, p, plate, advance)
        runtime.load_initial_hint_frame = lambda slot, meta: io.preprocess_hint_frame(
            np.asarray(first_hint(p['media'][1], (w, h))), meta)
        hint = p['spec']['hint']
        with encoder(p, ['cutout.webm', 'alpha.webm', 'foreground.webm'], fps, p['media'][0]) as sink:
            runtime.ThreadedVideoWriter = track_writer(sink)
            runtime.run_inference(model, plate, directory, cfg, runtime.WriterConfig(ffmpeg_bin=p['ffmpeg']),
                                  initial_hint_path=mask if hint == 'image' else None,
                                  hint_video_path=mask if hint == 'video' else None)
        return {'outputs': sink.outputs}
