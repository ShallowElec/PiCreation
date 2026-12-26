"""Geometric invariants independent of the checkpoint and the encoder."""

from importlib.util import find_spec
import math
from pathlib import Path
import sys
import unittest

if find_spec('numpy') is None:
    raise unittest.SkipTest('NumPy is not installed')

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import geometry


class CameraTests(unittest.TestCase):
    def test_world_is_first_camera_and_pixels_follow_each_original(self):
        # The first camera looks along world X, the second along Z. Neither starts at the origin.
        poses = np.array([[3, 1, 2, 0, 1, 0, 1, math.pi / 2, math.pi / 3],
                          [4, 1, 2, 0, 0, 0, 1, math.pi / 2, math.pi / 3]], np.float32)
        planes = np.array([[[2, 4]], [[4, 4]]], np.float32)
        (first, second), scaled = geometry.calibrate(poses, planes)
        np.testing.assert_array_equal(first.extrinsics, np.eye(3, 4))
        np.testing.assert_allclose(second.intrinsics(640, 320), [[320 * math.sqrt(3), 0, 320], [0, 160, 160], [0, 0, 1]], rtol=1e-6)
        np.testing.assert_allclose(second.extrinsics @ [0, 0, 0.5, 1], [0.25, 0, 0], atol=1e-6)
        np.testing.assert_equal(scaled[0], [[0.5, 1]])
        points = geometry.unproject(scaled[1], second)
        recovered = second.extrinsics @ np.vstack((points, np.ones(2)))
        np.testing.assert_allclose(recovered, [[-1 / math.sqrt(3), 0], [-1, -1], [1, 1]], atol=1e-5)

    def test_paths_start_at_reference_orbit_locks_focus_and_slide_has_parallax(self):
        for path in ('push', 'slide', 'orbit'):
            rotation, center = geometry.path_pose(path, 1, 0, 24, 5)
            np.testing.assert_equal(center, np.zeros(3))
            np.testing.assert_equal(rotation, np.eye(3))
        rotation, center = geometry.path_pose('orbit', 1, 23, 24, 5)
        self.assertAlmostEqual(float(center[0]), 5 * math.sin(math.radians(8)), places=6)
        np.testing.assert_allclose(rotation @ ([0, 0, 5] - center), [0, 0, 5], atol=1e-6)
        _, push = geometry.path_pose('push', 0.5, 23, 24, 5)
        self.assertAlmostEqual(float(push[2]), 0.375)
        _, slide = geometry.path_pose('slide', 1, 1, 5, 5)
        self.assertAlmostEqual(float(slide[0]), 0.0625)
        # Same centre ray, at two depths. X shifts by 10 and 5 pixels, respectively.
        k = np.array([[320, 0, 100], [0, 300, 72], [0, 0, 1]], np.float32)
        points = np.array([[0, 0], [0, 0], [2, 4]], np.float32)
        _, pixels, _ = geometry.project(points, k, -(k @ slide), 200, 144)
        np.testing.assert_equal(pixels % 200, [90, 95])

    def test_occluder_wins_regardless_of_source_order_and_negative_z_never_draws(self):
        points = np.array([[4, 1, -1, 2], [4, 1, -1, 0], [4, 1, -1, 1]], np.float32)
        sources = np.array([0, 1, 2, 3], np.uint8)
        for order in ([0, 1, 2, 3], [3, 2, 1, 0]):
            depth, source = geometry.visibility(points[:, order], sources[order], np.eye(3), np.zeros(3), 2, 2)
            self.assertEqual(depth[1, 1], 1)
            self.assertEqual(source[1, 1], 1)
            self.assertEqual(np.count_nonzero(source != 255), 1)

    @unittest.skipUnless(find_spec('cv2'), 'Requires the locked OpenCV environment')
    def test_secondary_view_reveals_occluded_green_strip_and_fills_new_border(self):
        # A 24 cm baseline shifts the foreground 12 px and the wall 6 px. Only view two sees the green strip.
        h, w = 80, 120
        images = np.zeros((2, h, w, 3), np.uint8)
        images[:, :, :, 2] = 160
        images[1, :, 63:69] = [0, 255, 0]
        images[1, :, -6:] = [255, 255, 0]
        depth = np.full((2, h, w), 4, np.float32)
        cameras = []
        for i, left in enumerate((45, 33)):
            images[i, 20:60, left:left + 30] = [255, 0, 0]
            depth[i, 20:60, left:left + 30] = 2
            matrix = np.eye(3, 4, dtype=np.float32)
            matrix[0, 3] = -0.24 * i
            cameras.append(geometry.Camera(np.array([100 / w, 100 / h]), matrix))
        scene = geometry.Scene(images, depth, np.ones_like(depth), cameras)
        start, holes = scene.render(*geometry.path_pose('slide', 0.75, 0, 24, scene.distance))
        np.testing.assert_array_equal(start, images[0])
        self.assertEqual(holes, 0)
        moved, holes = scene.render(*geometry.path_pose('slide', 0.75, 23, 24, scene.distance))
        self.assertEqual(holes, 0)
        np.testing.assert_array_equal(moved[40, 61:72], images[1, 40, 61:72])
        np.testing.assert_array_equal(moved[40, -1], [255, 255, 0])
        png = geometry.depth_pixels(depth[0] / 4, (w * 2, h * 2))
        self.assertEqual(png.dtype, np.uint16)
        self.assertEqual((png[80, 120], png[0, 0]), (32768, 65535))
