"""One isolated local job. Header preflight needs only Pillow; rendering never opens a network source."""

import hashlib
import math
from pathlib import Path
import signal
import subprocess
import sys

from PIL import Image, ImageOps

# -I excludes user packages, cwd and the script directory. Add back just this plugin's own modules.
sys.path.insert(0, str(Path(__file__).resolve().parent))


def read_views(paths, output, inspect=False):
    sizes, images = [], []
    for path in paths:
        try:
            with Image.open(path, formats=('JPEG', 'PNG', 'WEBP')) as image:
                if getattr(image, 'n_frames', 1) != 1:
                    raise SystemExit(2)
                w, h = image.size
                if image.getexif().get(274) in (5, 6, 7, 8):
                    w, h = h, w
                if min(w, h) < 64 or max(w, h) > min(8192, 4 * min(w, h)):
                    raise SystemExit(3)
                if not sizes:
                    scale = min(1, 960 / max(w, h))
                    if tuple(math.floor(n * scale + 0.5) for n in (w, h)) != output:
                        raise SystemExit(3)
                elif abs(w / h / (sizes[0][0] / sizes[0][1]) - 1) > 0.02:
                    raise SystemExit(3)
                sizes.append((w, h))
                if not inspect:
                    import numpy as np
                    ImageOps.exif_transpose(image, in_place=True)
                    rgb = image.convert('RGB')
                    if rgb.size != output:
                        rgb = rgb.resize(output, Image.Resampling.LANCZOS)
                    images.append(np.asarray(rgb))
        except Image.DecompressionBombError:
            raise SystemExit(3)
        except (OSError, SyntaxError, ValueError):
            raise SystemExit(2)
    return sizes, images


def check_weights(path, expected):
    try:
        with open(path, 'rb') as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() == expected:
                return
    except OSError:
        pass
    raise SystemExit(4)


def encode(scene, spec, directory, ffmpeg, preview):
    import geometry
    path, amount, seconds = spec
    count = int(seconds) * 24
    command = [ffmpeg, '-nostdin', '-v', 'error', '-xerror', '-filter_threads', '1', '-protocol_whitelist', 'pipe',
               '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-video_size', f'{scene.w}x{scene.h}', '-framerate', '24',
               '-i', 'pipe:0', '-an', '-c:v', 'libvpx-vp9', '-cpu-used', '4', '-threads', '2', '-row-mt', '1',
               '-crf', '18', '-b:v', '0', '-pix_fmt', 'yuv420p', '-y', str(directory / 'shot.webm')]
    try:
        child = subprocess.Popen(command, stdin=subprocess.PIPE, stderr=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                 creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    except OSError:
        raise SystemExit(6)
    worst = 0
    with child:
        try:
            for i in range(count):
                frame, holes = scene.render(*geometry.path_pose(path, float(amount), i, count, scene.distance))
                worst = max(worst, holes)
                if i == 0:
                    Image.fromarray(frame).save(directory / 'poster.png')
                update = bool(preview) and (i % 12 == 0 or i == count - 1)
                if update:
                    Image.fromarray(frame).save(preview, 'PNG', compress_level=1)
                child.stdin.write(frame)
                print('frame', i + 1, int(update))
            child.stdin.close()
            if child.wait() != 0:
                raise SystemExit(6)
        except BrokenPipeError:
            raise SystemExit(6)
        finally:
            if child.poll() is None:
                child.kill()
    return math.ceil(worst * 100)


def render(output, args):
    weights, sha256, ffmpeg, directory, preview, path, amount, seconds, *paths = args
    directory = Path(directory)
    sizes, images = read_views(paths, output)
    check_weights(weights, sha256)
    import cv2
    import numpy as np
    import torch
    import geometry
    import network

    torch.set_num_threads(min(4, torch.get_num_threads()))
    cv2.setNumThreads(2)
    # Infer all views jointly at DA3's 504-pixel upper bound, on a common 14-pixel grid, without cropping.
    grid = tuple(round(36 * n / max(output)) * 14 for n in output)
    interpolation = cv2.INTER_AREA if max(output) > 504 else cv2.INTER_CUBIC
    batch = np.stack([cv2.resize(rgb, grid, interpolation=interpolation) for rgb in images])
    if len({hashlib.sha256(frame).digest() for frame in batch}) != len(paths):
        raise SystemExit(8)
    print('infer')
    depth, confidence, poses = network.load(weights)(batch)
    try:
        cameras, depths = geometry.calibrate(poses, depth)
        scene = geometry.Scene(images, depths, confidence, cameras)
        for index, (camera, plane, size) in enumerate(zip(cameras, depths, sizes, strict=True)):
            Image.fromarray(geometry.depth_pixels(plane, size)).save(directory / f'{index}.png')
            print('camera', *size, *camera.intrinsics(*size).ravel(), *camera.extrinsics.ravel())
        missing = encode(scene, (path, amount, seconds), directory, ffmpeg, preview)
        print('done', missing)
    except geometry.GeometryError:
        raise SystemExit(5)


def terminate(signum, frame):
    # Unwind the encoder's finally block on POSIX cancellation. Windows stops the process tree.
    raise SystemExit(128 + signum)


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, terminate)
    mode, width, height, *args = sys.argv[1:]
    output = int(width), int(height)
    if mode == 'inspect':
        read_views(args, output, inspect=True)
    else:
        try:
            render(output, args)
        except OSError:
            raise SystemExit(7)
