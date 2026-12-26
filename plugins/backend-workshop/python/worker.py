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
import stat
import struct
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
    mesh: NotRequired[str]


_MESH_TOOLS = ('model3d', 'scene3d')
_STILLS = {'.png', '.webp', '.jpeg', '.jpg'}
_CLIPS = {'.webm', '.mp4'}
KINDS = ('ink', 'pins', 'vector', 'grade', 'tryon', 'matte', 'clean', 'manga', 'tween', 'keyer', *_MESH_TOOLS)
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


def _local(path):
    return isinstance(path, str) and not re.match(r'[/\\]{2}', path) and Path(path).is_absolute()


def _mesh(path: Path, code: int):
    """Only a regular binary glTF 2 file with a JSON chunk and an embedded BIN chunk."""
    try:
        info = path.lstat()
        if (not stat.S_ISREG(info.st_mode) or (code == 9 and info.st_nlink != 1)
                or not 36 <= info.st_size <= 96 * 1024**2 or info.st_size % 4):
            fail(code)
        with path.open('rb') as stream:
            magic, version, size, length, kind = struct.unpack('<4sIII4s', stream.read(20))
            if (magic != b'glTF' or version != 2 or size != info.st_size or kind != b'JSON'
                    or not 4 <= length <= size - 32 or length % 4):
                fail(code)
            stream.seek(20 + length)
            if struct.unpack('<I4s', stream.read(8)) != (size - 28 - length, b'BIN\0'):
                fail(code)
    except (OSError, struct.error):
        fail(code)


def _mesh_inputs(p):
    spec = p['spec']
    video = motion = False
    previews = 0
    if p['kind'] == 'model3d':
        if len(p['media']) != 1 or (p['width'], p['height']) != (768, 768):
            fail(4)
    else:
        objects, meshes = spec['objects'], p.get('meshes')
        if not (p['device'] == 'cpu' and isinstance(objects, list) and 1 <= len(objects) <= 6
                and isinstance(meshes, list) and len(meshes) == len(objects)
                and len(objects) <= len(p['media']) <= 2 * len(objects) + 1
                and spec['output'] in ('image', 'video')):
            fail(4)
        previews = len(objects)
        for item, path in zip(objects, meshes):
            if not isinstance(item, dict):
                fail(4)
            if not _local(path) or Path(path).suffix.lower() != '.glb':
                fail(2)
            _mesh(Path(path), 2)
            if 'motion' in item.get('rig', {}):
                motion = True
        video = spec['output'] == 'video'
        if ((p['width'], p['height']) != (spec['width'], spec['height'])
                or (video and (p.get('fps'), p.get('duration')) != (spec['fps'], spec['seconds']))):
            fail(3)
    for i, path in enumerate(p['media']):
        ext = Path(path).suffix.lower()
        if i < previews:
            if ext not in _STILLS and ext not in _CLIPS:
                fail(2)
        elif ext not in (_CLIPS if motion and i == len(p['media']) - 1 else _STILLS):
            fail(2)
    # A motion donor requires a decoder even when rendering just one still, not an output clock.
    if bool(p['ffmpeg']) != (video or motion):
        fail(7)
    if not video and ('fps' in p or 'duration' in p):
        fail(3)
    return video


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
        if not all(_local(path) and Path(path).is_file() for path in p['media']):
            fail(2)
        if p['kind'] != 'scene3d' and 'meshes' in p:
            fail(4)
        if not isinstance(p['files'], dict) or (p['check'] and p['files']) or not all(
                Path(path).is_absolute() and Path(path).is_file() for path in p['files'].values()):
            fail(5)
        out = Path(p['dir'])
        if out.parent != job.parent or out.is_symlink() or not out.is_dir():
            fail(4)
        video = _mesh_inputs(p) if p['kind'] in _MESH_TOOLS else bool(p['ffmpeg'])
        if p['ffmpeg'] and (not _local(p['ffmpeg']) or not Path(p['ffmpeg']).is_file()):
            fail(7)
        if video and not _clock(p):
            fail(3)
    except (KeyError, OSError, TypeError, ValueError):
        fail(4)
    return p


def _result(p, report: Report) -> bytes:
    mesh = p['kind'] in _MESH_TOOLS
    fields = {'outputs', 'mesh'} if mesh else {'outputs', 'studioData'}
    if not (isinstance(report, dict) and report.keys() <= fields
            and isinstance(report.get('outputs'), list) and 1 <= len(report['outputs']) <= 13
            and isinstance(report.get('studioData', {}), dict)):
        fail(9)
    if mesh:
        if report.get('mesh') != 'scene.glb' or len(report['outputs']) != 1:
            fail(9)
        _mesh(output_path(p['dir'], report['mesh'], 'glb'), 9)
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
        if mesh and (video != ('fps' in p) or (item['width'], item['height']) != (p['width'], p['height'])
                     or (video and (item['fps'], item['duration']) != (p['fps'], p['duration']))):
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
    if p['kind'] == 'scene3d':
        # Do not let user startup scripts, plug-ins or a custom colour configuration alter an offline job.
        from tempfile import mkdtemp
        for key in tuple(os.environ):
            if key.startswith('BLENDER_') or key == 'OCIO':
                del os.environ[key]
        resources = Path(mkdtemp(prefix='blender-', dir=job.parent))
        scripts = resources / 'scripts'
        scripts.mkdir()
        os.environ.update(BLENDER_USER_RESOURCES=str(resources), BLENDER_USER_SCRIPTS=str(scripts),
                          MPLBACKEND='Agg', MPLCONFIGDIR=str(job.parent))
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
