"""Decode the selected clip and replacement audio locally. Preflight needs only the standard library."""

import hashlib
import json
import os
import signal
import subprocess
import sys
from contextlib import contextmanager
from fractions import Fraction
from pathlib import Path

VIDEO = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm']
AUDIO = ['-protocol_whitelist', 'file', '-format_whitelist', 'wav,mp3']
OPTIONS = ['-v', 'error', '-nostdin', '-xerror', '-filter_threads', '1']
RATE = 48000
STRIDE = 4  # stereo s16le
READ = '无法解码画面，请重新导入 MP4 或 WebM 视频'
DUB = '无法读取配音，请重新导入 WAV 或 MP3 音频'
WRITE = '视频编码失败，请检查磁盘空间及 FFmpeg 的 VP9 和 Opus 编码支持'
OVERLAP = '偏移后需要至少一帧配音与视频重叠'
MODELS = 'MuseTalk 模型校验失败，请重新导入官方 1.5 的 unet.pth，并在模型库检查两个辅助模型'
ROOT = Path(__file__).resolve().parent.parent


class Problem(Exception):
    """Only these fixed, path-free messages cross the process boundary."""


def capture(args, problem, timeout=30):
    try:
        return subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                              check=True, timeout=timeout, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0)).stdout
    except (subprocess.SubprocessError, OSError) as error:
        raise Problem(problem) from error


def probe(p):
    ffmpeg = Path(p['ffmpeg'])
    ffprobe = str(ffmpeg.with_name('ffprobe' + ffmpeg.suffix))
    fields = 'stream=width,height,avg_frame_rate,r_frame_rate,start_time,duration:stream_side_data=rotation:stream_tags=rotate,DURATION:format=duration'
    out = capture([ffprobe, '-v', 'error', *VIDEO, '-select_streams', 'V:0', '-show_entries', fields, '-of', 'json', p['video']], READ)
    try:
        data = json.loads(out)
        stream = data['streams'][0]
        w, h = stream['width'], stream['height']
        rotation = next((s['rotation'] for s in stream.get('side_data_list', []) if 'rotation' in s), stream.get('tags', {}).get('rotate', 0))
        if int(rotation) % 180 == 90:
            w, h = h, w
        rate = stream.get('avg_frame_rate')
        fps = Fraction(rate if rate and rate != '0/0' else stream['r_frame_rate'])
        # Matroska may expose only the video track's end timestamp; the old soundtrack can run longer.
        end = stream.get('tags', {}).get('DURATION')
        if not stream.get('duration') and end:
            hh, mm, ss = end.split(':')
            seconds = int(hh) * 3600 + int(mm) * 60 + Fraction(ss) - Fraction(stream.get('start_time', '0'))
        else:
            seconds = Fraction(stream.get('duration') or data['format']['duration'])
    except (KeyError, IndexError, TypeError, ValueError, ZeroDivisionError) as error:
        raise Problem(READ) from error
    if not (1 <= fps <= 60 and 0 < seconds <= 60 and w >= 64 and h >= 64):
        raise Problem('请选择宽高至少 64 像素、60 秒内、每秒 1 到 60 帧的视频')
    scale = min(1, 4096 / max(w, h))
    width, height = (int(x * scale + 0.5) for x in (w, h))
    if (width, height) != (p['width'], p['height']):
        raise Problem('画面尺寸与选框时不一致，请重新导入视频并框选人脸')
    frames = int(seconds * fps + Fraction(1, 2))
    if not 1 <= frames <= 60 * fps:
        raise Problem('请裁到至少一帧且不超过 60 秒后重试')
    return fps, frames


def align(p, fps, frames):
    """Trim once in samples. Both Whisper and the final mux read this same replacement track."""
    total = round(frames * RATE / fps)
    shift = round(p['offset'] * RATE)
    start, skip = max(0, shift), max(0, -shift)
    one = round(RATE / fps)
    if total - start < one:
        raise Problem(OVERLAP)
    trim = f'aresample={RATE},atrim=start_sample={skip}:end_sample={skip + total - start},asetpts=N/SR/TB'
    pcm = capture([p['ffmpeg'], *OPTIONS, *AUDIO, '-i', p['audio'], '-map', '0:a:0', '-af', trim,
                   '-ac', '2', '-ar', str(RATE), '-f', 's16le', 'pipe:1'], DUB)
    count = len(pcm) // STRIDE
    if count < one:
        raise Problem(OVERLAP)
    if 'dir' in p:
        with (Path(p['dir']) / 'aligned.pcm').open('wb') as f:
            f.seek(start * STRIDE)
            f.write(pcm)
            f.truncate(total * STRIDE)
    return start, start + count


def audio_input(p):
    return ['-f', 's16le', '-ar', str(RATE), '-ac', '2', '-i', str(Path(p['dir']) / 'aligned.pcm')]


