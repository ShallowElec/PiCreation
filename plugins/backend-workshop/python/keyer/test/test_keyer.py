"""Set PICREATION_CORRIDORKEY and PICREATION_CORRIDORKEY_DATA to the installed model and data folders for the CUDA test."""

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

import cv2
import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from clips import encoder, frames, probe
from keyer import inference

TOOL = Path(__file__).resolve().parents[1]


class Keyer(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.out = self.root / 'out'
        self.out.mkdir()
        self.ffmpeg = shutil.which('ffmpeg')
        self.source = self.clip('plate')
        self.mask = str(self.root / 'hint.png')
        hint = Image.new('L', (256, 256), 0)
        hint.paste(255, (64, 32, 192, 224))
        hint.save(self.mask)
        self.job = dict(kind='keyer', spec=dict(kind='keyer', hint='none', lowMemory=True), media=[self.source],
                        width=256, height=256, fps=24000 / 1001, duration=4 * 1001 / 24000, seed=0,
                        ffmpeg=self.ffmpeg, dir=str(self.out), device='cuda', files={}, hashes={}, check=True)

    def clip(self, name, rate='24000/1001', duration='0.16'):
        path = str(self.root / f'{name}.mp4')
        video = f'color=0x00FF00:s=256x256:r={rate}:d={duration},drawbox=64:32:128:192:red:t=fill'
        subprocess.run([self.ffmpeg, '-v', 'error', '-f', 'lavfi', '-i', video, '-f', 'lavfi', '-i',
                        'sine=frequency=330:duration=0.2', '-c:v', 'mpeg4', '-c:a', 'aac', path], check=True)
        return path

    def worker(self, mode, guide=None, expected=0):
        self.job['media'] = [self.source] + ([guide] if guide else [])
        self.job['spec']['hint'] = mode
        request = self.root / 'request.json'
        request.write_text(json.dumps(self.job), encoding='utf-8')
        result = subprocess.run([sys.executable, '-I', '-B', '-u', TOOL.parent / 'worker.py', request], capture_output=True)
        self.assertEqual(result.returncode, expected)
        self.assertNotIn(str(self.root).encode(), result.stdout + result.stderr)

    def test_preflight_checks_the_hint_clock_and_dimensions_before_loading_a_model(self):
        self.worker('none')
        self.worker('image', self.mask)
        self.worker('video', self.source)
        self.worker('none', self.mask, 4)
        self.worker('video', self.clip('other-rate', rate='24'), 3)
        self.worker('video', self.clip('short', duration='0.12'), 3)
        Image.new('L', (256, 255)).save(self.mask)
        self.worker('image', self.mask, 3)

    def test_first_frame_keeps_soft_coverage_and_uses_luma_for_fully_opaque_drawings(self):
        for alpha, expected in [(75, 75), (255, 124)]:
            Image.new('RGBA', (256, 256), (124, 124, 124, alpha)).save(self.mask)
            hint = inference.first_hint(self.mask, (256, 256))
            self.assertEqual(hint.getpixel((0, 0)), expected)

    def check_outputs(self, outputs):
        self.assertEqual(len(outputs), 3)
        cutout, matte, foreground = [str(self.out / item['file']) for item in outputs]
        for path in (cutout, matte, foreground):
            w, h, fps, count = probe(self.job, path)
            self.assertEqual((w, h, count), (256, 256, 4))
            self.assertAlmostEqual(fps, self.job['fps'], places=3)
        audio = subprocess.check_output([self.ffmpeg, '-v', 'error', '-i', cutout, '-map', '0:a:0', '-f', 's16le', '-'])
        self.assertGreater(np.abs(np.frombuffer(audio, dtype='<i2')).max(), 200)
        rgba = np.stack(list(frames(self.job, cutout, alpha=True)))
        gray = np.stack(list(frames(self.job, matte)))
        self.assertLess(np.abs(rgba[..., 3:4].astype(int) - gray).mean(), 3)
        return rgba, np.stack(list(frames(self.job, foreground)))

    def test_native_bgra_and_bgr_passes_keep_straight_color_alpha_timing_and_sound(self):
        cap = inference.ClipCapture(self.job, 'plate', None, 'plate')
        self.addCleanup(cap.release)
        names = ['cutout.webm', 'matte.webm', 'rgb.webm']
        with encoder(self.job, names, cap.get(cv2.CAP_PROP_FPS), self.source) as sink:
            track = inference.track_writer(sink)
            rgba, rgb = [track(None, None, None, None, channels=c, color_trc='iec61966-2-1') for c in (4, 3)]
            for opacity in (0, 64, 128, 255):
                ok, bgr = cap.read()
                self.assertTrue(ok)
                rgb.write_many(bgr[None].astype(np.uint16) * 257)
                cutout = np.full((1, 256, 256, 4), (65535, 0, 0, opacity * 257), dtype=np.uint16)
                rgba.write_many(cutout)
            rgb.release()
            rgba.release()
        transparent, foreground = self.check_outputs(sink.outputs)
        self.assertEqual(transparent[:, 128, 128, 3].tolist(), [0, 64, 128, 255])
        self.assertGreater(transparent[1, 128, 128, 2], 240)
        self.assertGreater(foreground[1, 128, 128, 0], 240)
        self.assertGreater(foreground[1, 8, 8, 1], 240)

    @unittest.skipUnless(os.environ.get('PICREATION_CORRIDORKEY'), 'requires a licensed local release and CUDA')
    def test_licensed_release_keys_a_green_plate_in_low_memory_mode(self):
        models = Path(os.environ['PICREATION_CORRIDORKEY'])
        data = Path(os.environ.get('PICREATION_CORRIDORKEY_DATA', models))
        release = json.loads((TOOL / 'release.json').read_text('utf-8'))
        for key, asset in release['artifacts'].items():
            path = (data if asset.get('data') else models) / asset['file']
            with path.open('rb') as stream:
                self.assertEqual(hashlib.file_digest(stream, 'sha256').hexdigest(), asset['sha256'])
            self.job['files'][key] = str(path)
            self.job['hashes'][key] = asset['sha256']
        for key, asset in release['radio'].items():
            self.job['files'][key] = str(data / 'cradio' / key)
            self.job['hashes'][key] = asset['sha256']
        self.job['check'] = False
        self.worker('image', self.mask)
        report = json.loads((self.root / 'report.json').read_text('utf-8'))
        cutout, _ = self.check_outputs(report['outputs'])
        self.assertGreater(cutout[0, 128, 128, 3], cutout[0, 8, 8, 3])


if __name__ == '__main__':
    unittest.main()
