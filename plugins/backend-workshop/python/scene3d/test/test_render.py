"""Real headless worker and CPU Cycles, using a hand-authored GLB. No model or network required."""

from copy import deepcopy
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

FFMPEG = os.environ.get('PICREATION_FFMPEG') or shutil.which('ffmpeg')


def box(path, *, animated=False, painted=False, extra=None):
    # Offset, non-unit 2 x 4 x 0.5 box. Its normalized silhouette must be 1 x 2 from the front.
    data = bytearray()
    views, accessors = [], []

    def add(values, kind, component=5126, **bounds):
        block = np.asarray(values, dtype={5126: '<f4', 5123: '<u2', 5121: 'u1'}[component]).tobytes()
        index = len(views)
        views.append({'buffer': 0, 'byteOffset': len(data), 'byteLength': len(block)})
        accessors.append({'bufferView': index, 'componentType': component, 'count': len(values), 'type': kind, **bounds})
        data.extend(block)
        return index

    positions = [[x, y, z] for z in (-0.25, 0.25) for x, y in [(-1, 2), (1, 2), (1, 6), (-1, 6)]]
    attributes = {'POSITION': add(positions, 'VEC3', min=[-1, 2, -0.25], max=[1, 6, 0.25])}
    if painted:
        attributes['COLOR_0'] = add([[1, 0, 0]] * 8, 'VEC3')
    indices = add([4, 5, 6, 4, 6, 7, 0, 2, 1, 0, 3, 2, 0, 4, 7, 0, 7, 3, 5, 1, 2, 5, 2, 6,
                   3, 7, 6, 3, 6, 2, 0, 1, 5, 0, 5, 4], 'SCALAR', 5123)
    doc = {'asset': {'version': '2.0'}, 'scene': 0, 'scenes': [{'nodes': [0]}], 'accessors': accessors,
           'nodes': [{'mesh': 0, 'translation': [-7, 0, 0]}], 'bufferViews': views,
           'meshes': [{'primitives': [{'attributes': attributes, 'indices': indices}]}]}
    if animated:
        attributes['JOINTS_0'] = add([[0, 0, 0, 0]] * 8, 'VEC4', 5121)
        attributes['WEIGHTS_0'] = add([[1, 0, 0, 0]] * 8, 'VEC4')
        doc['nodes'] = [{'children': [1, 2]}, {'name': 'Joint'}, {'mesh': 0, 'skin': 0}]
        doc['skins'] = [{'joints': [1], 'inverseBindMatrices': add([np.eye(4)], 'MAT4')}]
        times = add([0, 0.5], 'SCALAR', min=[0], max=[0.5])
        movement = add([[3, 0, 0], [5, 0, 0]], 'VEC3')
        doc['animations'] = [{'samplers': [{'input': times, 'output': movement, 'interpolation': 'LINEAR'}],
                              'channels': [{'sampler': 0, 'target': {'node': 1, 'path': 'translation'}}]}]
    doc['buffers'] = [{'byteLength': len(data)}]
    if extra:
        doc.update(extra)
    metadata = json.dumps(doc, separators=(',', ':')).encode()
    metadata += b' ' * (-len(metadata) % 4)
    path.write_bytes(struct.pack('<4sIII4s', b'glTF', 2, 28 + len(metadata) + len(data), len(metadata), b'JSON')
                     + metadata + struct.pack('<I4s', len(data), b'BIN\0') + data)


def exported(path):
    data = path.read_bytes()
    length, = struct.unpack_from('<I', data, 12)
    doc = json.loads(data[20:20 + length])

    def times(index):
        accessor = doc['accessors'][index]
        view = doc['bufferViews'][accessor['bufferView']]
        start = 28 + length + view.get('byteOffset', 0) + accessor.get('byteOffset', 0)
        return np.frombuffer(data, '<f4', accessor['count'], start)

    return doc, times


def red_pixels(image):
    r, g, b = np.moveaxis(image.astype(int), -1, 0)
    return np.where((r > g + 45) & (r > b + 45))


