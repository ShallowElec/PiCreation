"""Exercise actual Blender skin deformation and the scene exporter with measured poses."""

import json
import math
import struct
import sys
import tempfile
import unittest
from pathlib import Path

import bpy
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scene3d import renderer
from scene3d.binding import bind, retarget


# Straight arms in glTF coordinates; the motion bends just the left elbow by 90 degrees.
REST = np.array([
    [0, 1, 0], [0, 1.4, 0], [0, 1.65, 0], [0, 1.93, 0],
    [.2, 1.5, 0], [.45, 1.5, 0], [.7, 1.5, 0],
    [-.2, 1.5, 0], [-.45, 1.5, 0], [-.7, 1.5, 0],
    [.15, 1, 0], [.15, .55, 0], [.15, .1, 0], [.15, .03, .15],
    [-.15, 1, 0], [-.15, .55, 0], [-.15, .1, 0], [-.15, .03, .15],
])


def motion():
    poses = np.stack([REST, REST])
    poses[1, 6] = (.45, 1.75, 0)
    poses[1] += (.3, .1, .2)
    # A smaller performer, with a non-zero position in the first video frame.
    return poses * .5 + (2, .7, 0)


def node(name, parent=None, data=None):
    obj = bpy.data.objects.new(name, data)
    bpy.context.scene.collection.objects.link(obj)
    obj.parent = parent
    return obj


def pieces(points):
    # Separate octahedra, with no common edges or faces between body parts.
    vertices, faces = [], []
    for (x, y, z), radius in points:
        start = len(vertices)
        for offset in ((1, 0, 0), (0, 1, 0), (-1, 0, 0), (0, -1, 0), (0, 0, 1), (0, 0, -1)):
            vertices.append(2 * (np.array([x, -z, y]) + radius * np.array(offset)))
        for i in range(4):
            a, b = start + i, start + (i + 1) % 4
            faces.extend([(a, b, start + 4), (b, a, start + 5)])
    mesh = bpy.data.meshes.new('Parts')
    mesh.from_pydata(vertices, [], faces)
    mesh.update()
    return mesh


def center(obj):
    evaluated = obj.evaluated_get(bpy.context.evaluated_depsgraph_get())
    return np.mean([evaluated.matrix_world @ v.co for v in evaluated.data.vertices], axis=0)


