"""First-camera world space. OpenCV axes (+x right, +y down, +z forward); depth is z, not ray length."""

from dataclasses import dataclass
import math

import numpy as np


class GeometryError(ValueError):
    pass


@dataclass
class Camera:
    focal: np.ndarray  # fx / width, fy / height
    extrinsics: np.ndarray  # 3×4 world to camera

    def intrinsics(self, width, height):
        fx, fy = self.focal
        return np.array([[width * fx, 0, width / 2], [0, height * fy, height / 2], [0, 0, 1]], np.float32)


def calibrate(poses, depth):
    """Decode DA3's camera-to-world centres, XYZW quaternions and vertical/horizontal fields of view."""
    if not np.isfinite(poses).all() or not np.isfinite(depth).all() or np.any(depth <= 0):
        raise GeometryError
    origins, rotations, fields = np.split(poses, [3, 7], axis=1)
    lengths = np.linalg.norm(rotations, axis=1, keepdims=True)
    if np.any(lengths < 1e-6) or np.any(fields <= 0) or np.any(fields >= math.pi):
        raise GeometryError
    x, y, z, w = (rotations / lengths).T
    matrices = np.stack([
        1 - 2 * (y*y + z*z), 2 * (x*y - w*z), 2 * (x*z + w*y),
        2 * (x*y + w*z), 1 - 2 * (x*x + z*z), 2 * (y*z - w*x),
        2 * (x*z - w*y), 2 * (y*z + w*x), 1 - 2 * (x*x + y*y),
    ], axis=1).reshape(-1, 3, 3)
    # One shared scale for 16-bit depth and camera translation. Extreme sky outliers saturate only in the PNGs.
    far = np.float32(np.quantile(depth, 0.999))
    focal = 0.5 / np.tan(fields[:, ::-1] * 0.5)
    cameras = []
    for i, rotation in enumerate(matrices):
        basis = rotation.T @ matrices[0] if i else np.eye(3, dtype=np.float32)
        translation = rotation.T @ (origins[0] - origins[i]) / far
        cameras.append(Camera(focal[i], np.column_stack((basis, translation)).astype(np.float32)))
    return cameras, depth / far


def depth_pixels(depth, size):
    import cv2

    pixels = np.clip(np.rint(depth * 65535), 1, 65535).astype(np.uint16)
    return cv2.resize(pixels, size, interpolation=cv2.INTER_LINEAR)


def path_pose(path, amount, frame, count, distance):
    """Smoothstep from the first pose. Orbit right, keeping the median-depth point on the optical axis."""
    t = frame / (count - 1)
    s = amount * t * t * (3 - 2 * t)
    rotation = np.eye(3, dtype=np.float32)
    if path == 'orbit':
        angle = math.radians(8) * s
        a, b = math.cos(angle), math.sin(angle)
        rotation = np.array([[a, 0, b], [0, 1, 0], [-b, 0, a]], np.float32)
        center = (b, 0, 1 - a)
    elif path == 'slide':
        center = (0.08 * s, 0, 0)
    elif path == 'push':
        center = (0, 0, 0.15 * s)
    else:
        raise ValueError('Unknown camera path')
    return rotation, np.array(center, np.float32) * distance


def unproject(depth, camera):
    h, w = depth.shape
    k = camera.intrinsics(w, h)
    x = (np.arange(w, dtype=np.float32) - k[0, 2]) / k[0, 0]
    y = (np.arange(h, dtype=np.float32) - k[1, 2]) / k[1, 1]
    points = np.stack((depth * x, depth * y[:, None], depth)).reshape(3, -1)
    e = camera.extrinsics
    return e[:, :3].T @ (points - e[:, 3:])


def project(points, matrix, offset, width, height):
    """Return the point indices, target raster coordinates and positive target z. Cull before casting to int."""
    x, y, z = matrix @ points + offset[:, None]
    inside = (z > 0) & (x >= -0.5*z) & (y >= -0.5*z) & (x < (width - 0.5)*z) & (y < (height - 0.5)*z)
    ids = np.flatnonzero(inside)
    distances = z[ids]
    u = np.floor(x[ids] / distances + 0.5).astype(np.int32).clip(0, width - 1)
    v = np.floor(y[ids] / distances + 0.5).astype(np.int32).clip(0, height - 1)
    return ids, v * width + u, distances


