"""Run in the plugin's frozen CPU environment. No Hub access or licensed weights."""
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

from PIL import Image
import torch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from efficient import detector, predict, tokenize
from segment import extract, picture, preprocess


class Selection(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def test_both_modalities_affect_the_native_detector(self):
        # Real EV-M layers, seeded untrained parameters, reduced spatial grid for CPU tests.
        torch.manual_seed(9)
        model = detector()
        pixels = torch.rand(1, 3, 112, 112)
        # Without a checkpoint, unit-variance BatchNorm defaults wash the image
        # signal out over B1's many convolutions. Calibrate on the two test images.
        student = model.vision_encoder.backbone.train()
        for module in student.modules():
            if isinstance(module, torch.nn.BatchNorm2d):
                module.momentum = 1.0
        with torch.no_grad():
            student(torch.cat((pixels, -pixels)))
        model.eval()
        tokens = tokenize('red bicycle')
        scores, masks = predict(model, pixels, tokens)
        other_scores, _ = predict(model, pixels, tokenize('golden vase'))
        _, other_masks = predict(model, -pixels, tokens)
        self.assertTrue(torch.isfinite(masks).all())
        self.assertTrue((scores - other_scores).abs().max() > 0.00001)
        self.assertTrue((masks - other_masks).abs().max() > 0.00001)

    def test_context_overflow_never_drops_the_last_word(self):
        with self.assertRaises(SystemExit) as raised:
            tokenize('red ' * 14 + 'bicycle')
        self.assertEqual(raised.exception.code, 5)

    def test_visible_top_matches_have_aligned_alpha_masks_and_boxes(self):
        image = Image.new('RGBA', (96, 64), (0, 0, 255, 0))
        image.paste((255, 0, 0, 128), (48, 0, 96, 64))
        image.paste((0, 255, 0, 255), (0, 32, 48, 64))
        raw = torch.full((5, 32, 48), -3.0)
        raw[0, 16:, :24] = 3  # green
        raw[1, :, 24:] = 3  # red
        raw[2, :16, :24] = 3  # fully transparent
        raw[3, :, :] = 3  # below both selected hits
        scores = torch.tensor([0.75, 0.875, 0.99, 0.65, 0.97])
        result = extract(image, self.root, scores, raw, 0.5, 2)
        self.assertEqual(result['instances'], [
            {'score': 0.75, 'box': [0, 0.5, 0.5, 1]},
            {'score': 0.875, 'box': [0.5, 0, 1, 1]},
        ])
        with Image.open(self.root / 'preview.png') as preview:
            self.assertEqual(preview.getpixel((2, 2)), (0, 0, 0, 0))
            self.assertEqual(preview.getpixel((48, 16)), (255, 0, 0, 128))
            self.assertEqual(preview.getpixel((0, 63)), (0, 255, 0, 255))
        for rank, box in [(1, (48, 0, 96, 64)), (2, (0, 32, 48, 64))]:
            with Image.open(self.root / f'layer-{rank}.png') as layer, Image.open(self.root / f'mask-{rank}.png') as mask:
                self.assertEqual((layer.mode, mask.mode), ('RGBA', 'L'))
                self.assertEqual(layer.size, image.size)
                self.assertEqual(mask.size, image.size)
                self.assertEqual(layer.getbbox(), box)
                self.assertEqual(mask.getbbox(), box)
                self.assertEqual(mask.getextrema(), (0, 255))
                self.assertEqual(mask.tobytes(), layer.getchannel('A').point(lambda a: 255 if a else 0).tobytes())

    def test_threshold_excludes_ties_and_leaves_no_empty_layer(self):
        with self.assertRaises(SystemExit) as raised:
            extract(Image.new('RGBA', (64, 64), 'green'), self.root, torch.tensor([0.5]), torch.ones(1, 4, 4), 0.5, 1)
        self.assertEqual(raised.exception.code, 6)
        self.assertFalse(list(self.root.iterdir()))

    def test_exif_orientation_and_hidden_rgb_are_respected_before_encoding(self):
        image = Image.new('RGBA', (64, 72), (255, 0, 0, 0))
        exif = Image.Exif()
        exif[274] = 6
        image.save(self.root / 'turned.png', exif=exif)
        visible = picture(self.root / 'turned.png')
        self.assertEqual(visible.size, (72, 64))
        self.assertTrue((preprocess(visible) == 1).all())


if __name__ == '__main__':
    torch.set_num_threads(2)
    unittest.main()
