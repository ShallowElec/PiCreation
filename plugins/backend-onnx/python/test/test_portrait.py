"""Portrait controls, plus the real CPU and FFmpeg path with PICREATION_LIVEPORTRAIT set to an installed model folder."""

import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

FOLDER = Path(__file__).resolve().parents[1]
WEIGHTS = os.environ.get("PICREATION_LIVEPORTRAIT")
LACKING = [name for name in ("numpy", "PIL") if not importlib.util.find_spec(name)]
if not LACKING or os.environ.get("CI") or WEIGHTS:
    import numpy
    from PIL import Image, ImageDraw

    sys.path.append(str(FOLDER))
    import portrait


@unittest.skipIf(LACKING, f"needs {LACKING}")
class Controls(unittest.TestCase):
    def pose(self, roll, scale, offset, expression, point):
        # Equally likely adjacent bins put the head exactly between their two angles.
        def angle(degrees):
            scores = numpy.full((1, 66), -100, numpy.float32)
            start = 32 + degrees // 3
            scores[0, start : start + 2] = 0
            return scores

        def extract(part, inputs):
            shift = numpy.array([offset], numpy.float32)
            face = numpy.zeros((1, 63), numpy.float32)
            face[0, 1] = expression
            shape = numpy.zeros_like(face)
            shape[0, 0] = point
            return angle(0), angle(0), angle(roll), shift, face, numpy.array([[scale]], numpy.float32), shape

        return portrait._Pose(extract, None)

    def test_driver_changes_are_relative_to_the_first_frame_and_preserve_the_edited_pose(self):
        source = self.pose(0, 2, (0, 0, 4), 0, 1)
        first = self.pose(15, 3, (0.25, 0.2, 1), 0.2, 3)
        later = self.pose(45, 4.5, (0.45, 0.1, 8), 0.3, 3)
        source.adjust(dict(yaw=30, roll=0, pitch=0, smile=0.5))
        baseline = source.points()
        self.assertTrue(numpy.allclose(source.driven(first, first), baseline, atol=1e-6))
        moved = source.driven(first, later)
        # Roll +30, then the photo's yaw +30. Scale by 4.5/3, translate only in the image plane.
        self.assertTrue(numpy.allclose(moved[0, 0], [2.45, 1.7, -3 * 3**0.5 / 4]))
        self.assertLess(baseline[0, 14, 1], 0)
        self.assertAlmostEqual(moved[0, 14, 1], 1.5 * baseline[0, 14, 1] - 0.1)
        self.assertTrue(numpy.allclose(source.driven(first, first), baseline, atol=1e-6))

    def test_gaze_moves_both_eyes_in_screen_coordinates_without_turning_the_head(self):
        for x, y in [(1, -1), (-1, 1)]:
            source = self.pose(0, 1, (0, 0, 0), 0, 1)
            before = source.points()
            source.adjust(dict(yaw=0, pitch=0, roll=0, smile=0, gazeX=x, gazeY=y))
            change = source.points() - before
            self.assertTrue((change[0, [11, 15], 0] * x > 0).all())
            self.assertTrue((change[0, [11, 15], 1] * y > change[0, [13, 16], 1] * y).all())
            self.assertTrue((change[0, [13, 16], 1] * y > 0).all())
            change[0, [11, 13, 15, 16], :2] = 0
            self.assertFalse(change.any())

    def test_eyes_and_lips_move_from_their_measured_opening_not_a_common_default(self):
        landmarks = numpy.zeros((203, 2), numpy.float32)
        landmarks[[12, 36, 66], 0] = 1
        landmarks[[18, 42, 102], 1] = [0.1, 0.3, 0.4]

        def measure(part, inputs, outputs=None):
            if part == "landmark":
                return (landmarks,)
            delta = numpy.zeros((1, 63), numpy.float32)
            delta[0, 0 if part == "stitching_eye" else 1] = inputs["input"][0, -1]
            return (delta,)

        photo = Image.new("RGB", (80, 48))
        points = numpy.zeros((1, 21, 3), numpy.float32)
        offsets = portrait._retarget(measure, photo, (0, 0, 32, 48), points, 0.5, -0.25)
        self.assertTrue(numpy.allclose(offsets[0, 0], [0.5, 0.3, 0]))