class Binding(unittest.TestCase):
    def setUp(self):
        self.scene = renderer.setup(dict(width=128, height=128, seed=1, spec=dict(output='video', fps=2, seconds=1)))
        self.root = node('Character')
        self.parts = node('Normalize', self.root)
        self.parts.scale = (.5, .5, .5)
        self.body = node('Body', self.parts, pieces(
            (point, .07 if i == 3 else .03) for i, point in enumerate(REST) if i not in (6, 9)))
        # The two instances have identical geometry but need opposite weights.
        hand = pieces([((0, 0, 0), .03)])
        self.left = node('Left', self.parts, hand)
        self.left.location = (1.4, 0, 3)
        self.right = node('Right', self.parts, hand)
        self.right.location = (-1.4, 0, 3)
        self.rig = dict(joints=REST.tolist(), strength=1, travel=True, mirror=False)

    def test_auto_fit_weights_every_vertex_of_every_piece_without_moving_them(self):
        arm = bind(self.root, dict(self.rig, joints=[]), {})
        np.testing.assert_allclose(arm.data.bones['rightToe'].head_local, (-.16, -.17, .03), atol=1e-5)
        np.testing.assert_allclose(arm.data.bones['leftWrist'].head_local, (.65, 0, .98), atol=1e-5)
        for obj in self.left, self.right, self.body:
            for vertex in obj.data.vertices:
                self.assertLessEqual(len(vertex.groups), 4)
                self.assertAlmostEqual(sum(g.weight for g in vertex.groups), 1, places=6)
        np.testing.assert_allclose(center(self.left), (.7, 0, 1.5), atol=1e-5)
        np.testing.assert_allclose(center(self.right), (-.7, 0, 1.5), atol=1e-5)

    def test_captured_pose_deforms_the_correct_hand_and_follows_placement_once(self):
        arm = bind(self.root, self.rig, {})
        retarget(arm, self.rig, motion())
        np.testing.assert_allclose(center(self.left), (.7, 0, 1.5), atol=1e-5)
        self.root.scale = (2, 2, 2)
        self.root.rotation_euler.z = math.pi / 2
        self.root.location = (1, 0, .5)
        self.scene.frame_set(2)
        np.testing.assert_allclose(center(self.left), (1.4, 1.5, 4.2), atol=.01)
        np.testing.assert_allclose(center(self.right), (1.4, -.8, 3.7), atol=.01)

    def test_mirror_exchanges_limbs_and_strength_scales_joint_angles_without_travel(self):
        arm = bind(self.root, self.rig, {})
        for strength in (0, .5, 2):
            with self.subTest(strength=strength):
                retarget(arm, dict(self.rig, travel=False, mirror=True, strength=strength), motion())
                self.scene.frame_set(2)
                angle = math.pi / 2 * strength
                expected = (-.45 - .25 * math.cos(angle), 0, 1.5 + .25 * math.sin(angle))
                np.testing.assert_allclose(center(self.right), expected, atol=.01)
                np.testing.assert_allclose(center(self.left), (.7, 0, 1.5), atol=.01)

    def test_turning_the_body_does_not_rotate_each_child_twice(self):
        arm = bind(self.root, self.rig, {})
        poses = np.stack([REST, REST])
        poses[1, :, 0], poses[1, :, 2] = REST[:, 2], -REST[:, 0]
        retarget(arm, self.rig, poses)
        self.scene.frame_set(2)
        np.testing.assert_allclose(center(self.left), (0, .7, 1.5), atol=1e-5)
        np.testing.assert_allclose(center(self.right), (0, -.7, 1.5), atol=1e-5)

    def test_glb_contains_joint_weights_and_rotations_starting_at_zero(self):
        arm = bind(self.root, self.rig, {})
        retarget(arm, self.rig, motion())
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'scene.glb'
            renderer.export(self.scene, path)
            glb = path.read_bytes()
        end = 20 + struct.unpack_from('<I', glb, 12)[0]
        doc = json.loads(glb[20:end])
        names = [n.get('name') for n in doc['nodes']]
        elbow = names.index('leftElbow')
        self.assertIn(elbow, doc['skins'][0]['joints'])
        self.assertIn(names.index('leftWrist'), doc['nodes'][elbow]['children'])
        for mesh in doc['meshes']:
            for prim in mesh['primitives']:
                self.assertTrue({'JOINTS_0', 'WEIGHTS_0'} <= prim['attributes'].keys())

        def floats(index, width):
            acc = doc['accessors'][index]
            view = doc['bufferViews'][acc['bufferView']]
            offset = end + 8 + view.get('byteOffset', 0) + acc.get('byteOffset', 0)
            return np.frombuffer(glb, '<f4', acc['count'] * width, offset).reshape(-1, width)

        animation = doc['animations'][0]
        channel = next(c for c in animation['channels'] if c['target'] == {'node': elbow, 'path': 'rotation'})
        sampler = animation['samplers'][channel['sampler']]
        np.testing.assert_allclose(floats(sampler['input'], 1).ravel(), [0, .5], atol=1e-6)
        start, finish = floats(sampler['output'], 4)
        self.assertAlmostEqual(abs(start @ finish), math.sqrt(.5), places=5)

    def test_an_existing_skin_is_not_rebound(self):
        bind(self.root, self.rig, {})
        with self.assertRaises(SystemExit) as raised:
            bind(self.root, self.rig, {})
        self.assertEqual(raised.exception.code, 45)

    def test_coincident_joints_or_flat_geometry_cannot_be_bound(self):
        joints = REST.copy()
        joints[6] = joints[5]
        with self.assertRaises(SystemExit) as raised:
            bind(self.root, dict(self.rig, joints=joints.tolist()), {})
        self.assertEqual(raised.exception.code, 46)
        self.parts.scale.y = 0
        with self.assertRaises(SystemExit) as raised:
            bind(self.root, self.rig, {})
        self.assertEqual(raised.exception.code, 46)

    def test_collapsed_capture_does_not_produce_a_misleading_rest_clip(self):
        arm = bind(self.root, self.rig, {})
        with self.assertRaises(SystemExit) as raised:
            retarget(arm, self.rig, np.zeros((2, 18, 3)))
        self.assertEqual(raised.exception.code, 41)


if __name__ == '__main__':
    unittest.main()
