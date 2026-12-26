"""Run in the pins environment; PINS_MODELS opts in to a local CPU/FFmpeg run."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from overlay import composite, texture


class Clip(unittest.TestCase):
    @unittest.skipUnless(os.environ.get('PINS_MODELS'), 'Set PINS_MODELS to the installed BootsTAPIR folder')
    def test_a_moving_stamp_disappears_under_cover_and_returns_after_the_window_boundary(self):
        models = Path(os.environ['PINS_MODELS']).resolve()
        ffmpeg = shutil.which('ffmpeg')
        self.assertIsNotNone(ffmpeg)
        rng = np.random.default_rng(42)
        scene = rng.integers(20, 65, (256, 256, 3), dtype=np.uint8)
        tile = rng.integers(30, 235, (64, 64, 3), dtype=np.uint8)
        tile[22:42, 22:42] = [25, 210, 250]
        tile[26:38, 26:38] = [20, 20, 125]
        frames = np.repeat(scene[None], 25, axis=0)
        for i, frame in enumerate(frames):
            x = 64 + 5 * i
            frame[64:128, x - 32:x + 32] = tile
            if 17 <= i <= 21:
                frame[40:152, 100:220] = 90

        with TemporaryDirectory() as temp:
            root = Path(temp)
            out = root / 'out'
            out.mkdir()
            video, image = root / 'clip.mp4', root / 'stamp.png'
            Image.new('RGBA', (12, 12), (255, 0, 0, 255)).save(image)
            subprocess.run([ffmpeg, '-v', 'error', '-f', 'rawvideo', '-video_size', '256x256', '-pix_fmt', 'rgb24',
                            '-framerate', '25/2', '-i', 'pipe:0', '-f', 'lavfi', '-i', 'sine=frequency=640:duration=2',
                            '-threads', '1', '-c:v', 'libx264', '-crf', '12', '-pix_fmt', 'yuv420p', '-c:a', 'aac', video],
                           input=frames.tobytes(), check=True)
            spec = {'kind': 'pins', 'mode': 'stamp', 'size': 0.08, 'opacity': 1, 'points': [{'x': 0.25, 'y': 0.375}]}
            request = {
                'kind': 'pins', 'spec': spec, 'device': 'cpu', 'check': False, 'ffmpeg': ffmpeg, 'seed': 0,
                'media': [str(video), str(image)], 'width': 256, 'height': 256, 'fps': 12.5, 'duration': 2, 'dir': str(out),
                'files': {'tapnet': str(models / 'tapnet.zip'), 'weights': str(models / 'bootstapir_checkpoint_v2.pt')},
                'hashes': {'tapnet': 'f101e3804644c5db448554f532d8dda44cae162f64568420b01070012179dbe5',
                           'weights': '8493c7a69e02c85b9382fbb3c7b8b539b36bc08ede744b9e99feb739a0129f4b'},
            }
            job = root / 'request.json'
            job.write_text(json.dumps(request), encoding='utf-8')
            worker = Path(__file__).resolve().parents[2] / 'worker.py'
            subprocess.run([sys.executable, '-I', '-B', '-u', worker, job], check=True)
            report = json.loads((root / 'report.json').read_text('utf-8'))
            output, = report['outputs']
            self.assertEqual((output['fps'], output['duration']), (12.5, 2))
            pins = report['studioData']['pinFrames']
            self.assertEqual(len(pins), 25)
            self.assertEqual(pins[0], [[0.25, 0.375, True]])
            result = out / output['file']
            pixels = subprocess.check_output([ffmpeg, '-v', 'error', '-i', result, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'])
            painted = np.frombuffer(pixels, np.uint8).reshape(25, 256, 256, 3)
            for i in (0, 8, 16, 24):
                x, y, visible = pins[i][0]
                self.assertTrue(visible, (i, pins[i]))
                self.assertAlmostEqual(x * 256, 64 + 5 * i, delta=6)
                self.assertAlmostEqual(y * 256, 96, delta=6)
                self.assertGreater(painted[i, 96, 64 + 5 * i, 0], 195)
            for i in (19, 20):
                self.assertFalse(pins[i][0][2])
                self.assertLess(painted[i, :, :, 0].max(), 145)
            sound = subprocess.check_output([ffmpeg, '-v', 'error', '-i', result, '-map', '0:a:0', '-f', 's16le', '-'])
            self.assertGreater(np.abs(np.frombuffer(sound, '<i2')).max(), 1000)


class Projection(unittest.TestCase):
    def test_a_clipped_stamp_preserves_scale_and_blends_premultiplied_alpha_without_a_green_halo(self):
        image = Image.new('RGBA', (4, 2), (255, 0, 0, 255))
        image.paste((0, 255, 0, 0), (2, 0, 4, 2))
        frame = np.full((64, 64, 3), (0, 0, 255), dtype=np.uint8)
        painted = composite(frame, [[0.125, 0.5, True]], {'mode': 'stamp', 'size': 0.5}, texture(image, 0.5))
        np.testing.assert_array_equal(painted[32, 0], [128, 0, 127])
        self.assertTrue(0 < painted[32, 7, 0] < 128)
        self.assertEqual(painted[:, :, 1].max(), 0)
        np.testing.assert_array_equal(painted[32, 14], [0, 0, 255])
        np.testing.assert_array_equal(painted[23, 0], [0, 0, 255])

    def test_a_trapezoid_foreshortens_the_far_half_and_leaves_pixels_outside_its_edges_alone(self):
        image = Image.new('RGBA', (40, 40), 'red')
        image.paste((0, 255, 0, 255), (20, 0, 40, 20))
        image.paste((0, 0, 255, 128), (0, 20, 40, 40))
        frame = np.zeros((100, 100, 3), dtype=np.uint8)
        pins = [[0.3, 0.1, True], [0.7, 0.1, True], [0.9, 0.9, True], [0.1, 0.9, True]]
        painted = composite(frame, pins, {'mode': 'surface'}, texture(image, 1))
        np.testing.assert_array_equal(painted[20, 35], [255, 0, 0])
        np.testing.assert_array_equal(painted[20, 65], [0, 255, 0])
        np.testing.assert_array_equal(painted[42, 40], [0, 0, 128])
        np.testing.assert_array_equal(painted[20, 20], [0, 0, 0])

    def test_losing_any_corner_or_folding_the_surface_hides_the_whole_decal(self):
        a, b, c, d = [[0.2, 0.2, True], [0.8, 0.2, True], [0.8, 0.8, True], [0.2, 0.8, True]]
        sticker = texture(Image.new('RGBA', (2, 2), 'white'), 1)
        for pins in ([a, b, [0.8, 0.8, False], d], [a, c, b, d], [d, c, b, a], [a, b, b, d], [a, b, [0.3, 0.3, True], d]):
            with self.subTest(pins=pins):
                frame = np.zeros((64, 64, 3), dtype=np.uint8)
                self.assertFalse(composite(frame, pins, {'mode': 'surface'}, sticker).any())

    def test_frame_major_paths_hide_occlusion_uncertainty_and_off_screen_predictions_before_clamping(self):
        import torch
        from tracking import pin_frames

        tracks = torch.tensor([[[64, 128], [260, 100], [200, -1]], [[128, 64], [64, 192], [200, 64]]])
        occlusion = torch.tensor([[-4., -4., -4.], [4., -4., -0.4]])
        distance = torch.tensor([[-4., -4., -4.], [-4., 4., -0.4]])
        rows = pin_frames(tracks, occlusion, distance)
        self.assertEqual(rows[0], [[0.25, 0.5, True], [0.5, 0.25, False]])
        self.assertEqual(rows[1], [[1, 0.390625, False], [0.25, 0.75, False]])
        self.assertEqual(rows[2], [[0.78125, 0, False], [0.78125, 0.25, False]])
        frame = np.zeros((64, 64, 3), dtype=np.uint8)
        markers = composite(frame, rows[0], {'mode': 'points', 'opacity': 1})
        self.assertTrue(markers[32, 16].any())
        self.assertFalse(markers[16, 32].any())
        stamp = texture(Image.new('RGBA', (4, 4), 'red'), 1)
        self.assertFalse(composite(np.zeros_like(frame), rows[1][:1], {'mode': 'stamp', 'size': 1}, stamp).any())


if __name__ == '__main__':
    unittest.main()