def visibility(points, sources, matrix, center, width, height):
    """Two-pass z-buffer. Near-equal depths prefer the reference texture instead of flickering between views."""
    ids, pixels, z = project(points, matrix, -(matrix @ center), width, height)
    depth = np.full(width * height, np.inf, np.float32)
    np.minimum.at(depth, pixels, z)
    nearest = z <= depth[pixels] * 1.005
    source = np.full(depth.shape, 255, np.uint8)
    np.minimum.at(source, pixels[nearest], sources[ids[nearest]])
    return depth.reshape(height, width), source.reshape(height, width)


class Scene:
    def __init__(self, images, depths, confidence, cameras):
        import cv2

        self.h, self.w = images[0].shape[:2]
        self.atlas = np.vstack(images)
        self.cameras = cameras
        self.k = cameras[0].intrinsics(self.w, self.h)
        self.inverse = np.linalg.inv(self.k)
        self.distance = np.median(depths[0])
        reference = cv2.resize(depths[0], (self.w, self.h)).ravel()
        clouds = [unproject(reference.reshape(self.h, self.w), cameras[0])]
        for camera, depth, score in zip(cameras[1:], depths[1:], confidence[1:], strict=True):
            # Keep secondary samples outside the first frustum or behind a reference occluder. Points that
            # contradict visible reference pixels must not float in front of the subject in the opening frame.
            xyz = unproject(depth, camera)
            ids, pixel, z = project(xyz, self.k, np.zeros(3, np.float32), self.w, self.h)
            observed = reference[pixel]
            if np.count_nonzero(np.abs(z - observed) < 0.15 * observed) < 0.01 * depth.size:
                raise GeometryError
            keep = (xyz[2] > 0) & (score.ravel() >= np.quantile(score, 0.1))
            keep[ids[z <= observed * 1.03]] = False
            clouds.append(xyz[:, keep])
        self.points = np.concatenate(clouds, axis=1)
        self.sources = np.repeat(np.arange(len(clouds), dtype=np.uint8), [part.shape[1] for part in clouds])

    def render(self, rotation, center):
        import cv2

        depth, source = visibility(self.points, self.sources, self.k @ rotation, center, self.w, self.h)
        # Close small sampling cracks in geometry, not RGB. Larger gaps really were unseen in every picture.
        missing = source == 255
        if missing.all():
            raise GeometryError
        if missing.any():
            distances, labels = cv2.distanceTransformWithLabels(missing.astype(np.uint8), cv2.DIST_L2, 5,
                                                                labelType=cv2.DIST_LABEL_PIXEL)
            cracks = missing & (distances <= 2.25)
            nearest = np.flatnonzero(~missing)[labels[cracks] - 1]
            depth[cracks] = depth.ravel()[nearest]
            source[cracks] = source.ravel()[nearest]
            missing = source == 255
        fraction = missing.mean()
        if fraction > 0.35:
            raise GeometryError
        # Inverse sample each visible surface at sub-pixel precision using the winning source camera. All
        # textures have the same raster size; one remap from a vertical atlas avoids repainting N full frames.
        mapping = np.zeros((self.h, self.w, 2), np.float32)
        rays = rotation.T @ self.inverse
        for i, camera in enumerate(self.cameras):
            y, x = np.nonzero(source == i)
            if not x.size:
                continue
            p = camera.intrinsics(self.w, self.h) @ camera.extrinsics
            transform = p[:, :3] @ rays
            shift = p[:, :3] @ center + p[:, 3]
            xyz = transform[:, :2] @ np.array([x, y], np.float32) + transform[:, 2:] + shift[:, None] / depth[y, x]
            mapping[y, x, 0] = np.clip(xyz[0] / xyz[2], 0, self.w - 1)
            mapping[y, x, 1] = np.clip(xyz[1] / xyz[2], 0, self.h - 1) + i * self.h
        frame = cv2.remap(self.atlas, mapping, None, cv2.INTER_LINEAR)
        if fraction:
            frame = cv2.inpaint(frame, missing.astype(np.uint8), 3, cv2.INPAINT_TELEA)
        return frame, fraction
