"""Run with the lettering interpreter; local weight tests never fetch anything."""

import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import lettering


OCR = os.environ.get('PICREATION_OCR_DIR')  # det.onnx, rec.onnx, inference.yml
FONT = os.environ.get('PICREATION_OCR_FONT')  # A Chinese font, e.g. GoNotoCJKCore-v7.0.ttf
PIXTEXT = os.environ.get('PICREATION_PIXTEXT_DIR')  # Official PixText-MeanFlow folder
HASHES = {
    'det': 'd73e0058b7a8086bbd57f3d10b8bcd4ff95363f67e06e2762b5e814fe9c9410e',
    'rec': '5435fd747c9e0efe15a96d0b378d5bd157e9492ed8fd80edf08f30d02fa24634',
    'dict': 'ab078671bb49f06228eadccd34f1bb501e157f7a047095ffb943ba81512c77d1',
    'pixtext': 'd622bb403165c17853bcb9050e6df97330617df7d22516840f2be719240a08ea',
    'fallback': 'bfe18b47612e58ff28b568f32b55e35fde4505d6137581bf11d2363e257e2ad4',
}
LEFT = [0.01, 0.05, 0.33, 0.38]
RIGHT = [0.62, 0.5, 1, 1]
EDITS = [{'text': '甲', 'box': LEFT}, {'text': '乙', 'box': RIGHT}]


def installed(*packages):
    return all(importlib.util.find_spec(name) for name in packages)


def local_ocr():
    return {k: str(Path(OCR) / v) for k, v in (
        ('det', 'det.onnx'), ('rec', 'rec.onnx'), ('dict', 'inference.yml')
    )}


def invoke(argument, **env):
    return subprocess.run(
        [sys.executable, '-EsBu', '-X', 'utf8', lettering.__file__, str(argument)],
        env={**os.environ, **env}, capture_output=True, text=True, check=False,
    )


class Proofreading(unittest.TestCase):
    def test_comparison_keeps_width_case_and_inner_spaces(self):
        lines = [{'text': s, 'score': 0.8} for s in ['é', 'Ａ', 'Test', 'a b', '丙']]
        expected = ' e\u0301 \r\n\nA\ntest\nab\n丙\n丁'
        self.assertEqual(lettering.differences(lines, expected), [1, 2, 3, 5])
        self.assertEqual(lettering.differences(lines, 'é'), [1, 2, 3, 4])
        self.assertEqual(lettering.differences([], '甲'), [0])
        self.assertEqual(lettering.differences(lines, None), [])

    def test_one_detection_cannot_pass_multiple_or_ambiguous_edits(self):
        seen = {'box': LEFT, 'text': '甲', 'score': 0.8}
        weak = {'box': RIGHT, 'text': '乙', 'score': 0.59}
        self.assertEqual(lettering.mismatches([seen, weak], EDITS), [1])
        self.assertEqual(lettering.mismatches([seen], EDITS[:1] * 2), [1])
        self.assertEqual(lettering.mismatches([seen, seen], EDITS), [0, 1])
        self.assertEqual(lettering.mismatches([{**seen, 'box': RIGHT}], EDITS), [0, 1])
        self.assertEqual(lettering.mismatches([{**weak, 'score': 0.95}, seen], EDITS), [])

    @unittest.skipUnless(installed('numpy', 'cv2', 'onnxruntime', 'PIL', 'yaml'), 'OCR environment')
    def test_ctc_repeated_characters_require_a_blank(self):
        import numpy as np
        from ocr_scan import decode_ctc

        probabilities = np.array([[0, 0.9], [0, 1], [1, 0], [0, 0.7]])
        text, score = decode_ctc(probabilities, ['', '人'])
        self.assertEqual(text, '人人')
        self.assertAlmostEqual(score, 0.8)