class SceneRender(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.out = self.base / 'out'
        self.mesh = self.base / 'source.glb'
        box(self.mesh)
        preview = self.base / 'source.png'
        Image.new('RGB', (128, 128), 'blue').save(preview)
        self.obj = {'name': 'Box', 'position': [0, 0, 0], 'rotation': [0, 0, 0], 'scale': 1,
                    'material': {'color': '#EF1810', 'metalness': 0, 'roughness': 0.75, 'relief': 0}}
        self.spec = {'kind': 'scene3d', 'objects': [self.obj], 'ambient': 1.5, 'background': '#172639', 'floor': False,
                     'lights': [{'color': '#FFFFFF', 'position': [3, 4, 5], 'power': 2}],
                     'camera': {'position': [0, 1, 5], 'target': [0, 1, 0], 'fov': 50, 'orbit': 0},
                     'width': 192, 'height': 128, 'output': 'image', 'fps': 2, 'seconds': 1, 'frame': 0}
        self.p = {'kind': 'scene3d', 'spec': self.spec, 'check': False, 'device': 'cpu', 'width': 192, 'height': 128,
                  'seed': 0, 'media': [str(preview)], 'meshes': [str(self.mesh)], 'ffmpeg': '', 'files': {}, 'hashes': {}}

    def worker(self, code=0):
        self.out.mkdir(exist_ok=True)
        job = self.base / 'job.json'
        job.write_text(json.dumps({**self.p, 'dir': str(self.out)}), encoding='utf-8')
        result = subprocess.run([sys.executable, '-IBu', ROOT / 'worker.py', job], cwd=self.base,
                                capture_output=True, timeout=120)
        self.assertEqual(result.returncode, code, result.stdout)
        self.assertEqual(result.stderr, b'')
        self.assertNotIn(str(self.base).encode(), result.stdout)
        report = self.base / 'report.json'
        if code or self.p['check']:
            self.assertFalse(report.exists())
            self.assertFalse(list(self.out.iterdir()))
            return
        data = json.loads(report.read_bytes())
        report.unlink()
        self.assertEqual(data['mesh'], 'scene.glb')
        output, = data['outputs']
        self.assertEqual((output['kind'], output['width'], output['height']), (self.spec['output'], 192, 128))
        return output

    def still(self):
        output = self.worker()
        with Image.open(self.out / output['file']) as image:
            return np.asarray(image.convert('RGB'))

    def test_preflight_rejects_external_and_inline_resources_and_scripts(self):
        self.p['check'] = True
        self.worker()
        for extra in [{'images': [{'uri': 'file:///image.png'}]}, {'images': [{'uri': 'data:image/png;base64,AA=='}]},
                      {'buffers': [{'byteLength': 168, 'uri': '../scene.bin'}]}, {'extras': {'script': 'load'}},
                      {'extensionsUsed': ['KHR_draco_mesh_compression']}]:
            with self.subTest(extra=extra):
                box(self.mesh, extra=extra)
                self.worker(30)

    def test_preflight_restricts_corrections_to_auto_levelled_objects_without_rigs(self):
        from scene3d import inference

        self.obj.update(autoLevel=True, material={'color': '#FFFFFF', 'relief': 0})
        placement = {'rotation': [0, 0, 90], 'position': [1, 0.5, 0]}
        self.p.update(check=True, meshPlacements=[placement])
        inference.inspect(self.p)
        rig = {'joints': [], 'strength': 1, 'mirror': False, 'travel': False}
        for entries, changes in [([], {}), ([dict(placement, position=[0, 6, 0])], {}),
                                 ([dict(placement, rotation=[0, 361, 0])], {}),
                                 ([placement], {'autoLevel': False}), ([placement], {'rig': rig}),
                                 ([None], {'material': dict(self.obj['material'], metalness=None)})]:
            with self.subTest(entries=entries, changes=changes):
                job = dict(self.p, meshPlacements=entries, spec=dict(self.spec, objects=[dict(self.obj, **changes)]))
                with self.assertRaises(SystemExit) as failure:
                    inference.inspect(job)
                self.assertEqual(failure.exception.code, 4)

    def test_vertex_paint_without_a_material_uses_the_workshop_surface(self):
        box(self.mesh, painted=True)
        self.obj['material'] = {'color': '#FFFFFF', 'relief': 0}
        y, _ = red_pixels(self.still())
        self.assertAlmostEqual(np.ptp(y), 56, delta=4)
        doc, _ = exported(self.out / 'scene.glb')
        pbr = doc['materials'][0]['pbrMetallicRoughness']
        self.assertAlmostEqual(pbr['roughnessFactor'], 0.6)
        self.assertEqual(pbr['metallicFactor'], 0)

    def test_levelled_box_is_scaled_and_moved_in_manual_object_space(self):
        # Rotate the normalized box onto its side, then center its new base on the floor.
        self.p['meshPlacements'] = [{'rotation': [0, 0, 90], 'position': [1, 0.5, 0]}]
        self.obj.update(autoLevel=True, position=[0.75, 0.75, 0], scale=0.5)
        y, x = red_pixels(self.still())
        self.assertAlmostEqual(x.mean(), 116, delta=2)
        self.assertAlmostEqual(y.mean(), 63.5, delta=2)
        self.assertAlmostEqual(np.ptp(x), 27, delta=2)
        self.assertAlmostEqual(np.ptp(y), 13, delta=2)

    def test_preflight_rejects_vertical_camera_and_invalid_frame(self):
        self.p['check'] = True
        self.spec['camera']['position'] = [0, 10, 0]
        self.worker(4)
        self.spec['camera']['position'] = [0, 1, 5]
        self.spec['frame'] = 2
        self.worker(4)

    def test_independent_instances_frame_by_vertical_fov_and_exclude_stage_from_export(self):
        box(self.mesh, extra={
            'cameras': [{'type': 'perspective', 'perspective': {'yfov': 0.6, 'znear': 0.1}}],
            'extensionsUsed': ['KHR_lights_punctual'],
            'extensions': {'KHR_lights_punctual': {'lights': [{'type': 'directional', 'intensity': 1000}]}},
            'nodes': [{'camera': 0, 'children': [1], 'extensions': {'KHR_lights_punctual': {'light': 0}}},
                      {'mesh': 0, 'translation': [-7, 0, 0]}],
        })
        self.obj['position'][0] = -0.9
        second = deepcopy(self.obj)
        second.update(name='Second', position=[0.9, 0, 0], rotation=[0, 90, 0], scale=0.75)
        second['material']['color'] = '#14EF14'
        self.spec['objects'].append(second)
        self.p['media'] *= 2
        self.p['meshes'] *= 2
        image = self.still()
        np.testing.assert_allclose(image[5, 5], [23, 38, 57], atol=3)
        y, x = red_pixels(image)
        self.assertAlmostEqual(x.mean(), 71, delta=3)
        self.assertAlmostEqual(np.ptp(y), 56, delta=4)
        r, g, b = np.moveaxis(image.astype(int), -1, 0)
        y, x = np.where((g > r + 45) & (g > b + 45))
        self.assertAlmostEqual(x.mean(), 121, delta=4)
        self.assertAlmostEqual(np.ptp(y), 44, delta=4)
        self.assertLess(np.ptp(x), 12)
        doc, _ = exported(self.out / 'scene.glb')
        self.assertEqual(sum('mesh' in n for n in doc['nodes']), 2)
        self.assertNotIn('animations', doc)
        self.assertNotIn('cameras', doc)
        self.assertNotIn('KHR_lights_punctual', doc.get('extensionsUsed', []))
        self.assertNotIn(str(self.base), json.dumps(doc))

    def test_deformed_time_zero_normalization_and_skin_animation_survive_reuse_at_another_fps(self):
        box(self.mesh, animated=True)
        self.spec['frame'] = 1
        _, x = red_pixels(self.still())
        self.assertAlmostEqual(x.mean(), 123, delta=3)
        saved = self.out / 'scene.glb'
        doc, times = exported(saved)
        skin, = doc['skins']
        animation, = doc['animations']
        self.assertIn('WEIGHTS_0', doc['meshes'][0]['primitives'][0]['attributes'])
        channel = next(c for c in animation['channels'] if c['target']['node'] in skin['joints']
                       and c['target']['path'] == 'translation')
        sampler = animation['samplers'][channel['sampler']]
        self.assertEqual(sampler.get('interpolation', 'LINEAR'), 'LINEAR')
        np.testing.assert_allclose(times(sampler['input']), [0, 0.5])
        self.p.update(meshes=[str(saved)], media=[str(self.out / 'render.png')])
        self.out = self.base / 'nested'
        self.spec['fps'] = 4
        _, x = red_pixels(self.still())
        self.assertAlmostEqual(x.mean(), 109.5, delta=3)

    @unittest.skipUnless(FFMPEG, 'requires FFmpeg 6+ with VP9')
    def test_webm_orbit_reaches_endpoint_and_floor_only_appears_in_render(self):
        from clips import frames

        self.spec.update(output='video', floor=True)
        self.spec['camera']['orbit'] = 90
        self.p.update(ffmpeg=FFMPEG, fps=2, duration=1)
        output = self.worker()
        self.assertEqual((output['fps'], output['duration']), (2, 1))
        front, side = frames(self.p, str(self.out / output['file']))
        self.assertGreater(np.ptp(red_pixels(front[48:72])[1]), 22)
        self.assertLess(np.ptp(red_pixels(side[48:72])[1]), 12)
        self.assertGreater(float(front[-6, :24].mean()), float(front[5, :24].mean()) + 30)
        doc, _ = exported(self.out / 'scene.glb')
        self.assertEqual(sum('mesh' in n for n in doc['nodes']), 1)
        self.assertNotIn('cameras', doc)


if __name__ == '__main__':
    unittest.main()
