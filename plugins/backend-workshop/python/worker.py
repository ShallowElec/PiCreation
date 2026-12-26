"""One isolated, offline workshop job. Only numeric progress goes to the host's pipe."""

import sys

if __name__ == '__main__' and not sys.flags.isolated:
    raise SystemExit(8)

import hashlib
import json
import math
import os
import re
import signal
from contextlib import contextmanager
from pathlib import Path
from typing import Literal, Never, NotRequired, TypedDict


class Picture(TypedDict):
    kind: Literal['image']
    file: str
    width: int
    height: int


class Movie(TypedDict):
    kind: Literal['video']
    file: str
    width: int
    height: int
    fps: float
    duration: float


class Report(TypedDict):
    outputs: list[Picture | Movie]
    studioData: NotRequired[dict]


KINDS = ('ink', 'pins', 'vector', 'grade', 'tryon', 'matte', 'clean', 'manga', 'tween', 'keyer')
_events = sys.stdout


def fail(code: int) -> Never:
    raise SystemExit(code if type(code) is int and (2 <= code <= 9 or 20 <= code <= 99) else 8)


def progress(share: float):
    if not 0 <= share <= 1:
        fail(8)
    print(f'progress {share:.6f}', file=_events, flush=True)


def picture(filename: str, width: int, height: int) -> Picture:
    return {'kind': 'image', 'file': filename, 'width': width, 'height': height}


def movie(filename: str, width: int, height: int, fps: float, duration: float) -> Movie:
    return {'kind': 'video', 'file': filename, 'width': width, 'height': height, 'fps': fps, 'duration': duration}


@contextmanager
def verified(path: str | Path, sha256: str):
    """Read pinned assets from the same descriptor that was hashed, not a reopened path."""
    try:
        with open(path, 'rb') as stream:
            before = os.fstat(stream.fileno())
            if hashlib.file_digest(stream, 'sha256').hexdigest() != sha256:
                fail(5)
            stream.seek(0)
            yield stream
            after = os.fstat(stream.fileno())
            if before.st_size != after.st_size or before.st_mtime_ns != after.st_mtime_ns:
                fail(5)
    except OSError:
        fail(5)


def output_path(directory, name, extension):
    if not isinstance(name, str) or not re.fullmatch(r'[A-Za-z0-9_-]+\.' + extension, name):
        fail(9)
    path = Path(directory) / name
    if path.is_symlink():
        fail(9)
    return path


def _size(item, limit):
    return all(type(item.get(key)) is int and 1 <= item[key] <= limit for key in ('width', 'height'))


def _clock(item):
    return (type(item.get('fps')) in (float, int) and 1 <= item['fps'] <= 60
            and type(item.get('duration')) in (float, int) and 0 < item['duration'] <= 60)


def _request(job):
    try:
        p = json.loads(job.read_text('utf-8'))
        if not (isinstance(p, dict) and p['kind'] in KINDS and type(p['check']) is bool
                and isinstance(p['spec'], dict) and p['spec']['kind'] == p['kind']
                and p['device'] in ('cpu', 'cuda') and type(p['seed']) is int and 0 <= p['seed'] < 2**32
                and isinstance(p['media'], list) and 1 <= len(p['media']) <= 15):
            fail(4)
        if not _size(p, 4096 if p['ffmpeg'] else 8192) or p['width'] * p['height'] > 4096**2:
            fail(3)
        if not all(Path(path).is_absolute() and Path(path).is_file() for path in p['media']):
            fail(2)
        if not isinstance(p['files'], dict) or (p['check'] and p['files']) or not all(
                Path(path).is_absolute() and Path(path).is_file() for path in p['files'].values()):
            fail(5)
        out = Path(p['dir'])
        if out.parent != job.parent or out.is_symlink() or not out.is_dir():
            fail(4)
        if p['ffmpeg']:
            if not Path(p['ffmpeg']).is_absolute() or not Path(p['ffmpeg']).is_file():
                fail(7)
            if not _clock(p):
                fail(3)
    except (KeyError, OSError, TypeError, ValueError):
        fail(4)
    return p