@contextmanager
def pipe(args, writing=False):
    problem = WRITE if writing else READ
    try:
        child = subprocess.Popen(args, stdin=subprocess.PIPE if writing else subprocess.DEVNULL,
                                 stdout=subprocess.DEVNULL if writing else subprocess.PIPE,
                                 stderr=subprocess.DEVNULL, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    except OSError as error:
        raise Problem(problem) from error
    with child:
        try:
            stream = child.stdin if writing else child.stdout
            yield stream
            stream.close()
            if child.wait():
                raise Problem(problem)
        except BrokenPipeError as error:
            raise Problem(problem) from error
        finally:
            if child.poll() is None:
                child.kill()


def render(p, fps, expected, interval, edit):
    import numpy as np
    from PIL import Image

    width, height = p['width'], p['height']
    box = tuple(int(v * side + 0.5) for v, side in zip(p['face'], (width, height, width, height)))
    left, top, right, bottom = box
    start, end = interval
    directory = Path(p['dir'])
    ffmpeg = p['ffmpeg']
    filters = f'setpts=PTS-STARTPTS,fps={fps},scale={width}:{height}'
    decode = [ffmpeg, *OPTIONS, *VIDEO, '-threads', '2', '-i', p['video'], '-map', '0:V:0', '-vf', filters,
              '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1']
    encode = [ffmpeg, *OPTIONS, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-video_size', f'{width}x{height}',
              '-framerate', str(fps), '-i', 'pipe:0', *audio_input(p), '-map', '0:v:0', '-map', '1:a:0',
              '-map_metadata', '-1', '-map_chapters', '-1', '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuv420p',
              '-threads', '2', '-row-mt', '1', '-cpu-used', '4', '-lag-in-frames', '0', '-crf', '15', '-b:v', '0',
              '-c:a', 'libopus', '-b:a', '160k', str(directory / 'dub.webm')]
    frame = np.empty((height, width, 3), dtype=np.uint8)
    face = frame[top:bottom, left:right]
    frames = 0
    changed = False
    with pipe(decode) as reader, pipe(encode, writing=True) as writer:
        while size := reader.readinto(frame):
            if size != frame.nbytes or frames >= expected:
                raise Problem(READ)
            # Evaluate partial boundary frames at their centres. The source mouth is untouched in padded silence.
            sample = round((2 * frames + 1) * RATE / (2 * fps))
            if start <= sample < end:
                face[:] = edit(Image.fromarray(face), frames)
                changed = True
            if not frames:
                Image.fromarray(frame).save(directory / 'poster.png', compress_level=1)
            writer.write(frame)
            frames += 1
            print('frame', frames, expected)
        if frames != expected:
            raise Problem('解码帧数与视频时长不符，请先将原片转换为固定帧率')
        if not changed:
            raise Problem(OVERLAP)
    return frames


@contextmanager
def verified(path, sha, length):
    """Hash the open descriptor, never a path that could be replaced between verification and loading."""
    try:
        with open(path, 'rb') as f:
            before = os.fstat(f.fileno())
            if before.st_size != length or hashlib.file_digest(f, 'sha256').hexdigest() != sha:
                raise Problem(MODELS)
            f.seek(0)
            yield f
            if os.fstat(f.fileno()).st_mtime_ns != before.st_mtime_ns:
                raise Problem(MODELS)
    except OSError as error:
        raise Problem(MODELS) from error


def load(p, fps):
    print('weights')
    files = p['models']
    main = json.loads((ROOT / 'manifest.json').read_text('utf-8'))['contributes']['backends'][0]['variants'][0]
    aux = json.loads((ROOT / 'auxiliary.json').read_text('utf-8'))
    with verified(files['unet'], main['sha256'], 3400074924) as checkpoint:
        sys.path.insert(0, str(ROOT / 'python'))
        import torch
        from safetensors.torch import load as tensors
        from musetalk import MuseTalk, networks

        if p['device'] != 'cpu' and not torch.cuda.is_available():
            raise Problem('NVIDIA 显卡不可用，请检查驱动并在设置中修复 MuseTalk 运行环境')
        # The only accepted archive is the signed plugin's pinned official release. Never allow custom classes.
        state = torch.load(checkpoint, map_location='cpu', weights_only=True)

    def auxiliary(key):
        spec = aux[key]
        with verified(files[key], spec['sha256'], spec['size']) as f:
            return tensors(f.read())

    with torch.inference_mode():
        torch.manual_seed(0)
        unet, vae, encoder = networks(state, auxiliary('vae'), auxiliary('whisper'), p['device'])
        del state
        print('speech')
        sound = capture([p['ffmpeg'], *OPTIONS, *audio_input(p), '-ar', '16000', '-ac', '1', '-f', 'f32le', 'pipe:1'], DUB)
        return MuseTalk(unet, vae, encoder, sound, fps)


def main(p):
    fps, frames = probe(p)
    if 'dir' not in p:
        align(p, fps, frames)
    else:
        try:
            interval = align(p, fps, frames)
            edit = load(p, fps)
            frames = render(p, fps, frames, interval, edit)
        finally:
            (Path(p['dir']) / 'aligned.pcm').unlink(missing_ok=True)
    print('done', frames, float(fps))


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        main(json.loads(sys.argv[1]))
    except Problem as error:
        print('error', error)
        sys.exit(1)
    except Exception as error:
        # Never forward a library traceback: it can include input paths and arguments.
        print('failed', type(error).__name__)
        sys.exit(1)
