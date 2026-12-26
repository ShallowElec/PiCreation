"""uv run --frozen python -IB test/test_vector.py; STARVECTOR_INT8 opts into the offline model test."""

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest
from io import BytesIO
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from art import from_svg, raster

WORKER = ROOT.parent / "worker.py"


class GeometryTest(unittest.TestCase):
    def test_paths_expand_repeats_reflections_and_arcs_into_absolute_control_points(self):
        svg = '<svg><path d="m5 5 10 0h5v10q0 5 5 5t5-5c1 0 2 0 3 0s2 2 3 2a4 4 0 014 4z"/></svg>'
        path, = from_svg(svg, 100, 100)["paths"]
        self.assertTrue(path["d"].startswith("M 5 5 L 15 5 L 20 5 L 20 15 Q 20 20 25 20 Q 30 20 30 15 "
                                             "C 31 15 32 15 33 15 C 34 15 35 17 36 17 C "))
        self.assertIn(" 40 21 ", path["d"])
        self.assertTrue(path["d"].endswith(" Z"))

    def test_degenerate_arc_becomes_a_line_and_closure_tracks_the_edited_start_node(self):
        svg = '<svg><path d="M2 3 A0 1 0 0 1 10 3 V10 Z"/></svg>'
        path, = from_svg(svg, 16, 16)["paths"]
        self.assertEqual(path["d"], "M 2 3 L 10 3 L 10 10 Z")

    def test_nested_transforms_and_nonzero_viewbox_unpad_an_odd_height_image(self):
        svg = '''<svg xmlns="http://www.w3.org/2000/svg" viewBox="10 10 50 50">
          <g transform="translate(15 21)" fill="#f80" style="stroke:navy;stroke-width:.5">
            <rect width="10" height="4" rx="1" transform="scale(2)"/>
          </g></svg>'''
        art = from_svg(svg, 100, 59)
        shape, = art["paths"]
        self.assertEqual(shape["weight"], 2)
        self.assertIn(" C ", shape["d"])
        with Image.open(BytesIO(raster(art, 100, 59))) as png:
            self.assertEqual(png.size, (100, 59))
            self.assertEqual(png.getbbox(), (9, 1, 51, 19))
            self.assertEqual(png.getpixel((30, 3)), (255, 136, 0, 255))
            self.assertEqual(png.getpixel((30, 1)), (0, 0, 128, 255))

    def test_basic_shapes_keep_order_colors_and_transparent_holes(self):
        svg = '''<svg width="100px" height="100px" fill-rule="evenodd" color="blue">
          <path d="M0 0H100V100H0Z M10 10H90V90H10Z"/>
          <circle cx="25%" cy="25%" r="10" fill="red"/>
          <ellipse cx="75" cy="25" rx="8" ry="4" fill="currentColor"/>
          <polygon points="15,55 35,55 25,75" fill="rgb(0,255,0)"/>
          <g fill="none" stroke="blue" stroke-width="4">
            <polyline points="60 60 75 60 75 75"/><line x1="80" x2="80" y1="55" y2="75"/>
          </g><rect x="24" y="24" width="4" height="4" fill="#fff"/></svg>'''
        art = from_svg(svg, 100, 100)
        with Image.open(BytesIO(raster(art, 100, 100))) as png:
            for xy, expected in [((50, 50), (0, 0, 0, 0)), ((3, 3), (0, 0, 0, 255)),
                                 ((25, 25), (255, 255, 255, 255)), ((20, 20), (255, 0, 0, 255)),
                                 ((75, 25), (0, 0, 255, 255)), ((25, 60), (0, 255, 0, 255)),
                                 ((66, 60), (0, 0, 255, 255)), ((80, 68), (0, 0, 255, 255))]:
                self.assertEqual(png.getpixel(xy), expected, xy)

    def test_code_references_bitmaps_and_malformed_or_unsupported_shapes_reject_the_whole_result(self):
        safe = '<rect width="9" height="8"/>'
        for bad in ['<script>run()</script>', '<g onload="run()"/>', '<g style="fill:url(#id)"/>',
                    '<image href="data:image/png;base64,AAAA"/>', '<use href="file:///tmp/icon"/>',
                    '<path xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="https://example.test/"/>',
                    '<style>@import "a"</style>', '<path d="M1 2L3 4" fill="url(https://example.test)"/>',
                    '<foreignObject/>', '<path d="M0 0 L9 9?"/>', '<path d="M0 0L2"/>',
                    '<path d="M0 0L1e999 9"/>', '<path d="M0 0L9 9" transform="scale(2) foo"/>',
                    '<polygon points="1 2 3"/>', '<rect width="4" height="-1"/>', '<circle r="3">',
                    '<g>' * 26 + safe + '</g>' * 26, safe * 512]:
            with self.subTest(snippet=bad[:50]), self.assertRaises(ValueError):
                from_svg(f"<svg>{safe}{bad}</svg>", 10, 10)
        with self.assertRaises(ValueError):
            from_svg('<!DOCTYPE svg [<!ENTITY x "test">]><svg><title>&x;</title></svg>', 10, 10)

    def test_raw_markup_and_implicit_commands_cannot_be_smuggled_in_through_edits(self):
        art = from_svg('<svg><rect width="10" height="12"/></svg>', 16, 16)
        path, = art["paths"]
        for invalid in [dict(d='M 0 0 L 1 2" onload="run()'), dict(d="M 1 2 3 4"), dict(d="M 1 2 l 3 4"),
                        dict(d="M 0 0 C 4 3 2 1"), dict(d="M 1 1 L -65537 0"), dict(d="M 0 0 L NaN 0"),
                        dict(d="M 0 0" + " L 1 2" * 16384), dict(d="M 0 0\fL 1 2"), dict(stroke="url(#x)"), dict(opacity=True),
                        dict(weight=1025), dict(fill='red"/>'), dict(rule="evenodd;"), dict(href="test")]:
            with self.subTest(value=str(invalid)[:50]), self.assertRaises(ValueError):
                raster(dict(art, paths=[path | invalid]), 16, 16)


class WorkerTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        source = self.root / "icon.png"
        icon = Image.new("RGB", (128, 128), "white")
        ImageDraw.Draw(icon).ellipse((20, 20, 108, 108), fill="red")
        icon.save(source)
        self.job = dict(kind="vector", spec={"kind": "vector"}, media=[str(source)], width=128, height=128,
                        seed=0, device="cpu", check=False, files={}, hashes={}, ffmpeg="")

    def worker(self, code=0):
        folder = Path(tempfile.mkdtemp(dir=self.root))
        output = folder / "out"
        output.mkdir()
        request = folder / "job.json"
        request.write_text(json.dumps(self.job | {"dir": str(output)}), encoding="utf-8")
        result = subprocess.run([sys.executable, "-IBu", WORKER, request], capture_output=True)
        self.assertEqual(result.returncode, code)
        if not code and not self.job["check"]:
            report = json.loads((folder / "report.json").read_text("utf-8"))
            preview, = report["outputs"]
            self.assertEqual((preview["width"], preview["height"]), (128, 128))
            return report["studioData"]["art"], (output / preview["file"]).read_bytes()

    def test_edits_rerender_deterministically_without_loading_any_model(self):
        art = from_svg('<svg><rect width="32" height="48" fill="blue" opacity=".5"/></svg>', 128, 128)
        self.job["spec"]["art"] = art
        saved, first = self.worker()
        self.assertEqual(saved, art)
        self.assertEqual(self.worker()[1], first)
        with Image.open(BytesIO(first)) as png:
            self.assertEqual(png.getbbox(), (0, 0, 32, 48))
            self.assertEqual(png.getpixel((20, 20)), (0, 0, 255, 128))
        art["paths"][0].update(fill="#00FF00", opacity=1)
        with Image.open(BytesIO(self.worker()[1])) as png:
            self.assertEqual(png.getpixel((20, 20)), (0, 255, 0, 255))

    def test_preflight_checks_real_source_size_and_rejects_a_mismatched_edit(self):
        self.job.update(check=True, width=64)
        self.worker(3)
        self.job.update(width=128)
        self.job["spec"]["art"] = from_svg('<svg><circle r="3"/></svg>', 10, 10)
        self.worker(4)

    def test_a_verified_sidecar_elsewhere_cannot_authorize_an_unverified_neighbor(self):
        self.job["files"] = {k: self.job["media"][0] for k in ("decoder", "weights", "image", "embed", "tokenizer")}
        self.worker(5)

    @unittest.skipUnless(os.environ.get("STARVECTOR_INT8"), "requires the installed Moonbox INT8 release")
    def test_real_cpu_model_recovers_a_colored_icon_and_the_preview_is_reproducible(self):
        root = Path(os.environ["STARVECTOR_INT8"]).resolve()
        for key, name, digest in [
            ("decoder", "decoder.onnx", "6e2fa6e348d21065c5ad1332a1e6afe999c35638ceb82c4b21e4baa5ad2efdcc"),
            ("weights", "decoder.onnx.data", "d29bb20747caad8ed4d7205df2e1998ab04b57379172ae5c4afba8de96eb552a"),
            ("image", "image.onnx", "94a025de0c6cb3e1c0282bb1351a15d92823ec18946dde11478c09ba76cdc592"),
            ("embed", "embed.onnx", "fc4ac1413a60bfa5f054c53716543a34366dff47fcea4f23b015df273f3b106b"),
            ("tokenizer", "tokenizer.json", "677ed0fa17c754ab4bdd575102360f7e508051c88d4eb1c73bec0643077248a2"),
        ]:
            path = Path(os.environ.get("STARVECTOR_TOKENIZER", root / name)).resolve() if key == "tokenizer" else root / name
            with path.open("rb") as stream:
                self.assertEqual(hashlib.file_digest(stream, "sha256").hexdigest(), digest)
            self.job["files"][key] = str(path)
            self.job["hashes"][key] = digest
        art, png = self.worker()
        with Image.open(BytesIO(png)) as image:
            r, g, b, a = image.getpixel((64, 64))
            self.assertGreater(min(r - g, r - b, a), 32)
        self.job["spec"]["art"] = art
        self.assertEqual(self.worker()[1], png)


if __name__ == "__main__":
    unittest.main()