def _result(p, report: Report) -> bytes:
    if not (isinstance(report, dict) and report.keys() <= {'outputs', 'studioData'}
            and isinstance(report.get('outputs'), list) and 1 <= len(report['outputs']) <= 13
            and isinstance(report.get('studioData', {}), dict)):
        fail(9)
    names = set()
    for item in report['outputs']:
        if not isinstance(item, dict) or item.get('kind') not in ('image', 'video'):
            fail(9)
        video = item['kind'] == 'video'
        fields = {'kind', 'file', 'width', 'height'}
        if video:
            fields.update(('fps', 'duration'))
        if item.keys() != fields or not _size(item, 4096 if video else 8192) or (video and not _clock(item)):
            fail(9)
        path = output_path(p['dir'], item['file'], 'webm' if video else 'png')
        if path.name.lower() in names or not path.is_file() or not path.stat().st_size:
            fail(9)
        names.add(path.name.lower())
        if video:
            from clips import probe
            try:
                w, h, fps, count = probe(p, str(path))
            except SystemExit as error:
                fail(7 if error.code == 7 else 9)
            if ((w, h) != (item['width'], item['height']) or not math.isclose(item['fps'], fps, rel_tol=1e-4)
                    or not math.isclose(item['duration'] * item['fps'], count, abs_tol=1e-5)):
                fail(9)
        else:
            from PIL import Image
            try:
                with Image.open(path, formats=('PNG',)) as image:
                    if image.size != (item['width'], item['height']) or image.is_animated:
                        fail(9)
                    image.verify()
            except (OSError, SyntaxError, ValueError, Image.DecompressionBombError):
                fail(9)
    try:
        data = json.dumps(report, allow_nan=False, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    except (TypeError, ValueError):
        fail(9)
    if len(data) > 4 * 1024 * 1024:
        fail(9)
    return data


def _offline(event, args):
    # Catch accidental Python downloads (including DNS) even outside the offline-aware loaders.
    if event in ('socket.connect', 'socket.getaddrinfo', 'socket.gethostbyname', 'socket.gethostbyaddr',
                 'socket.getnameinfo', 'socket.sendto', 'socket.sendmsg'):
        raise PermissionError('Offline worker')


def _terminate(signum, frame):
    # Unwind any FFmpeg pipes on POSIX. The host terminates the process tree on Windows.
    raise SystemExit(128 + signum)


def _main(job):
    p = _request(job)
    root = Path(__file__).resolve().parent
    tool = root / p['kind']
    if not (tool / 'inference.py').is_file():
        fail(8)
    # -I omits even the script directory. Never import from the job, media or model directories.
    sys.modules['worker'] = sys.modules[__name__]
    sys.path[:0] = [str(root), str(tool)]
    for key in ('HF_HUB_OFFLINE', 'TRANSFORMERS_OFFLINE', 'HF_DATASETS_OFFLINE', 'HF_HUB_DISABLE_TELEMETRY',
                'NO_ALBUMENTATIONS_UPDATE', 'DO_NOT_TRACK', 'TORCH_FORCE_WEIGHTS_ONLY_LOAD'):
        os.environ[key] = '1'
    os.environ.pop('FFREPORT', None)
    sys.addaudithook(_offline)
    import inference
    inference.inspect(p)
    if not p['check']:
        data = _result(p, inference.run(p))
        with job.with_name('report.json').open('xb') as stream:
            stream.write(data)


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, _terminate)
    # Native extensions can print paths too. Keep a private, non-inherited event descriptor.
    _events = os.fdopen(os.dup(1), 'w', encoding='ascii')
    with open(os.devnull, 'w') as sink:
        os.dup2(sink.fileno(), 1)
        os.dup2(sink.fileno(), 2)
    try:
        _main(Path(sys.argv[1]))
    except MemoryError:
        fail(6)
    except Exception as error:
        message = str(error).lower()
        if type(error).__name__ == 'OutOfMemoryError' or 'out of memory' in message or 'allocate memory' in message:
            fail(6)
        fail(8)
