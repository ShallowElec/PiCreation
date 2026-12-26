"""Stream local MP4/WebM frames through a studio task, keeping the source clock and optional audio on the effect."""

import json
import os
import subprocess
from contextlib import ExitStack, contextmanager
from fractions import Fraction

from PIL import Image

from tasks import StudioProblem

# Do not let an input masquerade as a playlist or open a URL. Both programs come from the kernel's FFmpeg component.
LOCAL = ["-protocol_whitelist", "file", "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm"]
OPTIONS = ["-nostdin", "-v", "error", "-xerror", "-filter_threads", "1"]
READ_ERROR = "无法解码视频，请重新导入 MP4 或 WebM 视频"
WRITE_ERROR = "视频编码失败，请检查磁盘空间和 FFmpeg 的 VP9、Opus 编码支持"
ALPHA_ERROR = "当前 FFmpeg 无法保留 WebM 透明通道，请安装支持 libvpx-vp9 的 FFmpeg 或改用蒙版"


@contextmanager
def pipe(run, command, problem, *, writing=False):
    """Keep even the blocking reads and final encoder flush cancellable; reap children on every exit path."""
    run.go_on()
    try:
        child = subprocess.Popen(
            command,
            stdin=subprocess.PIPE if writing else subprocess.DEVNULL,
            stdout=subprocess.DEVNULL if writing else subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except OSError as error:
        raise StudioProblem("无法启动 FFmpeg 或 ffprobe，请在设置中检查 FFmpeg 组件") from error
    run.children.add(child)
    with child:
        try:
            run.go_on()
            stream = child.stdin if writing else child.stdout
            yield stream
            stream.close()
            code = child.wait()
            run.go_on()
            if code:
                raise StudioProblem(problem)
        except BrokenPipeError as error:
            run.go_on()
            raise StudioProblem(problem) from error
        finally:
            run.children.discard(child)
            if child.poll() is None:
                child.kill()


def probe(run, ffmpeg, path, limit):
    """Use the actual stream, not the rounded recipe fps or unrotated phone dimensions."""
    ffprobe = os.path.join(os.path.dirname(ffmpeg), "ffprobe" + os.path.splitext(ffmpeg)[1])
    fields = "stream=width,height,avg_frame_rate,r_frame_rate,duration:stream_side_data=rotation:stream_tags=rotate:format=duration"
    command = [ffprobe, "-v", "error", *LOCAL, "-select_streams", "V:0", "-show_entries", fields, "-of", "json", path]
    with pipe(run, command, READ_ERROR) as stream:
        data = stream.read()
    try:
        meta = json.loads(data)
        video = meta["streams"][0]
        width, height = video["width"], video["height"]
        rotation = next((s["rotation"] for s in video.get("side_data_list", []) if "rotation" in s), video.get("tags", {}).get("rotate", 0))
        if int(rotation) % 180 == 90:
            width, height = height, width
        rate = video.get("avg_frame_rate")
        fps = Fraction(rate if rate and rate != "0/0" else video["r_frame_rate"])
        duration = float(video.get("duration") or meta["format"]["duration"])
    except (IndexError, KeyError, ValueError, ZeroDivisionError) as error:
        raise StudioProblem(READ_ERROR) from error
    if not (0 < fps <= 60 and 0 < duration <= 60 and width > 0 and height > 0):
        raise StudioProblem("请选择可读取帧率、60 秒内且不超过每秒 60 帧的视频")
    scale = min(1, limit / max(width, height))
    size = tuple(max(1, round(x * scale)) for x in (width, height))
    return size, fps, max(1, round(duration * fps))


def encoder(run, ffmpeg, size, fps, path, pixels, audio=None):
    raw = ["-f", "rawvideo", "-pix_fmt", pixels, "-video_size", f"{size[0]}x{size[1]}", "-framerate", str(fps), "-i", "pipe:0"]
    source = [*LOCAL, "-i", audio] if audio else []
    sound = ["-map", "1:a:0?", "-c:a", "libopus", "-b:a", "160k", "-af", "apad", "-shortest"] if audio else []
    codec = ["-c:v", "libvpx-vp9", "-threads", "2", "-cpu-used", "4", "-row-mt", "1", "-auto-alt-ref", "0", "-lag-in-frames", "0"]
    alpha = pixels == "rgba"
    quality = ["-crf", "18", "-b:v", "0"] if pixels == "rgb24" else ["-lossless", "1"]
    command = [ffmpeg, *OPTIONS, *raw, *source, "-map", "0:v", *sound, "-map_metadata", "-1", "-map_chapters", "-1",
               *codec, *quality, "-pix_fmt", "yuva420p" if alpha else "yuv420p", "-y", path]
    return pipe(run, command, ALPHA_ERROR if alpha else WRITE_ERROR, writing=True)


def verify_alpha(run, ffmpeg, output, expected):
    # An alpha_mode tag alone is not proof. Decode the first VP9 alpha plane and compare it to the lossless mask.
    command = [ffmpeg, *OPTIONS, *LOCAL, "-c:v", "libvpx-vp9", "-i", output, "-frames:v", "1", "-vf", "alphaextract",
               "-pix_fmt", "gray", "-f", "rawvideo", "pipe:1"]
    with pipe(run, command, ALPHA_ERROR) as stream:
        actual = stream.read()
    if actual != expected:
        raise StudioProblem(ALPHA_ERROR)


def render(run, p, transform, output_size=None):
    ffmpeg, path = p["ffmpeg"], p["media"][-1]
    tracking = p["spec"]["kind"] == "track"
    size, fps, expected = probe(run, ffmpeg, path, 4096 if tracking else 1280)
    output_size = output_size or size
    pixels = {"cutout": "rgba", "mask": "gray"}.get(p["spec"].get("effect"), "rgb24")
    # Sample variable-rate clips on the same clock as the editor's zero-based correction frames.
    filters = f"setpts=PTS-STARTPTS,fps={fps},scale={size[0]}:{size[1]}"
    decode = [ffmpeg, *OPTIONS, *LOCAL, "-threads", "2", "-i", path, "-map", "0:V:0", "-vf", filters,
              "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"]
    length = size[0] * size[1] * 3
    count = 0
    first_alpha = None
    phase = "追踪主体" if tracking else "驱动人像"
    with ExitStack() as stack:
        source = stack.enter_context(pipe(run, decode, READ_ERROR))
        target = stack.enter_context(encoder(run, ffmpeg, output_size, fps, p["output"], pixels, path))
        if tracking:
            masks = stack.enter_context(encoder(run, ffmpeg, size, fps, p["mask"], "gray"))
        while data := source.read(length):
            run.go_on()
            if len(data) != length or count >= 3600:
                raise StudioProblem(READ_ERROR)
            frame = Image.frombytes("RGB", size, data)
            if tracking:
                made, mask = transform(frame)
                plane = mask.tobytes()
                masks.write(plane)
                if not count and pixels == "rgba":
                    first_alpha = plane
            else:
                made = transform(frame)
            run.go_on()
            if not count:
                made.save(p["poster"], "PNG", compress_level=1)
            target.write(plane if pixels == "gray" else made.tobytes())
            count += 1
            run.progress(min(0.98, 0.98 * count / expected), f"{phase} · 第 {count} 帧")
        run.go_on()
        if not count:
            raise StudioProblem(READ_ERROR)
        run.progress(0.99, "写入视频")
    if first_alpha is not None:
        verify_alpha(run, ffmpeg, p["output"], first_alpha)
    return {"width": output_size[0], "height": output_size[1], "fps": float(fps), "duration": float(count / fps)}
