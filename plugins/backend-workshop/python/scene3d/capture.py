"""Capture a single performer on the donor clip's clock; see NOTICE-scene3d."""

from contextlib import closing
import json
from math import ceil
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

import numpy as np

if __name__ == '__main__':
    if not sys.flags.isolated:
        raise SystemExit(8)
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from clips import frames, probe
from worker import _offline, fail, progress, verified


# MediaPipe indices, in the rig's arm, arm, leg, leg order. The spine is derived below.
_LIMBS = [11, 13, 15, 12, 14, 16, 23, 25, 27, 31, 24, 26, 28, 32]


def _source(p, rig):
    index = rig['motion']
    if type(index) is not int or index < len(p['spec']['objects']) or index != len(p['media']) - 1:
        fail(4)
    if not p['ffmpeg']:
        fail(7)
    # Even when the donor also serves as an object's preview, its clock is not the output clock.
    clip = {'ffmpeg': p['ffmpeg']}
    path = p['media'][index]
    return clip, path, probe(clip, path)


def inspect(p):
    for obj in p['spec']['objects']:
        rig = obj.get('rig')
        if rig and 'motion' in rig:
            _source(p, rig)


def _measure(result, width, height):
    if len(result.pose_landmarks) > 1:
        fail(42)
    if not result.pose_landmarks:
        return None
    image = np.array([(v.x, v.y, v.visibility, v.presence) for v in result.pose_landmarks[0]], dtype=float)
    world = np.array([(v.x, v.y, v.z) for v in result.pose_world_landmarks[0]], dtype=float)
    if not np.isfinite(image).all() or not np.isfinite(world).all():
        return None
    score = np.minimum(image[:, 2], image[:, 3])
    # A profile can hide one side. Require a visible head, torso and at least one ankle.
    hips, shoulders, head = score[23:25].mean(), score[11:13].mean(), score[7:9].max()
    if min(hips, shoulders, head, score[27:29].max()) < 0.4:
        return None

    # MediaPipe's metric landmarks have no absolute translation. Recover screen-plane
    # travel from the hip midpoint; monocular depth is relative to the hips only.
    world *= (1, -1, -1)
    world -= world[23:25].mean(axis=0)
    image[:, :2] *= (width, -height)
    root = image[23:25, :2].mean(axis=0)
    pixels = np.linalg.norm(image[11:13, :2] - root)
    metres = np.linalg.norm(world[11:13, :2])
    if pixels < 1 or metres < 1e-4:
        return None

    shoulder = world[11:13].mean(axis=0)
    ears = world[7:9].mean(axis=0)
    pose = np.empty((18, 3))
    pose[0] = 0
    pose[1:4] = (0.8 * shoulder, shoulder + (ears - shoulder) / 3, ears)
    pose[4:] = world[_LIMBS]
    confidence = np.empty(18)
    confidence[:4] = (hips, min(hips, shoulders), min(shoulders, head), head)
    confidence[4:] = score[_LIMBS]
    return pose, confidence, root, metres / pixels


def _sample(observations, rate, fps, count):
    indices, poses, confidence, roots, scale = zip(*observations)
    times = np.asarray(indices) / rate
    points = np.stack(poses)
    # A fixed robust scale avoids translating a stationary performer as the torso bends.
    points[:, 0, :2] = (np.stack(roots) - roots[0]) * np.median(scale)
    if len(points) > 2:
        # Symmetric, confidence-weighted smoothing without phase lag. Reduce coupling
        # across missing detections or low-rate video and leave both endpoints intact.
        weight = np.maximum(confidence, 0.01)[:, :, None]
        kernel = np.exp(-0.5 * (np.diff(times) / 0.045) ** 2)[:, None, None]
        left, centre, right = kernel[:-1] * weight[:-2], 2 * weight[1:-1], kernel[1:] * weight[2:]
        points[1:-1] = (left * points[:-2] + centre * points[1:-1] + right * points[2:]) / (left + centre + right)
    points[:, 1:] += points[:, :1]
    # Only a real end of stream can leave the last requested time unbracketed.
    target = np.arange(count) / fps
    output = np.empty((count, 18, 3))
    for joint in range(18):
        for axis in range(3):
            output[:, joint, axis] = np.interp(target, times, points[:, joint, axis])
    return output


def track(p, rig) -> np.ndarray:
    # MediaPipe and Blender together can hang on native library shutdown even after a complete
    # render. Finish detection in its own interpreter; only the sampled coordinates cross over.
    with TemporaryDirectory(dir=p['dir']) as private:
        output = Path(private) / 'poses.npy'
        child = subprocess.run(
            [sys.executable, '-IB', __file__, str(output)],
            input=json.dumps([p, rig], allow_nan=False).encode(),
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
        )
        if child.returncode:
            fail(child.returncode if child.returncode != 1 else 8)
        progress(0.30)
        return np.load(output, allow_pickle=False)


def _track(p, rig) -> np.ndarray:
    """Return (scene frames, 18 joints, XYZ) in glTF axes, before retargeting."""
    clip, path, (width, height, rate, length) = _source(p, rig)
    fps = p['spec']['fps']
    count = fps * p['spec']['seconds']
    last = min(length - 1, ceil((count - 1) * rate / fps))
    with verified(p['files']['pose'], p['hashes']['pose']) as stream:
        model = stream.read()

    try:
        import cv2
        import mediapipe as mp
    except (ImportError, OSError):
        fail(43)

    # Ask for a second detection to reject ambiguous clips instead of switching subjects.
    options = mp.tasks.vision.PoseLandmarkerOptions(
        base_options=mp.tasks.BaseOptions(model_asset_buffer=model, delegate=mp.tasks.BaseOptions.Delegate.CPU),
        running_mode=mp.tasks.vision.RunningMode.VIDEO, num_poses=2,
    )
    shrink = 960 / max(width, height)
    size = (max(1, round(width * shrink)), max(1, round(height * shrink)))
    observations = []
    with mp.tasks.vision.PoseLandmarker.create_from_options(options) as detector, closing(frames(clip, path)) as video:
        for i, frame in enumerate(video):
            if shrink < 1:
                frame = cv2.resize(frame, size, interpolation=cv2.INTER_AREA)
            image = mp.Image(image_format=mp.ImageFormat.SRGB, data=frame)
            result = detector.detect_for_video(image, round(1000 * i / rate))
            pose = _measure(result, width, height)
            progress(0.12 + 0.18 * min(i + 1, last + 1) / (last + 1))
            if pose is None:
                if not observations:
                    fail(40)
                if (i - observations[-1][0]) / rate > 0.25:
                    fail(41)
                continue
            observations.append((i, *pose))
            if i >= last and i + 1 < length:
                break
    return _sample(observations, rate, fps, count)


if __name__ == '__main__':
    sys.addaudithook(_offline)
    job, binding = json.load(sys.stdin.buffer)
    np.save(sys.argv[1], _track(job, binding), allow_pickle=False)
