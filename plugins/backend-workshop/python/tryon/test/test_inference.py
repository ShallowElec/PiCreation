"""CPU tests need Pillow and NumPy. For the offline CUDA case, set FASHN_MODELS and
FASHN_DATA to the two installed fashn-vton-1-5 directories after accepting the licenses.
"""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from zipfile import ZipFile

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import worker
from tryon.inference import channels, garment_condition, prepare_image


class ConditioningTest(unittest.TestCase):
    def test_portrait_keeps_the_full_oriented_subject_instead_of_stretching_or_cropping(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'person.png'
            image = Image.new('RGB', (144, 72), 'red')
            image.paste('blue', (72, 0, 144, 72))
            exif = Image.Exif()
            exif[274] = 6
            image.save(path, exif=exif)
            rgb = prepare_image(path, person=True)
        self.assertEqual(rgb.shape, (864, 576, 3))
        self.assertTrue((rgb[:, :72] == 255).all() and (rgb[:, -72:] == 255).all())
        self.assertEqual(rgb[0, 72].tolist(), [255, 0, 0])
        self.assertEqual(rgb[-1, -73].tolist(), [0, 0, 255])

    def test_only_worn_garments_hide_the_reference_person_and_unselected_clothing(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'reference.png'
            image = Image.new('RGBA', (3, 2), (1, 3, 7, 0))
            image.paste((24, 56, 88, 255), (1, 0, 3, 2))
            image.save(path)
            rgb = prepare_image(path, person=False)
        labels = [3, 4, 10]  # Top, dress, scarf.
        flat = garment_condition(rgb, None, labels)
        self.assertEqual(flat[0, 0].tolist(), [255, 255, 255])
        self.assertEqual(flat[1, 2].tolist(), [24, 56, 88])
        parsed = np.array([[0, 3, 12], [1, 4, 6]])
        worn = channels(garment_condition(rgb, parsed, labels))
        self.assertEqual(worn.shape, (1, 3, 2, 3))
        self.assertTrue((worn[:, :, :, [0, 2]] == 127).all())
        self.assertEqual(worn[0, :, :, 1].tolist(), [[24, 24], [56, 56], [88, 88]])

    def test_grayscale_pose_keeps_one_channel_and_the_body_coordinates(self):
        pose = np.zeros((30, 20), dtype=np.uint8)
        pose[28, 6] = 220
        batched = channels(pose)
        self.assertEqual(batched.shape, (1, 1, 30, 20))
        self.assertEqual(int(batched[0, 0, 28, 6]), 220)

    def test_missing_garment_is_not_silently_replaced_with_a_blank_reference(self):
        with self.assertRaises(SystemExit) as failure:
            garment_condition(np.zeros((3, 4, 3), dtype=np.uint8), np.full((3, 4), 6), [3, 4, 10])
        self.assertEqual(failure.exception.code, 20)


class WorkerTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.media = [str(self.root / name) for name in ('person.jpg', 'garment.png')]
        for path in self.media:
            Image.new('RGB', (128, 192), 'red').save(path)
        self.spec = {'kind': 'tryon', 'photo': 'flat-lay', 'category': 'one-pieces', 'free': True, 'steps': 20}
        self.job = {
            'kind': 'tryon', 'spec': self.spec, 'media': self.media, 'width': 576, 'height': 864,
            'seed': 42, 'device': 'cuda', 'ffmpeg': '', 'check': True, 'files': {}, 'hashes': {},
        }

    def invoke(self, expected=0):
        job = Path(tempfile.mkdtemp(dir=self.root))
        output = job / 'out'
        output.mkdir()
        request = job / 'job.json'
        request.write_text(json.dumps(dict(self.job, dir=str(output))), 'utf-8')
        result = subprocess.run([sys.executable, '-IBu', worker.__file__, request], capture_output=True)
        self.assertEqual(result.returncode, expected)
        if not expected and not self.job['check']:
            report = json.loads((job / 'report.json').read_text('utf-8'))
            entry, = report['outputs']
            with Image.open(output / entry['file']) as image:
                self.assertEqual((image.format, image.mode, image.size), ('PNG', 'RGB', (576, 864)))
                return np.array(image)

    def test_preflight_rejects_a_bad_second_photo_before_loading_models(self):
        self.invoke()
        Image.new('1', (8193, 64)).save(self.media[1])
        self.invoke(3)
        Path(self.media[1]).write_bytes(b'not an image')
        self.invoke(2)

    def test_preflight_rejects_unknown_modes_and_out_of_range_steps(self):
        for key, value in [('free', 0), ('steps', 19), ('steps', 51), ('category', 'shoes'), ('photo', 'auto')]:
            with self.subTest(key=key, value=value):
                self.job['spec'] = {**self.spec, key: value}
                self.invoke(4)

    def test_unverified_code_is_rejected_before_model_imports(self):
        self.job.update(check=False, files={'source': self.media[0]}, hashes={'source': '0' * 64})
        self.invoke(5)

    @unittest.skipUnless(os.getenv('FASHN_MODELS') and os.getenv('FASHN_DATA'), 'needs licensed weights and CUDA')
    def test_upstream_black_shirt_replaces_white_and_person_masking_changes_the_result(self):
        models = Path(os.environ['FASHN_MODELS']).resolve()
        data = Path(os.environ['FASHN_DATA']).resolve()
        source = data / 'fashn-vton-1.5.zip'
        digest = '81ba358558f2d9ec631b6091b21c647f829894d2042e134fb684969376248945'
        with worker.verified(source, digest) as stream, ZipFile(stream) as archive:
            for i, name in enumerate(('model.webp', 'garment.webp')):
                path = self.root / name
                member = next(item for item in archive.namelist() if item.endswith('/examples/data/' + name))
                path.write_bytes(archive.read(member))
                self.media[i] = str(path)
        files = {
            'model': models / 'model.safetensors', 'source': source,
            'pose': data / 'dwpose/dw-ll_ucoco_384.onnx', 'detector': data / 'dwpose/yolox_l.onnx',
            'parser': models / 'parser/model.safetensors', 'config': data / 'parser/config.json',
        }
        self.job.update(check=False, files={key: str(path) for key, path in files.items()}, hashes={'source': digest})
        self.spec.update(photo='model', category='tops')
        free = self.invoke()
        self.spec['free'] = False
        masked = self.invoke()
        for image in (free, masked):
            self.assertLess(image[310:350, 330:370].mean(), 120)
        self.assertFalse(np.array_equal(free, masked))
