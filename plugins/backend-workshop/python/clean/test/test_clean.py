"""Run with the clean environment. Never fetch models for tests."""

import json
import os
import shutil
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from clips import frames
from inference import inspect, render

ROOT = Path(__file__).resolve().parents[2]
FFMPEG = os.environ.get('PICREATION_CLEAN_FFMPEG') or shutil.which('ffmpeg')
MODELS = os.environ.get('PICREATION_CLEAN_MODELS')
PARTS = json.loads(sys.argv.pop(1)) if __name__ == '__main__' and len(sys.argv) > 1 and sys.argv[1].startswith('[') else []
W, H = 160, 96
RATE = 24000 / 1001


class Clean(unittest.TestCase):
    def setUp(self):
        scratch = TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.dir = Path(scratch.name)
        (self.dir / 'out').mkdir()
        self.mask = self.dir / 'mask.png'
        image = Image.new('RGBA', (W, H), (255, 255, 255, 0))
        image.putpixel((73, 29), (255, 255, 255, 255))
        image.putpixel((20, 6), (127, 127, 127, 255))
        image.save(self.mask)

    def video(self, name, data, rate='24000/1001', audio=False):
        path = self.dir / name
        n, h, w, _ = data.shape
        sound = ['-f', 'lavfi', '-i', f'anoisesrc=seed=13:duration={n / RATE}', '-c:a', 'libopus'] if audio else []
        subprocess.run([FFMPEG, '-v', 'error', '-nostdin', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{w}x{h}',
                        '-framerate', rate, '-i', '-', *sound, '-threads', '1', '-c:v', 'libvpx-vp9', '-lossless', '1',
                        '-pix_fmt', 'yuv420p', str(path)], input=data.tobytes(), check=True)
        return str(path)

    def request(self, count=17, size=(W, H), audio=False):
        w, h = size
        data = np.empty((count, h, w, 3), dtype=np.uint8)
        for i in range(count):
            data[i] = 16 + 4 * i
        if audio:
            data[:, 32:64, 64:96] = 255
        name = f'clip-{count}-{w}.webm'
        return dict(kind='clean', spec=dict(kind='clean', grow=0, window=10, scale=1),
                    media=[self.video(name, data, audio=audio), str(self.mask)], width=w, height=h,
                    fps=RATE, duration=count / RATE, ffmpeg=FFMPEG, device='cpu', seed=0,
                    files={}, hashes={}, check=True, dir=str(self.dir / 'out'))

    def cli(self, p):
        job = self.dir / 'job.json'
        job.write_text(json.dumps(p), encoding='utf-8')
        result = subprocess.run([sys.executable, '-IBu', str(ROOT / 'worker.py'), str(job)], capture_output=True,
                                env={**os.environ, 'OMP_NUM_THREADS': '2', 'MKL_NUM_THREADS': '2'}, timeout=145)
        self.assertNotIn(str(self.dir).encode(), result.stdout + result.stderr)
        return result.returncode

    def test_overlapping_windows_use_original_neighbors_and_touch_only_the_grown_source_pixels(self):
        p = self.request()
        p['spec'].update(grow=2, scale=.1)
        inspect(p)
        original = list(frames(p, p['media'][0]))

        def temporal_fill(rgb, masks, span, advance):
            self.assertLessEqual(len(rgb), 10)
            for i in range(span.start, span.stop):
                before = int(rgb[max(0, i - 1), 0, 0, 0])
                after = int(rgb[min(len(rgb) - 1, i + 1), 0, 0, 0])
                yield np.full_like(rgb[i], 255 - before - after) if masks[i].any() else rgb[i]

        y, x = np.ogrid[:H, :W]
        region = abs(x - 73) + abs(y - 29) <= 2
        for i, (actual, source) in enumerate(zip(render(p, temporal_fill), original, strict=True)):
            expected = source.copy()
            before, after = original[max(i - 1, 0)], original[min(i + 1, 16)]
            expected[region] = 255 - int(before[0, 0, 0]) - int(after[0, 0, 0])
            np.testing.assert_array_equal(actual, expected)

    def test_moving_mask_can_start_after_an_empty_window_and_end_on_a_single_tail_frame(self):
        p = self.request()
        masks = np.zeros((17, H, W, 3), dtype=np.uint8)
        for i in range(10, 17):
            masks[i, 8:20, 2 * i:2 * i + 10] = 255
        p['media'][1] = self.video('moving.webm', masks)
        inspect(p)
        result = render(p, lambda rgb, cut, span, advance: np.where(cut[span, ..., None], 255 - rgb[span], rgb[span]))
        for original, mask, output in zip(frames(p, p['media'][0]), masks, result, strict=True):
            np.testing.assert_array_equal(output, np.where(mask > 0, 255 - original, original))

    def test_worker_checks_actual_source_and_mask_geometry_before_loading_any_model(self):
        p = self.request(3)
        self.assertEqual(self.cli(p), 0)
        self.assertEqual(self.cli({**p, 'width': W + 2}), 3)
        self.assertEqual(self.cli({**p, 'media': [p['media'][1], p['media'][0]]}), 2)
        tiny = self.dir / 'tiny.png'
        Image.new('L', (W - 1, H)).save(tiny)
        blank = self.dir / 'black.png'
        Image.new('L', (W, H)).save(blank)
        data = np.zeros((3, H, W, 3), dtype=np.uint8)
        for mask, code in [(tiny, 22), (blank, 21), (self.video('short.webm', data[:2]), 22),
                           (self.video('wrong-rate.webm', data, rate='25'), 22)]:
            with self.subTest(mask=mask), self.assertRaises(SystemExit) as raised:
                inspect({**p, 'media': [p['media'][0], str(mask)]})
            self.assertEqual(raised.exception.code, code)
        self.assertEqual(self.cli(self.request(1)), 20)

    def test_capacity_check_refuses_a_large_correlation_volume_without_silently_rescaling(self):
        p = self.request(2, (1280, 720))
        image = Image.new('L', (1280, 720))
        image.putpixel((512, 512), 255)
        image.save(self.mask)
        with patch('psutil.virtual_memory', return_value=SimpleNamespace(available=2 * 2**30)):
            with self.assertRaises(SystemExit) as raised:
                inspect(p)
            self.assertEqual(raised.exception.code, 6)
            p['spec']['scale'] = .25
            inspect(p)
            restored = list(render(p, lambda rgb, cut, span, advance: 255 - rgb[span]))
        self.assertEqual(restored[0].shape, (720, 1280, 3))
        self.assertGreater(restored[0][512, 512, 0], 200)

    @unittest.skipUnless(MODELS and PARTS, 'Opt in with the managed interpreter and approved ProPainter downloads')
    def test_official_release_removes_the_mark_and_preserves_the_original_clock_and_audio(self):
        p = self.request(3, audio=True)
        image = Image.new('L', (W, H))
        image.paste(255, (60, 28, 100, 68))
        image.save(self.mask)
        p.update(check=False, files={part['key']: str(Path(MODELS, part['file']).resolve()) for part in PARTS},
                 hashes={part['key']: part['sha256'] for part in PARTS})
        self.assertEqual(self.cli(p), 0)
        report = json.loads((self.dir / 'report.json').read_text('utf-8'))
        item, = report['outputs']
        self.assertEqual((item['width'], item['height']), (W, H))
        self.assertAlmostEqual(item['fps'], RATE, places=3)
        self.assertAlmostEqual(item['duration'], 3 / RATE, places=4)
        path = str(Path(p['dir'], item['file']))
        for frame, source in zip(frames(p, path), frames(p, p['media'][0]), strict=True):
            self.assertLess(frame[48, 80].mean(), 200)
            self.assertLess(abs(frame[4, 4].mean() - source[4, 4].mean()), 5)
        audio = subprocess.check_output([FFMPEG, '-v', 'error', '-i', path, '-map', '0:a', '-f', 's16le', '-'])
        self.assertGreater(np.abs(np.frombuffer(audio, dtype='<i2')).max(), 500)


if __name__ == '__main__':
    unittest.main()
