"""Optional CPU integration: set PICREATION_POSE_TASK and PICREATION_POSE_CLIP
(TensorFlow.js pose-detection/test_data/pose_squats.mp4). No network access.
"""

import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from clips import encode
from scene3d.capture import inspect, track

FFMPEG = os.environ.get('FFMPEG') or shutil.which('ffmpeg')
TASK = os.environ.get('PICREATION_POSE_TASK')
CLIP = os.environ.get('PICREATION_POSE_CLIP')
SHA256 = '59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a'


class Capture(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.donor = Path(temp.name) / 'donor.webm'
        self.rig = {'motion': 1}
        self.p = {'ffmpeg': FFMPEG, 'dir': temp.name, 'media': [str(self.donor)] * 2,
                  'spec': {'objects': [{'rig': self.rig}], 'fps': 20, 'seconds': 3},
                  'files': {'pose': TASK}, 'hashes': {'pose': SHA256}}

    def test_motion_cannot_alias_a_preview_or_index_from_the_end(self):
        for index in (0, -1, 2, True):
            with self.subTest(index=index):
                self.rig['motion'] = index
                with self.assertRaises(SystemExit) as caught:
                    inspect(self.p)
                self.assertEqual(caught.exception.code, 4)

    def blank(self):
        encode(self.p, self.donor.name, [np.zeros((128, 128, 3), dtype=np.uint8)], 10)

    @unittest.skipUnless(FFMPEG, 'needs FFmpeg')
    def test_donor_has_its_own_clock_and_the_task_is_verified_before_inference(self):
        self.blank()
        self.p.update(width=256, height=256, fps=20, duration=3)
        self.p['files']['pose'] = str(self.donor)
        inspect(self.p)
        with self.assertRaises(SystemExit) as caught:
            track(self.p, self.rig)
        self.assertEqual(caught.exception.code, 5)

    @unittest.skipUnless(FFMPEG and TASK, 'needs FFmpeg and Pose Landmarker Lite')
    def test_no_person_never_returns_a_template_pose(self):
        self.blank()
        with self.assertRaises(SystemExit) as caught:
            track(self.p, self.rig)
        self.assertEqual(caught.exception.code, 40)

    def performer(self, gap_end):
        # A two-second 10 Hz source, with the performer fully occluded starting at 0.8 s.
        filters = f"fps=10,scale=-2:480,drawbox=color=black:t=fill:enable='between(n,8,{gap_end})'"
        subprocess.run([FFMPEG, '-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-i', CLIP,
                        '-an', '-vf', filters, '-frames:v', '20', '-c:v', 'libvpx-vp9', '-threads', '2',
                        '-cpu-used', '6', '-b:v', '0', '-crf', '18', str(self.donor)], check=True, timeout=30)
        inspect(self.p)
        return track(self.p, self.rig)

    @unittest.skipUnless(FFMPEG and TASK and CLIP, 'needs FFmpeg, Pose Landmarker Lite and a squat clip')
    def test_real_pose_moves_in_y_up_space_bridges_a_short_gap_and_holds_only_at_the_end(self):
        xyz = self.performer(8)
        self.assertEqual(xyz.shape, (60, 18, 3))
        self.assertTrue(np.isfinite(xyz).all())
        self.assertGreater(np.median(xyz[:, 3, 1] - xyz[:, 0, 1]), 0.2)
        self.assertGreater(np.ptp(xyz[:, 0, 1]), 0.01)
        self.assertGreater(np.ptp(xyz[:, 11] - xyz[:, 10], axis=0).max(), 0.02)
        np.testing.assert_allclose(xyz[1:38:2], (xyz[:38:2] + xyz[2:40:2]) / 2, atol=1e-6)
        np.testing.assert_allclose(xyz[16], (xyz[14] + xyz[18]) / 2, atol=1e-6)
        np.testing.assert_allclose(xyz[39:] - xyz[38], 0)

    @unittest.skipUnless(FFMPEG and TASK and CLIP, 'needs FFmpeg, Pose Landmarker Lite and a squat clip')
    def test_a_long_occlusion_is_not_filled_with_invented_motion(self):
        with self.assertRaises(SystemExit) as caught:
            self.performer(12)
        self.assertEqual(caught.exception.code, 41)


if __name__ == '__main__':
    unittest.main()
