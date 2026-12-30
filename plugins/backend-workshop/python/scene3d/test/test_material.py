"""Exercise surface editing through Blender's real GLB exporter, without rendering."""

from io import BytesIO
import json
from pathlib import Path
import struct
import sys
import tempfile
import unittest

import bpy
import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from material import apply, inspect


SURFACE = {'color': '#80FFFF', 'roughness': 0.35, 'metalness': 0.75, 'relief': 1.5}


class Materials(unittest.TestCase):
    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        bpy.ops.wm.read_factory_settings(use_empty=True)
        self.addCleanup(bpy.ops.wm.read_factory_settings, use_empty=True)
        self.root = self.object('Assembly')
        branch = self.object('Branch', parent=self.root)
        mesh = bpy.data.meshes.new('Panel')
        mesh.from_pydata([(0, 0, 0), (1, 0, 0), (0, 0, 1)], [], [(0, 1, 2)])
        mesh.update()
        self.panel = self.object('Panel', mesh, branch)
        colors = mesh.color_attributes.new(name='Paint', type='FLOAT_COLOR', domain='POINT')
        for vertex, color in zip(colors.data, np.eye(3)):
            vertex.color = (*color, 1)
        self.panel.vertex_groups.new(name='Chest').add([1], 0.75, 'REPLACE')
        self.path = self.folder / 'assembly.glb'

    def object(self, name, mesh=None, parent=None):
        obj = bpy.data.objects.new(name, mesh)
        bpy.context.scene.collection.objects.link(obj)
        obj.parent = parent
        return obj

    def export(self):
        bpy.ops.export_scene.gltf(filepath=str(self.path), export_format='GLB', export_animations=False)
        raw = self.path.read_bytes()
        size, = struct.unpack_from('<I', raw, 12)
        self.doc = json.loads(raw[20:20 + size])
        self.data = raw[28 + size:]
        self.assertNotIn('uri', self.doc['buffers'][0])
        primitive = self.doc['meshes'][0]['primitives'][0]
        self.attributes = primitive['attributes']
        return self.doc['materials'][primitive['material']]

    def pixels(self, texture):
        image = self.doc['images'][self.doc['textures'][texture['index']]['source']]
        self.assertNotIn('uri', image)
        view = self.doc['bufferViews'][image['bufferView']]
        start = view.get('byteOffset', 0)
        with Image.open(BytesIO(self.data[start:start + view['byteLength']])) as pixels:
            return np.asarray(pixels.convert('RGB'))

    def coords(self, texture):
        channel = texture.get('texCoord', 0)
        uv = self.doc['accessors'][self.attributes[f'TEXCOORD_{channel}']]
        view = self.doc['bufferViews'][uv['bufferView']]
        offset = view.get('byteOffset', 0) + uv.get('byteOffset', 0)
        coords = np.ndarray((3, 2), '<f4', self.data, offset, (view.get('byteStride', 8), 4))
        return sorted(map(tuple, coords))

    def test_replacing_baked_vertex_paint_keeps_the_atlas_separate_across_glb_round_trips(self):
        apply(self.root, SURFACE, {})
        normal = self.export()['normalTexture']
        atlas = self.coords(normal)
        pixels = self.pixels(normal)
        image = self.folder / 'albedo.png'
        for color in ['red', 'blue']:
            replacement = Image.new('RGB', (4, 4), color)
            replacement.save(image)
            bpy.ops.wm.read_factory_settings(use_empty=True)
            bpy.ops.import_scene.gltf(filepath=str(self.path))
            apply(bpy.data.objects['Assembly'], dict(color='#FFFFFF', texture=0, relief=0), {'media': [str(image)]})
            material = self.export()
            normal = material['normalTexture']
            self.assertEqual(self.coords(normal), atlas)
            np.testing.assert_array_equal(self.pixels(normal), pixels)
            texture = material['pbrMetallicRoughness']['baseColorTexture']
            self.assertEqual(self.coords(texture), [(0, 0), (0, 1), (1, 1)])
            np.testing.assert_array_equal(self.pixels(texture), np.asarray(replacement))

    def test_vertex_paint_survives_tint_and_drives_an_embedded_normal_map(self):
        apply(self.root, SURFACE, {})
        material = self.export()
        self.assertIn('COLOR_0', self.attributes)
        self.assertIn('TEXCOORD_0', self.attributes)
        self.assertIn('NORMAL', self.attributes)
        pbr = material['pbrMetallicRoughness']
        np.testing.assert_allclose(pbr['baseColorFactor'], [0.21586, 1, 1, 1], atol=1e-5)
        self.assertAlmostEqual(pbr['roughnessFactor'], 0.35)
        self.assertAlmostEqual(pbr['metallicFactor'], 0.75)
        normal = material['normalTexture']
        self.assertAlmostEqual(normal['scale'], 1.5)
        red, green, blue = self.pixels(normal)[0, 0]
        # The green corner rises from red; the blue corner falls away.
        self.assertLess(red, 80)
        self.assertGreater(green, 145)
        self.assertGreater(blue, 128)

    def test_overrides_only_the_requested_channel_of_a_packed_glb_surface(self):
        image = self.folder / 'channels.png'
        Image.new('RGB', (4, 4), (64, 128, 192)).save(image)
        apply(self.root, dict(SURFACE, texture=0), {'media': [str(image)]})
        material = self.export()
        # Reuse the embedded pixels as a glTF occlusion/roughness/metallic texture.
        pbr = material['pbrMetallicRoughness']
        pbr['metallicRoughnessTexture'] = material['occlusionTexture'] = pbr.pop('baseColorTexture')
        header = json.dumps(self.doc).encode()
        header += b' ' * (-len(header) % 4)
        source = self.folder / 'source.glb'
        source.write_bytes(struct.pack('<4sIII4s', b'glTF', 2, 28 + len(header) + len(self.data), len(header), b'JSON')
                           + header + struct.pack('<I4s', len(self.data), b'BIN\0') + self.data)
        for edits, green, blue in [({}, 128, 192), ({'metalness': 0}, 128, 255), ({'roughness': 0.2, 'texture': 0}, 255, 192)]:
            with self.subTest(edits=edits):
                bpy.ops.wm.read_factory_settings(use_empty=True)
                bpy.ops.import_scene.gltf(filepath=str(source))
                apply(bpy.data.objects['Assembly'], dict(color='#FFFFFF', relief=0, **edits), {'media': [str(image)]})
                result = self.export()
                self.assertAlmostEqual(result['normalTexture']['scale'], 1.5)
                self.assertEqual(self.pixels(result['occlusionTexture'])[0, 0, 0], 64)
                pbr = result['pbrMetallicRoughness']
                self.assertAlmostEqual(pbr['roughnessFactor'], edits.get('roughness', 0.35))
                self.assertAlmostEqual(pbr['metallicFactor'], edits.get('metalness', 0.75))
                np.testing.assert_array_equal(self.pixels(pbr['metallicRoughnessTexture'])[0, 0, 1:], [green, blue])

    def test_replacement_projects_real_uv_without_repainting_other_instances_or_losing_weights(self):
        other = bpy.data.objects.new('Other instance', self.panel.data)
        preview, replacement = self.folder / 'preview.png', self.folder / 'private-name.png'
        Image.new('RGB', (4, 4), 'red').save(preview)
        ramp = np.array([[0, 0, 255], [0, 64, 255], [0, 255, 255]], dtype=np.uint8)
        Image.fromarray(ramp).save(replacement)
        apply(self.root, dict(SURFACE, texture=1), {'media': [str(preview), str(replacement)]})
        self.assertEqual(len(other.data.uv_layers), 0)
        self.assertEqual(tuple(other.data.color_attributes['Paint'].data[1].color), (0, 1, 0, 1))
        self.assertEqual(self.panel.parent.parent, self.root)
        self.assertAlmostEqual(self.panel.vertex_groups['Chest'].weight(1), 0.75)
        material = self.export()
        self.assertNotIn('private-name', json.dumps(self.doc))
        self.assertNotIn('COLOR_0', self.attributes)
        texture = material['pbrMetallicRoughness']['baseColorTexture']
        self.assertEqual(self.coords(texture), [(0, 0), (0, 1), (1, 1)])
        np.testing.assert_array_equal(self.pixels(texture)[:, :, 0], ramp)
        normal = self.pixels(material['normalTexture'])
        self.assertLess(normal[1, 1, 0], 80)
        self.assertGreater(normal[1, 1, 1], 180)

    def test_reopening_a_textured_glb_multiplies_its_tint_and_keeps_the_original_uv(self):
        layer = self.panel.data.uv_layers.new()
        original = [(0.25, 0.25), (0.5, 0.25), (0.25, 0.75)]
        for uv, pair in zip(layer.uv, original):
            uv.vector = pair
        source = self.folder / 'stripe.png'
        image = Image.new('RGB', (4, 4), 'white')
        image.putpixel((2, 1), (0, 0, 0))
        image.save(source)
        apply(self.root, dict(SURFACE, texture=1, relief=0), {'media': [str(source), str(source)]})
        self.assertNotIn('normalTexture', self.export())
        bpy.ops.wm.read_factory_settings(use_empty=True)
        bpy.ops.import_scene.gltf(filepath=str(self.path))
        apply(bpy.data.objects['Assembly'], dict(SURFACE, color='#8080FF'), {})
        material = self.export()
        pbr = material['pbrMetallicRoughness']
        np.testing.assert_allclose(pbr['baseColorFactor'], [0.04660, 0.21586, 1, 1], atol=1e-5)
        np.testing.assert_array_equal(self.pixels(pbr['baseColorTexture']), np.asarray(image))
        self.assertGreater(self.pixels(material['normalTexture'])[1, 1, 0], 200)
        uvs = bpy.data.objects['Panel'].data.uv_layers.active.uv
        self.assertEqual(sorted(tuple(uv.vector) for uv in uvs), sorted(original))

    def test_preflight_rejects_invalid_or_oversized_additional_images(self):
        path = self.folder / 'image.png'
        spec = {'objects': [{'material': dict(SURFACE, texture=1)}]}
        for error in (2, 3):
            with self.subTest(error=error):
                if error == 2:
                    path.write_bytes(b'not an image')
                else:
                    Image.new('RGB', (8193, 2)).save(path)
                with self.assertRaises(SystemExit) as failure:
                    inspect({'media': [str(path), str(path)], 'spec': spec})
                self.assertEqual(failure.exception.code, error)
