"""Run with uv run python -B -m unittest discover -s test. Set JKL_WEIGHTS for the offline CPU test."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from PIL import Image, ImageDraw

WORKER = Path(__file__).resolve().parents[2] / "worker.py"


class InkTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.paper = self.root / "white.png"
        Image.new("RGB", (257, 193), "white").save(self.paper)
        self.job = {
            "kind": "ink", "spec": {"kind": "ink", "style": 0}, "media": [str(self.paper)],
            "width": 257, "height": 193, "device": "cpu", "seed": 0, "ffmpeg": "",
            "files": {}, "hashes": {}, "check": True,
        }

    def worker(self, expected=0):
        output = Path(tempfile.mkdtemp(dir=self.root)) / "pages"
        output.mkdir()
        request = output.parent / "request.json"
        request.write_text(json.dumps(dict(self.job, dir=str(output))), encoding="utf-8")
        result = subprocess.run([sys.executable, "-I", "-B", WORKER, request], capture_output=True)
        self.assertEqual(result.returncode, expected)
        if not expected and not self.job["check"]:
            return output, json.loads((output.parent / "report.json").read_text("utf-8"))["outputs"]

    def test_checks_all_pages_and_rejects_oversize_or_animated_inputs(self):
        self.job["media"] *= 12
        self.worker()
        last = self.root / "last.png"
        self.job["media"][-1] = str(last)
        for size in [(8193, 1), (4096, 4097)]:
            with self.subTest(size=size):
                Image.new("1", size).save(last)
                self.worker(3)
        Image.new("L", (9, 9)).save(last, save_all=True, append_images=[Image.new("L", (9, 9), 255)])
        self.worker(2)

    def test_rejects_invalid_style_or_page_count_before_inference(self):
        for style, count in [(True, 1), (-1, 1), (0.5, 1), (2, 1), (0, 0), (1, 13)]:
            with self.subTest(style=style, count=count):
                self.job.update(media=[str(self.paper)] * count, spec={"kind": "ink", "style": style})
                self.worker(4)

    def test_unverified_checkpoint_is_rejected(self):
        self.job.update(check=False, files={"weights": str(self.paper)}, hashes={"weights": "0" * 64})
        self.worker(5)

    @unittest.skipUnless(os.environ.get("JKL_WEIGHTS"), "requires official JKLinenet v1 weights")
    def test_cpu_batch_preserves_page_order_flattens_alpha_and_obeys_style(self):
        alpha = self.root / "alpha.png"
        rgba = Image.new("RGBA", (257, 193), (4, 27, 99, 0))
        draw = ImageDraw.Draw(rgba)
        draw.ellipse((18, 17, 235, 174), fill=(246, 170, 80, 140), outline="black", width=5)
        draw.line((45, 81, 209, 130), fill="black", width=3)
        rgba.save(alpha)
        Image.alpha_composite(Image.new("RGBA", rgba.size, "white"), rgba).convert("RGB").save(self.paper)
        wide = self.root / "wide.png"
        sheet = Image.new("RGB", (549, 83), "white")
        ImageDraw.Draw(sheet).line((0, 40, 548, 40), fill="black", width=5)
        sheet.save(wide)
        self.job.update(
            check=False, files={"weights": str(Path(os.environ["JKL_WEIGHTS"]).resolve())},
            hashes={"weights": "5f55924adb1d28a448bf97916666d0c6b049edebd0f3e52f2e6898d27353241e"},
            media=[str(alpha), str(wide), str(self.paper)],
        )
        directory, outputs = self.worker()
        self.assertEqual([(o["width"], o["height"]) for o in outputs], [(257, 193), (549, 83), (257, 193)])
        pages = []
        for output in outputs:
            with Image.open(directory / output["file"]) as image:
                self.assertEqual((image.format, image.mode), ("PNG", "L"))
                self.assertEqual(image.size, (output["width"], output["height"]))
                self.assertLess(image.getextrema()[0], 100)
                self.assertGreater(image.getpixel((3, 3)), 245)
                pages.append(image.tobytes())
        self.assertEqual(pages[0], pages[2])
        self.job["spec"]["style"] = 1
        self.job["media"] = [str(alpha)]
        directory, dense = self.worker()
        with Image.open(directory / dense[0]["file"]) as image:
            # The release implementation gives 3,220 dark pixels vs 3,365 on this drawing.
            selective = sum(value < 200 for value in pages[0])
            self.assertAlmostEqual(selective, 3220, delta=30)
            self.assertAlmostEqual(sum(image.histogram()[:200]), 3365, delta=30)
