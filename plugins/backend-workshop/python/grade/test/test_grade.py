"""Run with the grade environment. PICREATION_NLUT optionally names the official local checkpoint."""

import base64
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))


# Build an independent .cube fixture in file order, not with the model's tensor reshaping.
def cube(channels):
    levels = [round(i * 65535 / 16) for i in range(17)]
    data = b''.join(struct.pack('<3H', *channels(r, g, b)) for b in levels for g in levels for r in levels)
    return base64.b64encode(data).decode('ascii')


ROTATE = cube(lambda r, g, b: (g, b, r))
FFMPEG = shutil.which('ffmpeg')
WEIGHTS = os.environ.get('PICREATION_NLUT')


class GradeTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / 'source.png'
        self.out = self.root / 'output'
        self.out.mkdir()
        self.p = {'kind': 'grade', 'check': False, 'device': 'cpu', 'seed': 0, 'media': [str(self.source)],
                  'width': 256, 'height': 1, 'ffmpeg': '', 'files': {}, 'hashes': {}, 'dir': str(self.out),
                  'spec': {'kind': 'grade', 'strength': 1, 'lut': ROTATE}}
        ramp = np.arange(256, dtype=np.uint8)
        self.pixels = np.stack([ramp, 255 - ramp, ramp // 2, ramp], axis=-1)[None]
        Image.fromarray(self.pixels).save(self.source)

    def worker(self, error=0):
        job = self.root / 'request.json'
        job.write_text(json.dumps(self.p), encoding='utf-8')
        result = subprocess.run([sys.executable, '-I', '-B', '-u', ROOT / 'worker.py', job], capture_output=True)
        self.assertEqual(result.returncode, error, result.stdout)
        report = self.root / 'report.json'
        if error:
            self.assertFalse(report.exists())
            return
        data = json.loads(report.read_text('utf-8'))
        report.unlink()
        return data

    def image(self, data):
        with Image.open(self.out / data['outputs'][0]['file']) as result:
            return np.asarray(result)

    def test_identity_preserves_every_channel_value_and_transparency(self):
        self.p['spec']['lut'] = cube(lambda r, g, b: (r, g, b))
        np.testing.assert_array_equal(self.image(self.worker()), self.pixels)

    def test_reuse_blends_in_srgb_without_baking_strength_into_the_table(self):
        self.p['spec']['strength'] = 0.25
        report = self.worker()
        self.assertEqual(report['studioData']['lut'], ROTATE)
        result = self.image(report)
        expected = self.pixels * 0.75 + self.pixels[:, :, [1, 2, 0, 3]] * 0.25
        np.testing.assert_allclose(result, expected, atol=0.6)
        np.testing.assert_array_equal(result[:, :, 3], self.pixels[:, :, 3])

    def test_rejects_a_truncated_saved_table_before_rendering(self):
        self.p['check'] = True
        self.p['spec']['lut'] = ROTATE[:-4]
        self.worker(error=4)

    @unittest.skipUnless(FFMPEG, 'requires FFmpeg with VP9 and Opus')
    def test_same_grade_across_fractional_rate_video_preserves_alpha_and_sound(self):
        from clips import frames

        clip = self.root / 'source.webm'
        # Feed YUVA directly: FFmpeg's automatic RGBA conversion can change 150 to 151.
        def frame(y, u, v, a):
            return bytes([y]) * 4096 + bytes([u]) * 1024 + bytes([v]) * 1024 + bytes([a]) * 4096

        video = frame(84, 94, 216, 55) + frame(131, 71, 50, 150) + frame(84, 94, 216, 255)
        subprocess.run([FFMPEG, '-v', 'error', '-f', 'rawvideo', '-s', '64x64', '-pix_fmt', 'yuva420p',
                        '-framerate', '24000/1001', '-i', 'pipe:0', '-f', 'lavfi', '-i', 'sine=d=0.125125',
                        '-c:a', 'libopus', '-c:v', 'libvpx-vp9', '-lossless', '1', '-pix_fmt', 'yuva420p',
                        '-auto-alt-ref', '0', '-threads', '1', clip], input=video, check=True)
        self.p.update(media=[str(clip)], width=64, height=64, fps=24000/1001, duration=3*1001/24000, ffmpeg=FFMPEG)
        report = self.worker()['outputs'][0]
        self.assertAlmostEqual(report['fps'], 24000/1001, places=4)
        self.assertAlmostEqual(report['duration'], 3*1001/24000, places=5)
        path = str(self.out / report['file'])
        result = np.stack(list(frames(self.p, path, alpha=True)))
        np.testing.assert_allclose(result[:, 32, 32, :3], [[20, 10, 220], [220, 20, 10], [20, 10, 220]], atol=8)
        alpha = np.array([55, 150, 255], dtype=np.uint8)[:, None, None]
        np.testing.assert_array_equal(result[:, :, :, 3], np.broadcast_to(alpha, (3, 64, 64)))
        pcm = subprocess.check_output([FFMPEG, '-v', 'error', '-i', path, '-map', '0:a:0', '-f', 's16le', '-'])
        self.assertGreater(np.abs(np.frombuffer(pcm, '<i2')).mean(), 500)

    @unittest.skipUnless(WEIGHTS, 'set PICREATION_NLUT to the verified local 336999_style_lut.pth')
    def test_fitted_table_warms_a_neutral_scene_and_replays_pixel_for_pixel(self):
        reference = self.root / 'warm.png'
        y, x = np.indices((64, 64))
        tone = (48 + (x * 2 + y + (x // 8 + y // 8) % 2 * 38) % 145).astype(np.uint8)
        neutral = np.stack([tone] * 3, axis=-1)
        Image.fromarray(neutral).save(self.source)
        Image.fromarray(np.stack([tone + 50, tone, tone - 40], axis=-1)).save(reference)
        self.p.update(width=64, height=64, files={'nlut': WEIGHTS},
                      hashes={'nlut': 'b8c9bbb765e00ea047399cd0c21b557cc7c839042ff92024777b284e5515c828'})
        del self.p['spec']['lut']
        self.p['media'].append(str(reference))
        result = self.worker()
        pixels = self.image(result)
        self.assertGreater(pixels[:, :, 0].mean() - pixels[:, :, 2].mean(), 15)
        self.assertGreater(pixels[:, :, 1].std(), 15)
        self.p['spec']['lut'] = result['studioData']['lut']
        self.p['media'].pop()
        self.p['files'].clear()
        np.testing.assert_array_equal(self.image(self.worker()), pixels)


if __name__ == '__main__':
    unittest.main()
