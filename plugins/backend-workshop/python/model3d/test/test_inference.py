"""For real offline reconstruction, set TRIPOSR_MODELS and TRIPOSR_DATA to the two
installed triposr-v1 directories. TRIPOSR_DEVICE=cpu (default) or cuda.
"""

import hashlib
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import worker
from model3d.inference import FOREGROUND, MODEL, inspect, prepare, surface


class GeometryTest(unittest.TestCase):
    def test_off_center_field_keeps_handedness_and_colors_after_grounding(self):
        axis = np.linspace(-1, 1, 41, dtype=np.float32)
        x, y, z = np.meshgrid(axis, axis, axis, indexing='ij')
        shape = ((x - 0.3) / 0.2)**2 + ((y + 0.1) / 0.4)**2 + ((z - 0.15) / 0.6)**2
        vertices, faces, sample = surface(25 + (1 - shape), lambda xyz: (1 + xyz) / 2)
        np.testing.assert_allclose(vertices.min(axis=0), [-2 / 3, 0, -1 / 3], atol=1e-5)
        np.testing.assert_allclose(vertices.max(axis=0), [2 / 3, 2, 1 / 3], atol=1e-5)
        a, b, c = vertices[faces].transpose(1, 0, 2)
        self.assertGreater((a * np.cross(b, c)).sum(), 0)
        # The field colors encode the original XYZ position, including on triangle interiors.
        centers = (a + b + c) / 3
        expected = centers[:, [2, 0, 1]] * 0.6 + [0.3, -0.1, -0.45]
        np.testing.assert_allclose(sample(centers) * 2 - 1, expected, atol=1e-6)

    def test_empty_and_invalid_fields_do_not_turn_into_a_standin_mesh(self):
        for value in (0, 100, float('nan')):
            with self.subTest(value=value), self.assertRaises(SystemExit) as error:
                surface(np.full((4, 4, 4), value), None)
            self.assertEqual(error.exception.code, 23)


class WorkerTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.photo = self.root / 'input.png'
        self.spec = {'kind': 'model3d', 'resolution': 96, 'texture': 512, 'fill': 0.85, 'background': 'remove'}
        self.job = {
            'kind': 'model3d', 'spec': self.spec, 'media': [str(self.photo)], 'check': True,
            'width': 768, 'height': 768, 'ffmpeg': '', 'device': 'cpu', 'seed': 0, 'files': {}, 'hashes': {},
        }

    def invoke(self, expected=0):
        job = Path(tempfile.mkdtemp(dir=self.root))
        out = job / 'out'
        out.mkdir()
        request = job / 'job.json'
        request.write_text(json.dumps(dict(self.job, dir=str(out))), 'utf-8')
        process = subprocess.run([sys.executable, '-IBu', worker.__file__, request], capture_output=True)
        self.assertEqual(process.returncode, expected)
        if expected or self.job['check']:
            self.assertFalse((job / 'report.json').exists())
            return
        report = json.loads((job / 'report.json').read_text('utf-8'))
        picture, = report['outputs']
        self.assertEqual(report['mesh'], 'scene.glb')
        with Image.open(out / picture['file']) as image:
            self.assertEqual((image.format, image.size), ('PNG', (768, 768)))
            return out / report['mesh'], np.asarray(image.convert('RGB'), dtype=np.int16)

    def test_only_crop_the_matte_when_requested_and_never_lose_the_fill_setting(self):
        source = Image.new('RGBA', (128, 64), (0, 255, 0, 0))
        source.paste((255, 0, 0, 255), (80, 16, 112, 32))
        source.save(self.photo)
        self.spec['fill'] = 0.5
        self.invoke()
        # Auto reuses transparency even without any installed foreground model.
        auto = prepare(self.job)
        self.assertEqual(auto.getpixel((256, 256)), (255, 0, 0))
        self.assertEqual(auto.getpixel((100, 256)), (127, 127, 127))
        self.spec['background'] = 'alpha'
        self.assertEqual(prepare(self.job).tobytes(), auto.tobytes())
        self.spec['fill'] = 1
        self.assertEqual(prepare(self.job).getpixel((100, 256)), (255, 0, 0))
        self.spec.update(background='keep', fill=0.5)
        kept = prepare(self.job)
        self.assertEqual(kept.getpixel((256, 256)), (127, 127, 127))
        self.assertEqual(kept.getpixel((320, 240)), (255, 0, 0))

    def test_alpha_mode_rejects_unusable_transparency_before_loading_weights(self):
        self.spec['background'] = 'alpha'
        for alpha, reason in ((255, 21), (0, 22)):
            Image.new('RGBA', (32, 32), (255, 0, 0, alpha)).save(self.photo)
            self.invoke(reason)

    def test_invalid_resolution_fill_and_source_dimensions_cannot_reach_the_network(self):
        Image.new('RGB', (128, 32)).save(self.photo)
        for key, value in (('resolution', 64), ('texture', False), ('fill', 0.49), ('fill', 1.01), ('background', 'guess')):
            with self.subTest(key=key, value=value), self.assertRaises(SystemExit) as error:
                inspect(dict(self.job, spec={**self.spec, key: value}))
            self.assertEqual(error.exception.code, 4)
        for size in ((31, 32), (8193, 32), (4097, 4096)):
            Image.new('1', size).save(self.photo)
            with self.subTest(size=size), self.assertRaises(SystemExit) as error:
                inspect(self.job)
            self.assertEqual(error.exception.code, 20)

    def test_job_cannot_substitute_its_own_checkpoint_or_background_model_hash(self):
        Image.new('RGB', (64, 64), 'red').save(self.photo)
        digest = hashlib.sha256(self.photo.read_bytes()).hexdigest()
        self.job.update(check=False, files={'model': str(self.photo), 'foreground': str(self.photo)},
                        hashes={'model': digest, 'foreground': digest})
        for mode in ('keep', 'remove'):
            self.spec['background'] = mode
            self.invoke(5)

    @unittest.skipUnless(os.getenv('TRIPOSR_MODELS') and os.getenv('TRIPOSR_DATA'), 'needs licensed TripoSR and U²-Netp')
    def test_released_checkpoint_changes_geometry_and_surface_color_with_the_image(self):
        import trimesh

        self.job.update(check=False, device=os.getenv('TRIPOSR_DEVICE', 'cpu'), hashes={'model': MODEL, 'foreground': FOREGROUND},
                        files={'model': str(Path(os.environ['TRIPOSR_MODELS']).resolve() / 'model.ckpt'),
                               'foreground': str(Path(os.environ['TRIPOSR_DATA']).resolve() / 'u2netp.onnx')})
        ratios = []
        for texture, channel, rx, ry in ((512, 0, 100, 46), (0, 2, 46, 100)):
            # Shaded ellipsoids: one broad red subject on white, one tall blue subject on alpha.
            y, x = np.mgrid[-128:128, -128:128]
            x, y = x / rx, y / ry
            z = np.sqrt(np.maximum(0, 1 - x*x - y*y))
            shade = np.clip(0.45 + 0.45*z - 0.18*x - 0.16*y, 0, 1)
            pigment = np.array([35, 35, 35])
            pigment[channel] = 245
            rgb = np.where((z > 0)[..., None], shade[..., None] * pigment, 255).astype(np.uint8)
            image = Image.fromarray(rgb)
            if not texture:
                image.putalpha(Image.fromarray((z > 0).astype(np.uint8) * 255))
            image.save(self.photo)
            self.spec.update(texture=texture, background='remove' if texture else 'alpha')
            path, preview = self.invoke()
            self.assertGreater(np.count_nonzero(preview[..., channel] - preview[..., 2 - channel] > 25), 5000)
            with path.open('rb') as stream:
                magic, version, size, length, kind = struct.unpack('<4sIII4s', stream.read(20))
                self.assertEqual((magic, version, size, kind), (b'glTF', 2, path.stat().st_size, b'JSON'))
                gltf = json.loads(stream.read(length))
            self.assertNotIn('uri', gltf['buffers'][0])
            attributes = gltf['meshes'][0]['primitives'][0]['attributes']
            self.assertIn('TEXCOORD_0' if texture else 'COLOR_0', attributes)
            mesh, = trimesh.load_scene(path, process=False).geometry.values()
            self.assertGreater(mesh.volume, 0)
            self.assertAlmostEqual(mesh.extents.max(), 2, places=5)
            self.assertGreater(mesh.extents.min(), 0.05)
            self.assertAlmostEqual(mesh.bounds[0, 1], 0, places=5)
            if texture:
                self.assertIn('bufferView', gltf['images'][0])
                self.assertEqual(mesh.visual.material.baseColorTexture.size, (texture, texture))
            low, high = np.quantile(mesh.vertices, (0.05, 0.95), axis=0)
            ratios.append((high[0] - low[0]) / (high[1] - low[1]))
        self.assertGreater(ratios[0], ratios[1])


if __name__ == '__main__':
    unittest.main()
