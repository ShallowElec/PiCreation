"""Run in the matte environment. PICREATION_MATANYONE2 opts into a locally licensed release."""

import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from zipfile import ZipFile

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import worker
from clips import encode, frames, probe
from matte.inference import backdrop, composite, export, guidance

FFMPEG = shutil.which('ffmpeg')
RELEASE = os.environ.get('PICREATION_MATANYONE2')


def edge():
    # A red subject filmed over green, with one partially covered column.
    rgb = np.empty((64, 128, 3), np.uint8)
    rgb[:, :64] = (255, 0, 0)
    rgb[:, 64] = (128, 127, 0)
    rgb[:, 65:] = (0, 255, 0)
    return rgb, rgb[:, :, 0] / np.float32(255)


class Layers(unittest.TestCase):
    def test_hair_stays_red_without_the_old_green_or_a_second_alpha_multiplication(self):
        rgb, alpha = edge()
        rgba, gray, foreground = composite(rgb, alpha, None)
        self.assertEqual(gray[0, 64].tolist(), [128] * 3)
        self.assertEqual(rgba[0, 64, 3], 128)
        self.assertEqual(rgba[0, 85, 3], 0)
        np.testing.assert_array_equal(rgba[:, :, :3], foreground)
        np.testing.assert_allclose(foreground[0, 64], (255, 0, 0), atol=2)
        blue = Image.new('RGB', (128, 64), '#0000ff')
        over, _, _ = composite(rgb, alpha, blue)
        np.testing.assert_allclose(over[0, 64], (128, 0, 127), atol=2)
        self.assertEqual(over[0, 0].tolist(), [255, 0, 0])
        self.assertEqual(over[0, 85].tolist(), [0, 0, 255])

    def test_transparent_mask_uses_alpha_but_opaque_rgba_uses_luminance(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'mask'
            image = Image.new('RGBA', (3, 1), 'black')
            image.putalpha(Image.frombytes('L', image.size, bytes((0, 127, 128))))
            image.save(path, 'PNG')
            self.assertEqual(guidance({}, path, image.size).tolist(), [[0, 0, 255]])
            image.putalpha(255)
            image.putpixel((0, 0), (255, 255, 255, 255))
            image.save(path, 'PNG')
            self.assertEqual(guidance({}, path, image.size).tolist(), [[255, 0, 0]])

    def test_background_is_center_cropped_and_transparency_reveals_the_selected_color(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'wide.png'
            image = Image.new('RGBA', (12, 4), 'yellow')
            image.paste((0, 0, 255, 255), (4, 0, 8, 4))
            image.putpixel((5, 2), (0, 0, 0, 0))
            image.save(path)
            painted = backdrop({'background': 'image', 'color': '#123456'}, (4, 4), path)
            self.assertEqual(painted.getpixel((0, 0)), (0, 0, 255))
            self.assertEqual(painted.getpixel((1, 2)), (18, 52, 86))


@unittest.skipUnless(FFMPEG, 'Requires FFmpeg with libvpx and Opus')
class Video(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.out = self.root / 'made'
        self.out.mkdir()
        self.job = dict(kind='matte', check=True, spec=dict(kind='matte', background='transparent', color='#ffffff'),
                        media=[], files={}, hashes={}, dir=str(self.out), ffmpeg=FFMPEG, seed=0, device='cpu',
                        width=128, height=64, fps=30000 / 1001, duration=0.1001)

    def source(self):
        path = self.root / 'source.webm'
        subprocess.run([FFMPEG, '-v', 'error', '-nostdin', '-f', 'lavfi', '-i',
                        'color=black:s=128x64:r=30000/1001:d=0.1', '-f', 'lavfi', '-i',
                        'anoisesrc=seed=1:d=0.1', '-c:v', 'libvpx-vp9', '-c:a', 'libopus', path], check=True)
        self.job['media'] = [str(path)]

    def worker(self):
        request = self.root / 'request.json'
        request.write_text(json.dumps(self.job), encoding='utf-8')
        return subprocess.run([sys.executable, '-I', '-B', '-u', worker.__file__, request],
                              stdout=subprocess.PIPE, check=False).returncode

    def test_preflight_uses_only_the_first_tracker_mask_and_refuses_empty_or_wrong_size_guidance(self):
        self.source()
        black = np.zeros((64, 128, 3), np.uint8)
        mask = black.copy()
        mask[:, :64] = 255
        encode(dict(self.job, dir=str(self.root)), 'tracker.webm', [mask, black], 12)
        self.job['media'].append(str(self.root / 'tracker.webm'))
        self.assertEqual(self.worker(), 0)
        for size, code in [((128, 64), 20), ((64, 64), 3)]:
            path = self.root / 'wrong.png'
            Image.new('L', size, 0).save(path)
            self.job['media'][1] = str(path)
            self.assertEqual(self.worker(), code)

    def test_worker_refuses_a_substituted_source_archive_before_loading_the_model(self):
        self.source()
        mask = self.root / 'mask.png'
        Image.fromarray(edge()[0][:, :, 0]).save(mask)
        self.job['media'].append(str(mask))
        archive = self.root / 'matanyone2.zip'
        with ZipFile(archive, 'w') as output:
            output.writestr('not-the-release.txt', 'invalid')
        self.job.update(check=False, files={'source': str(archive)},
                        hashes={'source': '23b4aa0818ea19eccc8a0662181befeec1a892ef2bed7e1c010788353b5156c2'})
        self.assertEqual(self.worker(), 5)
        self.assertFalse((self.root / 'report.json').exists())

    def test_three_streams_retain_the_source_clock_straight_alpha_and_sound(self):
        self.source()
        rgb, alpha = edge()
        pairs = [(rgb, alpha), (rgb, alpha * 0), (rgb, alpha)]
        made = export(self.job, pairs, None)['outputs']
        main, gray, front = [str(self.out / item['file']) for item in made]
        for path in (main, gray, front):
            self.assertEqual(probe(self.job, path), (128, 64, 30000 / 1001, 3))
        primary = list(frames(self.job, main, alpha=True))
        self.assertEqual(primary[0][0, 64, 3], 128)
        self.assertFalse(primary[1][:, :, 3].any())
        self.assertEqual(primary[2][0, 0, 3], 255)
        layers = list(frames(self.job, gray))
        np.testing.assert_allclose(layers[0][0, 64], (128, 128, 128), atol=6)
        self.assertLess(layers[1].max(), 6)
        np.testing.assert_allclose(list(frames(self.job, front))[0][0, 64], (255, 0, 0), atol=10)
        samples = subprocess.check_output([FFMPEG, '-v', 'error', '-i', main, '-map', '0:a:0', '-ac', '1',
                                           '-ar', '48000', '-f', 's16le', '-'])
        self.assertAlmostEqual(len(samples) / 96000, self.job['duration'], places=3)
        self.assertGreater(np.frombuffer(samples, '<i2').max(), 1000)

    @unittest.skipUnless(RELEASE, 'Set PICREATION_MATANYONE2 to the licensed matanyone2 model directory')
    def test_release_tracks_the_subject_in_the_authors_example_offline(self):
        data = Path(os.environ.get('PICREATION_MATANYONE2_DATA', RELEASE)).resolve()
        self.job['files'] = {
            'source': str(data / 'matanyone2.zip'),
            'config': str(data / 'config.json'),
            'weights': str(Path(RELEASE).resolve() / 'model.safetensors'),
        }
        self.job['hashes'] = {
            'source': '23b4aa0818ea19eccc8a0662181befeec1a892ef2bed7e1c010788353b5156c2',
            'config': '48dfbea235039093873586f352f0d05fbfdcbfeda094f2d8b257bc6408e68063',
            'weights': '70d3bf1d85d0aaf2020f9ef3577239f4f83b77c2ba47fca1eebaaf872f9ad40f',
        }
        prefix = 'MatAnyone2-0079197acd6d16a741f71558809c06c586c579e0/inputs/'
        with worker.verified(self.job['files']['source'], self.job['hashes']['source']) as stream, ZipFile(stream) as archive:
            def sample(name):
                return Image.open(io.BytesIO(archive.read(prefix + name)))

            mask = sample('mask/test-sample1.png').convert('L')
            mask.thumbnail((256, 256))
            mask.save(self.root / 'hint.png')
            clip = [np.asarray(sample(f'video/test-sample1/{i:05}.jpg').convert('RGB').resize(mask.size)) for i in range(2)]
        encode(dict(self.job, dir=str(self.root)), 'example.webm', clip, 12)
        self.job.update(media=[str(self.root / 'example.webm'), str(self.root / 'hint.png')],
                        check=False, width=mask.width, height=mask.height, fps=12, duration=2 / 12)
        self.assertEqual(self.worker(), 0)
        made = json.loads((self.root / 'report.json').read_text('utf-8'))['outputs']
        self.assertEqual(len(made), 3)
        subject = np.asarray(mask) >= 128
        decoded = list(frames(self.job, self.out / made[0]['file'], alpha=True))
        self.assertEqual(len(decoded), 2)
        for frame in decoded:
            matte = frame[:, :, 3]
            self.assertGreater(matte[subject].mean(), matte[~subject].mean() + 25)


if __name__ == '__main__':
    unittest.main()
