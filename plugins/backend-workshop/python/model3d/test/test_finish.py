"""Exercise the offline mesh-to-result boundary without a model or graphics context."""

from io import BytesIO
import json
from pathlib import Path
import struct
import sys
import tempfile
import unittest

import numpy as np
from PIL import Image
import trimesh

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from model3d.finish import finish


class Finish(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def generate(self, size, vertices, faces, sample):
        p = {'dir': str(self.root), 'spec': {'texture': size}}
        report = finish(p, vertices, faces, sample)
        name = report['outputs'][0]['file']
        self.assertEqual(report, {'outputs': [dict(kind='image', file=name, width=768, height=768)],
                                  'mesh': 'scene.glb'})
        data = (self.root / report['mesh']).read_bytes()
        magic, version, length, n, tag = struct.unpack_from('<4sIII4s', data)
        self.assertEqual((magic, version, length, tag), (b'glTF', 2, len(data), b'JSON'))

        def check_properties(item):
            self.assertNotIn('extras', item)
            return item

        self.gltf = json.loads(data[20:20 + n], object_hook=check_properties)
        self.assertEqual(len(self.gltf['scenes']), 1)
        self.assertEqual(len(self.gltf['buffers']), 1)
        self.assertNotIn('uri', self.gltf['buffers'][0])
        self.binary = memoryview(data)[28 + n:]
        self.assertEqual(struct.unpack_from('<I4s', data, 20 + n), (len(self.binary), b'BIN\x00'))
        self.primitive = self.gltf['meshes'][0]['primitives'][0]
        self.pbr = self.gltf['materials'][self.primitive['material']]['pbrMetallicRoughness']
        self.assertEqual(self.pbr['metallicFactor'], 0)
        with Image.open(self.root / name, formats=['PNG']) as preview:
            self.assertEqual(preview.size, (768, 768))
            return np.array(preview.convert('RGB'))

    # Read the actual encoded attributes, independent of any exporter-specific UV convention.
    def view(self, index):
        item = self.gltf['bufferViews'][index]
        offset = item.get('byteOffset', 0)
        return self.binary[offset:offset + item['byteLength']]

    def attribute(self, name):
        index = self.primitive['indices'] if name == 'indices' else self.primitive['attributes'][name]
        item = self.gltf['accessors'][index]
        dtype = {5121: 'u1', 5123: '<u2', 5125: '<u4', 5126: '<f4'}[item['componentType']]
        width = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}[item['type']]
        raw = np.frombuffer(self.view(item['bufferView']), dtype, item['count'] * width, item.get('byteOffset', 0))
        array = raw.reshape(-1, width)
        return array / 255 if item.get('normalized') else array

    def test_vertex_colors_are_linear_and_the_nearer_triangle_occludes_the_later_one(self):
        vertices = np.array([[-.6, .45, .1], [.6, .45, .1], [0, 1.7, .1],
                             [-1, 0, -.1], [1, 0, -.1], [0, 2, -.1]], np.float32)
        faces = np.array([[0, 1, 2], [3, 4, 5]], np.int32)

        def sample(points):
            return np.where(points[:, 2:] > 0, [.5, 0, 0], [0, 0, 1]).astype(np.float32)

        preview = self.generate(0, vertices, faces, sample)
        self.assertNotIn('baseColorTexture', self.pbr)
        np.testing.assert_allclose(self.attribute('POSITION'), vertices)
        np.testing.assert_allclose(self.attribute('COLOR_0')[[0, 3]], [[.214, 0, 0, 1], [0, 0, 1, 1]], atol=.003)
        self.assertGreater(preview[384, 384, 0], 95)
        self.assertLess(preview[384, 384, 2], 5)
        self.assertGreater(preview[640, 384, 2], 180)
        self.assertLess(preview[20, 384, 2], 110)

    def test_embedded_atlas_tracks_the_surface_between_vertices_on_all_sides(self):
        box = trimesh.creation.box(extents=[2, 2, 2])
        box.apply_translation([0, 1, 0])

        def sample(points):
            x, y, _ = points.T
            # The blue channel vanishes at every vertex but peaks on the middle of each front face.
            return np.column_stack(((x + 1) / 2, y / 2, 1 - x * x))

        preview = self.generate(512, np.asarray(box.vertices, np.float32), np.asarray(box.faces, np.int32), sample)
        index = self.pbr['baseColorTexture']['index']
        image = self.gltf['images'][self.gltf['textures'][index]['source']]
        self.assertNotIn('uri', image)
        with Image.open(BytesIO(self.view(image['bufferView'])), formats=['PNG']) as png:
            self.assertEqual(png.size, (512, 512))
            pixels = np.array(png)
        triangles = self.attribute('indices').reshape(-1, 3)
        xyz, uv = self.attribute('POSITION'), self.attribute('TEXCOORD_0')
        self.assertTrue(((uv >= 0) & (uv <= 1)).all())
        np.testing.assert_array_equal(np.unique(xyz, axis=0), np.unique(box.vertices, axis=0))
        a, b, c = xyz[triangles].transpose(1, 0, 2)
        self.assertTrue(((np.cross(b - a, c - a) * (a - [0, 1, 0])).sum(axis=1) > 0).all())
        np.testing.assert_allclose(np.linalg.norm(self.attribute('NORMAL'), axis=1), 1, atol=1e-5)
        u, v = (uv[triangles].mean(axis=1) * 512).astype(int).T
        expected = sample(xyz[triangles].mean(axis=1))
        np.testing.assert_allclose(pixels[v, u, :3] / 255, expected, atol=.025)
        self.assertGreater(preview[384, 384, 2], 175)

    def test_nonfinite_field_values_cannot_be_published_as_black_pixels(self):
        vertices = np.array([[-1, 0, 0], [1, 0, 0], [0, 2, 0]], np.float32)
        with self.assertRaises(SystemExit) as error:
            self.generate(0, vertices, np.array([[0, 1, 2]], np.int32), lambda points: np.full_like(points, np.nan))
        self.assertEqual(error.exception.code, 9)
        self.assertFalse((self.root / 'scene.glb').exists())