@unittest.skipUnless(WEIGHTS, "set PICREATION_LIVEPORTRAIT to a local LivePortrait ONNX model folder")
class LivePortrait(unittest.TestCase):
    def test_photo_and_two_driven_frames_with_audio(self):
        ffmpeg = shutil.which("ffmpeg")
        if not ffmpeg or not shutil.which("ffprobe"):
            self.skipTest("needs FFmpeg and ffprobe")
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        model = {path.stem: str(path.resolve()) for path in Path(WEIGHTS).glob("*.onnx")}
        photo = Image.new("RGB", (320, 240), "#235375")
        draw = ImageDraw.Draw(photo)
        draw.ellipse((100, 40, 219, 199), fill="#f4c6ab")
        draw.ellipse((120, 100, 134, 112), fill="#32475e")
        draw.ellipse((186, 100, 200, 112), fill="#32475e")
        draw.arc((142, 144, 178, 158), 0, 180, fill="#bf4732", width=3)
        photo.save(root / "photo.png")
        photo.rotate(-12).save(root / "driver-1.png")
        photo.rotate(12).save(root / "driver-2.png")
        subprocess.run(
            [
                ffmpeg,
                "-v",
                "error",
                "-framerate",
                "4",
                "-i",
                "driver-%d.png",
                "-f",
                "lavfi",
                "-i",
                "sine=duration=0.5",
                "-c:v",
                "ffv1",
                "-c:a",
                "pcm_s16le",
                "driver.mkv",
            ],
            cwd=root,
            check=True,
        )
        face = [100 / 320, 40 / 240, 220 / 320, 200 / 240]
        base = dict(kind="portrait", face=face, yaw=10, pitch=3, roll=2, smile=0.5, eyes=0.25, mouth=0.2, motion=1)
        spec = dict(base, gazeX=0.65, gazeY=0.3)
        cmd = [sys.executable, "-I", "-B", "-u", "-X", "utf8", str(FOLDER / "server.py")]
        with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, encoding="utf-8") as server:
            for index, name in enumerate(("base.png", "still.png", "driven.webm")):
                media = [str(root / "photo.png")]
                params = dict(spec=spec if index else base, media=media, model=model, output=str(root / name))
                if name == "driven.webm":
                    media.append(str(root / "driver.mkv"))
                    params.update(spec={**spec, "driverFace": face}, ffmpeg=ffmpeg, poster=str(root / "poster.png"))
                server.stdin.write(json.dumps(dict(id=index, method="portrait", params=params)) + "\n")
                server.stdin.flush()
                while (reply := json.loads(server.stdout.readline())).get("event") == "progress":
                    continue
                self.assertIn("result", reply)
        still = numpy.asarray(Image.open(root / "still.png"), dtype=int)
        straight = numpy.asarray(Image.open(root / "base.png"), dtype=int)
        self.assertGreater(numpy.abs(straight - still)[90:120, 115:205].mean(), 0.1)
        poster = numpy.asarray(Image.open(root / "poster.png"), dtype=int)
        # Before video compression a non-neutral first frame must reproduce the manual edits alone.
        self.assertLess(numpy.abs(poster - still).mean(), 0.01)
        changed = (numpy.asarray(photo) != still).any(axis=2)
        self.assertTrue(changed[100:150, 140:180].any())
        changed[40:200, 100:220] = False
        self.assertFalse(changed.any())
        audio = subprocess.check_output(
            [
                ffmpeg,
                "-v",
                "error",
                "-i",
                "driven.webm",
                "-map",
                "0:v:0",
                "frame-%d.png",
                "-map",
                "0:a:0",
                "-f",
                "s16le",
                "pipe:1",
            ],
            cwd=root,
        )
        self.assertTrue(any(audio))
        first, second = (numpy.asarray(Image.open(path), dtype=int) for path in sorted(root.glob("frame-*.png")))
        self.assertEqual(first.shape, still.shape)
        self.assertLess(numpy.abs(first - still).mean(), numpy.abs(second - still).mean())
        self.assertGreater(numpy.abs(first - second)[40:200, 100:220].mean(), 1)
