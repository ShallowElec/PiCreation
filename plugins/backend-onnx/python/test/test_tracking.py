"""Tracking effects and paths independent of a model download; optional FFmpeg round trip without neural inference."""

import importlib.util
import os
import subprocess
import sys
import tempfile
import types
import unittest

FOLDER = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LACKING = [name for name in ("numpy", "PIL") if not importlib.util.find_spec(name)]
if not LACKING or os.environ.get("CI"):
    from PIL import Image

    if "onnxruntime" not in sys.modules and not importlib.util.find_spec("onnxruntime"):
        sys.modules["onnxruntime"] = types.ModuleType("onnxruntime")
    sys.path.append(FOLDER)
    import tasks
    import tracking
    import video


@unittest.skipIf(LACKING and not os.environ.get("CI"), f"needs {LACKING}")
class Tracking(unittest.TestCase):
    def test_masks_and_cutouts_keep_the_subject_and_remove_the_background(self):
        image = Image.new("RGB", (32, 32), "red")
        mask = Image.new("L", image.size)
        mask.paste(255, (10, 10, 22, 22))
        result = tracking.apply_effect(image, mask, "mask", 0.5)
        self.assertEqual((result.getpixel((0, 0)), result.getpixel((16, 16))), (0, 255))
        cut = tracking.apply_effect(image, mask, "cutout", 0.5)
        self.assertEqual(cut.getpixel((16, 16)), (255, 0, 0, 255))
        self.assertEqual(cut.getpixel((1, 1))[3], 0)

    def test_blur_and_spotlight_leave_foreground_unchanged_and_respond_to_amount(self):
        image = Image.new("RGB", (96, 96), "white")
        image.paste((0, 0, 0), (0, 48, 96, 96))
        mask = Image.new("L", image.size)
        mask.paste(255, (48, 0, 96, 96))
        for effect in ("blur", "spotlight"):
            with self.subTest(effect):
                self.assertEqual(tracking.apply_effect(image, mask, effect, 0), image)
                result = tracking.apply_effect(image, mask, effect, 0.7)
                self.assertEqual(result.getpixel((80, 47)), (255, 255, 255))
                self.assertLess(result.getpixel((10, 47))[0], 255)
                self.assertGreater(result.getpixel((10, 47))[0], 0)

    def test_tints_and_blur_change_only_the_requested_side(self):
        image = Image.new("RGB", (96, 96), "white")
        image.paste((0, 0, 0), (0, 48, 96, 96))
        mask = Image.new("L", image.size)
        mask.paste(255, (48, 0, 96, 96))
        for effect, inside, outside in (("tintSubject", 80, 10), ("tintBackground", 10, 80)):
            made = tracking.apply_effect(image, mask, effect, 0.5, "#ff0000")
            self.assertEqual(made.getpixel((inside, 47)), (255, 128, 128))
            self.assertEqual(made.getpixel((outside, 47)), (255, 255, 255))
        blurred = tracking.apply_effect(image, mask, "blurSubject", 1)
        self.assertLess(blurred.getpixel((80, 47))[0], 255)
        self.assertEqual(blurred.getpixel((10, 47)), (255, 255, 255))

    def test_text_follows_the_center_without_losing_ink_at_the_edges_or_ignoring_missing_glyphs(self):
        size = (320, 180)
        label = tracking.caption_image(None, "A B", "#FFD45A", 0.8, size)
        left, right = Image.new("RGB", size), Image.new("RGB", size)
        tracking.place_label(left, label, 0, 0)
        tracking.place_label(right, label, 1, 1)
        self.assertEqual(left.histogram(), right.histogram())
        self.assertLess(left.getbbox()[2], right.getbbox()[0])
        self.assertLess(left.getbbox()[3], right.getbbox()[1])
        with self.assertRaisesRegex(tasks.StudioProblem, "字体"):
            tracking.caption_image(None, "A" + chr(0x378), "#FFD45A", 0.8, size)

    def test_trajectory_uses_actual_frame_times_and_holds_on_final_occlusion(self):
        path = tracking.path_of([(0, 0.1, 0.4), (7, 0.7, 0.2)], 11)
        self.assertEqual(path, [{"x": 0.1, "y": 0.4, "t": 0}, {"x": 0.7, "y": 0.2, "t": 0.7}, {"x": 0.7, "y": 0.2, "t": 1}])
        long = tracking.path_of([(i, i / 999, 0.1) for i in range(1000)], 1000)
        self.assertLessEqual(len(long), 256)
        self.assertEqual([long[0]["t"], long[-1]["t"]], [0, 1])
        self.assertTrue(all(a["t"] < b["t"] and a["x"] < b["x"] for a, b in zip(long, long[1:])))
        with self.assertRaises(tasks.StudioProblem):
            tracking.path_of([(0, 0.2, 0.1)], 1)

    @unittest.skipUnless(os.environ.get("PICREATION_FFMPEG"), "set PICREATION_FFMPEG to exercise the installed video runtime")
    def test_silent_video_keeps_fractional_frame_rate_and_cancels_while_pipes_are_open(self):
        with tempfile.TemporaryDirectory() as folder:
            def file(name):
                return os.path.join(folder, name)
            ffmpeg = os.environ["PICREATION_FFMPEG"]
            source = file("silent.mp4")
            subprocess.run([ffmpeg, "-v", "error", "-f", "lavfi", "-i", "color=red:s=128x96:r=30000/1001", "-frames:v", "3", "-c:v", "mpeg4", source], check=True)
            params = {"media": [source], "ffmpeg": ffmpeg, "spec": {"kind": "track", "effect": "mask"},
                      "output": file("effect.webm"), "mask": file("mask.webm"), "poster": file("poster.png")}
            frames = []

            def select(frame):
                plane = frame.getchannel("R")
                return plane, plane

            run = tasks.Run({})
            run.progress = lambda _, phase: frames.append(phase)
            result = video.render(run, params, select)
            self.assertAlmostEqual(result["fps"], 30000 / 1001)
            self.assertAlmostEqual(result["duration"], 3003 / 30000)
            self.assertEqual(frames[-2], "追踪主体 · 第 3 帧")
            run.progress = lambda *_: run.cancel()
            with self.assertRaises(tasks.Cancelled):
                video.render(run, params, select)
            self.assertFalse(run.children)


if __name__ == "__main__":
    unittest.main()