class Process(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def submit(self, image, spec, models, **fields):
        request = {
            'input': str(self.root / 'private-source.png'), 'output': str(self.root / 'out.png'),
            'report': str(self.root / 'scan.json'), 'width': image.width, 'height': image.height,
            'seed': 42, 'spec': spec, 'models': models, 'hashes': HASHES, **fields,
        }
        image.save(request['input'])
        path = self.root / 'request.json'
        path.write_text(json.dumps(request), encoding='utf8')
        result = invoke(path)
        self.assertNotIn(str(self.root), result.stdout + result.stderr)
        return result

    @unittest.skipUnless(installed('PIL'), 'Pillow')
    def test_reject_size_and_bad_weights_before_inference(self):
        from PIL import Image

        image = Image.new('RGB', (100, 120))
        spec = {'kind': 'ocr', 'expected': 'private-caption'}
        for opts, code in [({'width': 101}, 'SIZE'), ({}, 'OCR')]:
            with self.subTest(code=code):
                result = self.submit(image, spec, {'det': str(self.root / 'private-source.png')}, **opts)
                self.assertEqual(result.returncode, 1)
                self.assertNotIn('private-caption', result.stdout + result.stderr)
                self.assertEqual(json.loads(result.stdout.splitlines()[-1]), {'error': code})
                self.assertFalse((self.root / 'scan.json').exists())

    def test_explicit_primary_font_is_not_silently_skipped(self):
        import hashlib
        valid = self.root / 'asset'
        valid.write_bytes(b'trusted content')
        digest = hashlib.sha256(valid.read_bytes()).hexdigest()
        request = {
            'spec': {'kind': 'retype', 'verify': False},
            'models': {'pixtext': valid, 'fallback': valid, 'font': valid},
            'hashes': {'pixtext': digest, 'fallback': digest, 'font': HASHES['fallback']},
        }
        with self.assertRaisesRegex(lettering.Failure, '^FONT$'):
            lettering.checked_models(request)

    @unittest.skipUnless(OCR and FONT, 'Set PICREATION_OCR_DIR and PICREATION_OCR_FONT')
    def test_official_cpu_ocr_chinese_reading_order_and_alpha(self):
        from PIL import Image, ImageDraw, ImageFont

        image = Image.new('RGBA', (640, 320), 'white')
        draw = ImageDraw.Draw(image)
        font = ImageFont.truetype(FONT, 54)
        draw.text((44, 8), '欢迎光临', font=font, fill='black')
        draw.text((90, 108), 'PI CREATION 123', font=font, fill='black')
        image.paste((255, 255, 255, 0), (0, 208, 640, 320))
        draw.text((44, 208), '隐藏文字', font=font, fill=(0, 0, 0, 0))
        result = self.submit(image, {'kind': 'ocr', 'expected': '欢迎光临\nPI CREATION 124'}, local_ocr())
        self.assertEqual(result.returncode, 0, result.stdout)
        report = json.loads((self.root / 'scan.json').read_text(encoding='utf8'))
        self.assertEqual(report['mismatches'], [1])
        self.assertFalse(report['truncated'])
        self.assertEqual([line['text'] for line in report['lines']], ['欢迎光临', 'PI CREATION 123'])
        first, second = report['lines']
        self.assertGreater(first['score'], 0.6)
        self.assertLess(first['box'][3], second['box'][1])
        self.assertLess(first['box'][0], 44 / image.width)
        self.assertGreater(first['box'][2], 240 / image.width)
        with Image.open(self.root / 'out.png') as output:
            self.assertEqual(output.tobytes(), image.tobytes())

    @unittest.skipUnless(PIXTEXT, 'Set PICREATION_PIXTEXT_DIR on a compatible NVIDIA host')
    def test_release_meanflow_offline_without_ocr(self):
        from PIL import Image

        model = Path(PIXTEXT)
        models = {
            'pixtext': str(model / 'model.safetensors'),
            'fallback': str(model / 'fonts/GoNotoCJKCore-v7.0.ttf'),
        }
        image = Image.new('RGBA', (245, 179), (238, 230, 216, 173))
        spec = {'kind': 'retype', 'edits': EDITS, 'verify': False, 'repairs': 0}
        result = self.submit(image, spec, models)
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertEqual(json.loads((self.root / 'scan.json').read_text()), {'width': 245, 'height': 179})
        with Image.open(self.root / 'out.png') as output:
            self.assertEqual(output.getchannel('A').tobytes(), image.getchannel('A').tobytes())
            self.assertEqual(output.getpixel((120, 80)), image.getpixel((120, 80)))
            for box in [(4, 10, 79, 64), (160, 95, 242, 176)]:
                self.assertNotEqual(output.crop(box).tobytes(), image.crop(box).tobytes())


@unittest.skipUnless(installed('torch', 'numpy', 'cv2', 'PIL', 'safetensors', 'fontTools'), 'PixText environment')
class GroupInference(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import torch
        torch.set_num_threads(1)

    def test_sdpa_matches_published_interread_routing(self):
        import torch
        from meanflow import grouped_attention

        rng = torch.Generator().manual_seed(10)
        q, k, v = torch.randn((3, 1, 2, 8, 80), generator=rng)
        # main×2, item A, item B×2, glyph A, glyph B×2
        visible = [
            '11111000', '11111000', '11111100', '11111011',
            '11111011', '00100100', '00011011', '00011011',
        ]
        mask = torch.tensor([[c == '1' for c in row] for row in visible])
        logits = (q @ k.transpose(-2, -1)) / 80**0.5
        expected = logits.masked_fill(~mask, -torch.inf).softmax(-1) @ v
        torch.testing.assert_close(grouped_attention(q, k, v, 2, (1, 2)), expected)

    @unittest.skipUnless(FONT, 'Set PICREATION_OCR_FONT')
    def test_small_joint_model_masks_odd_sizes_and_protects_previous_pass(self):
        import numpy as np
        from PIL import Image
        import torch
        from meanflow import GroupJiT
        from pixtext import Editor

        pixels = np.random.default_rng(30).integers(0, 256, size=(79, 101, 4), dtype=np.uint8)
        image = Image.fromarray(pixels)
        with torch.random.fork_rng(devices=[]):
            torch.manual_seed(7)
            model = GroupJiT(heads=1, depth=1).eval()
        # The drawn boxes do not touch, but the 16-pixel aligned crops overlap.
        edits = [EDITS[0], {'text': '乙', 'box': [0.34, 0.12, 0.55, 0.34]}]
        editor = Editor({'fallback': FONT}, image.size, edits, model, None)
        left, right = (0, 0, 34, 33), (28, 1, 63, 34)
        spec = {'edits': edits, 'verify': False, 'repairs': 0}
        out, report = lettering.retype(image, spec, 42, editor, None)
        self.assertEqual(report, {})
        self.assertEqual(out.getchannel('A').tobytes(), image.getchannel('A').tobytes())
        mask = Image.new('L', image.size)
        for box in (left, right):
            mask.paste(255, box)
            self.assertNotEqual(out.crop(box).tobytes(), image.crop(box).tobytes())
        outside = np.asarray(mask) == 0
        self.assertTrue(np.array_equal(np.asarray(out)[outside], pixels[outside]))
        repaired = editor.edit(out, [1], 43, lettering.progress)
        self.assertEqual(out.crop(left).tobytes(), repaired.crop(left).tobytes())
        self.assertNotEqual(out.crop(right).tobytes(), repaired.crop(right).tobytes())

    @unittest.skipUnless(OCR and FONT, 'Set PICREATION_OCR_DIR and PICREATION_OCR_FONT')
    def test_unverifiable_transparent_edits_exhaust_only_allowed_passes(self):
        from PIL import Image
        import torch
        from meanflow import GroupJiT
        from ocr_scan import Scanner
        from pixtext import Editor

        image = Image.new('RGBA', (128, 80), (255, 255, 255, 0))
        with torch.random.fork_rng(devices=[]):
            torch.manual_seed(31)
            model = GroupJiT(heads=1, depth=1).eval()
        editor = Editor({'fallback': FONT}, image.size, EDITS, model, None)
        spec = {'edits': EDITS, 'verify': True, 'repairs': 2}
        _, report = lettering.retype(image, spec, 50, editor, Scanner(local_ocr()))
        self.assertEqual(report['lines'], [])
        self.assertEqual(report['passes'], 3)
        self.assertEqual(report['mismatches'], [0, 1])


if __name__ == '__main__':
    unittest.main()
