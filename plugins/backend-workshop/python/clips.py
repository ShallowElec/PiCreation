"""Stream local MP4/WebM clips on their original presentation clock, using only the managed FFmpeg."""

import hashlib
import math
import os
import re
import subprocess
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass
from fractions import Fraction
from functools import lru_cache
from pathlib import Path

from worker import fail, movie, output_path


# Never follow playlists or network references. FFmpeg autorotates before both showinfo and raw output.
_LOCAL = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm',
          '-threads', '2', '-max_pixels', str(4096**2)]
_CONFIG = re.compile(rb'config in time_base: (\d+)/(\d+), frame_rate: (\d+)/(\d+)')
_FRAME = re.compile(rb' n:\s*(\d+) pts:\s*(-?\d+) .*?duration:\s*(-?\d+) .*? s:(\d+)x(\d+) ')


@contextmanager
def _pipe(ffmpeg, args, channel='stdout', error=7):
    # Only one pipe per process: the other two streams must never fill up and stall cancellation.
    options = ['-hide_banner', '-nostdin', '-nostats', '-xerror', '-filter_threads', '1']
    io = {key: subprocess.PIPE if key == channel else subprocess.DEVNULL for key in ('stdin', 'stdout', 'stderr')}
    try:
        child = subprocess.Popen([ffmpeg, *options, *args], **io, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    except OSError:
        fail(7)
    with child:
        try:
            stream = getattr(child, channel)
            yield stream
            stream.close()
            if child.wait():
                fail(error)
        except BrokenPipeError:
            fail(7)
        finally:
            if child.poll() is None:
                child.kill()


@dataclass(frozen=True)
class _Clip:
    width: int
    height: int
    rate: Fraction
    count: int
    start: Fraction
    alpha: bool


@lru_cache(maxsize=8)
def _scan(ffmpeg, path, stamp):
    # Use decoded PTS rather than rounded container duration (often the end of the audio track).
    # Cache only this small description across inspect(), frames() and encode() in a single job.
    args = ['-v', 'info', *_LOCAL, '-i', path, '-map', '0:V:0', '-vf', 'showinfo=checksum=0',
            '-frames:v', '3601', '-fps_mode', 'passthrough', '-f', 'null', '-']
    count = 0
    rate = None
    alpha = False
    with _pipe(ffmpeg, args, 'stderr', 2) as stream:
        for line in iter(lambda: stream.readline(8192), b''):
            if not line.startswith(b'[Parsed_showinfo_'):
                if rate is None and re.fullmatch(rb'\s*alpha_mode\s*:\s*1\s*', line, re.I):
                    alpha = True
                continue
            if config := _CONFIG.search(line):
                a, b, c, d = map(int, config.groups())
                if count or not min(a, b, c, d) or not 1 <= c / d <= 60:
                    fail(3)
                tick, rate = Fraction(a, b), Fraction(c, d)
                step = float(1 / (tick * rate))
                # WebM rounds to millisecond ticks; allow at most one tick, never a dropped frame.
                tolerance = min(1.000001, step / 4)
            elif frame := _FRAME.search(line):
                index, pts, duration, w, h = map(int, frame.groups())
                if not count:
                    width, height, start = w, h, pts
                if (not rate or index != count or count == 3600 or not 1 <= min(w, h) <= max(w, h) <= 4096
                        or (w, h) != (width, height) or (count and pts <= previous)
                        or abs(pts - start - count * step) > tolerance
                        or (duration and abs(duration - step) > tolerance)):
                    fail(3)
                previous = pts
                count += 1
                if count > 60 * rate:
                    fail(3)
    if not count:
        fail(2)
    return _Clip(width, height, rate, count, start * tick, alpha)


def _clip(p, path):
    try:
        stat = os.stat(path)
    except OSError:
        fail(2)
    info = _scan(p['ffmpeg'], os.fspath(path), (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns))
    if p.get('media') and os.fspath(path) == p['media'][0] and 'fps' in p:
        if ((info.width, info.height) != (p['width'], p['height'])
                or abs(info.rate - p['fps']) >= 0.01
                or abs(info.count / info.rate - p['duration']) > 0.5 / p['fps'] + 0.001):
            fail(3)
    return info


def probe(p: dict, path: str) -> tuple[int, int, float, int]:
    info = _clip(p, path)
    return info.width, info.height, float(info.rate), info.count


def frames(p: dict, path: str, *, alpha=False):
    """Yield writable RGB frames, or RGBA for a WebM alpha stream when requested."""
    import numpy as np

    info = _clip(p, path)
    rgba = alpha and info.alpha
    decoder = ['-c:V:0', 'libvpx-vp9'] if rgba else []
    args = [*_LOCAL, *decoder, '-i', path, '-map', '0:V:0', '-fps_mode', 'passthrough',
            '-threads', '1', '-pix_fmt', 'rgba' if rgba else 'rgb24', '-f', 'rawvideo', 'pipe:1']
    with _pipe(p['ffmpeg'], args) as stream:
        for _ in range(info.count):
            image = np.empty((info.height, info.width, 4 if rgba else 3), dtype=np.uint8)
            if stream.readinto(image) != image.nbytes:
                fail(7)
            yield image
        if stream.read(1):
            fail(3)


def _writer(ffmpeg, path, width, height, alpha, rate, audio, source):
    raw = ['-protocol_whitelist', 'pipe', '-f', 'rawvideo', '-pix_fmt', 'rgba' if alpha else 'rgb24',
           '-video_size', f'{width}x{height}', '-framerate', str(rate), '-i', 'pipe:0']
    sound = []
    if audio is not None:
        raw.extend([*_LOCAL, '-i', audio])
        # Raw video starts at the first displayed frame. Retain audio offsets and clip/pad to that exact span.
        samples = round(source.count * 48000 / rate)
        filters = f'asetpts=PTS-({source.start})/TB,aresample=48000:async=1:first_pts=0,apad,atrim=end_sample={samples}'
        sound = ['-map', '1:a:0?', '-af', filters, '-c:a', 'libopus', '-b:a', '160k']
    # Direct RGBA -> YUVA conversion in swscale can increment mask values 128..254.
    # Extract the plane before converting the colour channels, then attach it unchanged.
    preserve = 'split[color][mask];[color]format=yuv420p[body];[mask]alphaextract[plane];[body][plane]alphamerge'
    quality = ['-vf', preserve, '-lossless', '1'] if alpha else ['-crf', '18', '-b:v', '0']
    args = [*raw, '-map', '0:v', *sound, '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1',
            '-c:v', 'libvpx-vp9', '-threads', '2', '-cpu-used', '4', '-row-mt', '1', '-auto-alt-ref', '0',
            '-lag-in-frames', '0', *quality, '-pix_fmt', 'yuva420p' if alpha else 'yuv420p', '-n', path]
    return _pipe(ffmpeg, args, 'stdin')


def _verify_alpha(ffmpeg, path, expected):
    # A successful mux and an alpha_mode tag do not establish that libvpx kept the actual mask.
    args = [*_LOCAL, '-c:v', 'libvpx-vp9', '-i', path, '-frames:v', '1', '-vf', 'alphaextract',
            '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1']
    with _pipe(ffmpeg, args) as stream:
        if hashlib.file_digest(stream, 'sha256').digest() != expected:
            fail(7)


class _Sink:
    def __init__(self, p, names, fps, audio, stack):
        if not names or len(set(names)) != len(names) or not 1 <= fps <= 60:
            fail(9)
        self.paths = [output_path(p['dir'], name, 'webm') for name in names]
        self.ffmpeg, self.audio, self.stack = p['ffmpeg'], audio, stack
        self.source = _clip(p, audio) if audio is not None else None
        self.rate = self.source.rate if self.source else Fraction(fps).limit_denominator(1_000_000)
        if not math.isclose(self.rate, fps, rel_tol=0.0001, abs_tol=0.001):
            fail(3)
        self.streams = []
        self.shapes = []
        self.masks = {}
        self.count = 0

    def write(self, images):
        import numpy as np

        if len(images) != len(self.paths) or self.count + 1 > (self.source.count if self.source else 60 * self.rate):
            fail(9)
        for i, image in enumerate(images):
            if not isinstance(image, np.ndarray) or image.dtype != np.uint8 or image.ndim != 3:
                fail(9)
            if not self.count:
                h, w, channels = image.shape
                if channels not in (3, 4) or not 1 <= min(h, w) <= max(h, w) <= 4096:
                    fail(9)
                if i and (h, w) != self.shapes[0][:2]:
                    fail(9)
                if channels == 4:
                    self.masks[i] = hashlib.sha256(np.ascontiguousarray(image[:, :, 3])).digest()
                pipe = _writer(self.ffmpeg, self.paths[i], w, h, channels == 4, self.rate,
                               self.audio if i == 0 else None, self.source)
                self.streams.append(self.stack.enter_context(pipe))
                self.shapes.append(image.shape)
            if image.shape != self.shapes[i]:
                fail(9)
            self.streams[i].write(np.ascontiguousarray(image))
        self.count += 1


@contextmanager
def encoder(p: dict, names: list[str], fps: float, audio: str | None = None):
    """A push sink for synchronously emitted tracks. Publish results only after every encoder flushes."""
    with ExitStack() as stack:
        sink = _Sink(p, names, fps, audio, stack)
        yield sink
        if not sink.count or (sink.source and sink.count != sink.source.count):
            fail(9)
    for index, digest in sink.masks.items():
        _verify_alpha(sink.ffmpeg, sink.paths[index], digest)
    h, w, _ = sink.shapes[0]
    sink.outputs = [movie(path.name, w, h, float(sink.rate), float(sink.count / sink.rate)) for path in sink.paths]


def encode_many(p: dict, names: list[str], images, fps: float, audio: str | None = None):
    with encoder(p, names, fps, audio) as sink:
        for group in images:
            sink.write(group)
    return sink.outputs


def encode(p: dict, name: str, images, fps: float, audio: str | None = None):
    return encode_many(p, [name], ((frame,) for frame in images), fps, audio)[0]
