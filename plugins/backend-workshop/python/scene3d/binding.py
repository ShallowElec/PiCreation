"""Fit a humanoid armature and transfer sampled joint directions without stretching the mesh."""

import bpy
from mathutils import Matrix, Quaternion, Vector
import numpy as np

from worker import fail


_NAMES = ('hips', 'chest', 'neck', 'head', 'leftShoulder', 'leftElbow', 'leftWrist',
          'rightShoulder', 'rightElbow', 'rightWrist', 'leftHip', 'leftKnee', 'leftAnkle',
          'leftToe', 'rightHip', 'rightKnee', 'rightAnkle', 'rightToe')
_PARENTS = (-1, 0, 1, 2, 1, 4, 5, 1, 7, 8, 0, 10, 11, 12, 0, 14, 15, 16)
_CHILDREN = tuple(tuple(j for j, parent in enumerate(_PARENTS) if parent == i) for i in range(len(_NAMES)))
_MIRROR = (0, 1, 2, 3, 7, 8, 9, 4, 5, 6, 14, 15, 16, 17, 10, 11, 12, 13)
_TEMPLATE = np.array([
    [0, 1, 0], [0, 1.44, 0], [0, 1.68, 0], [0, 1.93, 0],
    [.25, 1.56, 0], [.5, 1.29, 0], [.65, .98, 0],
    [-.25, 1.56, 0], [-.5, 1.29, 0], [-.65, .98, 0],
    [.14, .99, 0], [.16, .54, .03], [.16, .1, 0], [.16, .03, .17],
    [-.14, .99, 0], [-.16, .54, .03], [-.16, .1, 0], [-.16, .03, .17],
], dtype=np.float32)


def _blender(points, error):
    # Convert glTF Y-up to Blender Z-up. Branch joints need two independent axes for twist.
    if points.shape[-2:] != (len(_NAMES), 3) or not np.isfinite(points).all():
        fail(error)
    points = points[..., [0, 2, 1]]
    points[..., 1] *= -1
    spans = points[..., 1:, :] - points[..., _PARENTS[1:], :]
    if (np.linalg.norm(spans, axis=-1) < 1e-5).any():
        fail(error)
    for i in (0, 1):
        top, left, right = _CHILDREN[i]
        up = points[..., top, :] - points[..., i, :]
        side = points[..., left, :] - points[..., right, :]
        if (np.linalg.norm(np.cross(side, up), axis=-1) < 1e-6).any():
            fail(error)
    return points


def _geometry(root):
    bpy.context.view_layer.update()
    parts = []
    for obj in root.children_recursive:
        anim = obj.animation_data
        if obj.type == 'ARMATURE' or (anim and (anim.action or anim.nla_tracks or anim.drivers)):
            fail(45)
        if obj.type != 'MESH':
            continue
        mesh = obj.data
        if (mesh.shape_keys or any(m.type == 'ARMATURE' for m in obj.modifiers)
                or any(name in obj.vertex_groups for name in _NAMES)):
            fail(45)
        if len(mesh.loops) != 3 * len(mesh.polygons) or not any(face.area > 0 for face in mesh.polygons):
            fail(46)
        world = obj.matrix_world.copy()
        if world.to_3x3().determinant() == 0:
            fail(46)
        points = np.empty((len(mesh.vertices), 3), dtype=np.float32)
        mesh.vertices.foreach_get('co', points.ravel())
        matrix = np.asarray(world, dtype=np.float32)
        points @= matrix[:3, :3].T
        points += matrix[:3, 3]
        if not np.isfinite(points).all():
            fail(46)
        parts.append((obj, world, points))
    if not parts:
        fail(46)
    return parts


def _fit(parts, manual):
    low = np.min([p.min(axis=0) for _, _, p in parts], axis=0)
    high = np.max([p.max(axis=0) for _, _, p in parts], axis=0)
    width, depth, height = high - low
    # A rotated plane can have three nonzero extents. Test thickness in its thinnest direction.
    count = sum(len(p) for _, _, p in parts)
    mean = sum(p.sum(axis=0, dtype=np.float64) for _, _, p in parts) / count
    moment = sum(np.einsum('ni,nj->ij', p, p, dtype=np.float64) for _, _, p in parts) / count
    if height < .35 * max(width, depth) or np.linalg.eigvalsh(moment - np.outer(mean, mean))[0] < 1e-10:
        fail(46)
    if manual:
        joints = np.asarray(manual, dtype=np.float32)
    else:
        joints = _TEMPLATE * (height / 2)
        joints[:, 0] = np.clip(joints[:, 0], -width / 2, width / 2)
    joints = _blender(joints, 46)
    margin = .15 * height
    if ((joints < low - margin).any() or (joints > high + margin).any()
            or np.ptp(joints[:, 2]) < height / 4):
        fail(46)
    return joints, height


def _armature(root, joints, tips):
    data = bpy.data.armatures.new('Humanoid')
    arm = bpy.data.objects.new('Humanoid', data)
    arm.parent = root
    bpy.context.scene.collection.objects.link(arm)
    selected = bpy.context.selected_objects
    active = bpy.context.view_layer.objects.active
    for obj in selected:
        obj.select_set(False)
    arm.select_set(True)
    bpy.context.view_layer.objects.active = arm
    bpy.ops.object.mode_set(mode='EDIT')
    try:
        for i, name in enumerate(_NAMES):
            bone = data.edit_bones.new(name)
            bone.head, bone.tail = joints[i], tips[i][0]
            parent = _PARENTS[i]
            if parent >= 0:
                bone.parent = data.edit_bones[_NAMES[parent]]
                bone.use_connect = _CHILDREN[parent][0] == i
    finally:
        bpy.ops.object.mode_set(mode='OBJECT')
        arm.select_set(False)
        for obj in selected:
            obj.select_set(True)
        bpy.context.view_layer.objects.active = active
    return arm


def _skin(obj, points, joints, tips, height):
    # Vertex groups store weights on mesh data; glTF instances can occupy different limbs.
    if obj.data.users > 1:
        obj.data = obj.data.copy()
    groups = [obj.vertex_groups.new(name=name) for name in _NAMES]
    # Distance to bone segments works across disconnected clothing and split UV seams. Limit
    # working memory and keep the glTF four-influence budget, with exact 8-bit partition of unity.
    for start in range(0, len(points), 32768):
        block = points[start:start + 32768]
        distance = np.full((len(block), len(joints)), np.inf, dtype=np.float32)
        for i, ends in enumerate(tips):
            offset = block - joints[i]
            for end in ends:
                axis = end - joints[i]
                t = np.clip(np.einsum('ij,j->i', offset, axis) / (axis @ axis), 0, 1)
                delta = offset - t[:, None] * axis
                np.minimum(distance[:, i], np.einsum('ij,ij->i', delta, delta), out=distance[:, i])
        indices = distance.argsort(axis=1, kind='stable')[:, :4]
        nearest = np.take_along_axis(distance, indices, axis=1)
        weights = np.exp((nearest[:, :1] - nearest) / (2 * (.035 * height) ** 2))
        weights = np.rint(weights * (255 / weights.sum(axis=1, keepdims=True))).astype(np.int32)
        weights[:, 0] += 255 - weights.sum(axis=1, dtype=np.int32)
        # Batch equal weights into a single RNA call rather than tagging the graph per vertex.
        codes = (indices * 256 + weights).ravel()
        order = codes.argsort(kind='stable')
        for batch in np.split(order, np.flatnonzero(np.diff(codes[order])) + 1):
            group, weight = divmod(int(codes[batch[0]]), 256)
            if weight:
                groups[group].add((start + batch // 4).tolist(), weight / 255, 'REPLACE')


def _frame(points, i):
    top, left, right = _CHILDREN[i]
    up = (points[top] - points[i]).normalized()
    front = (points[left] - points[right]).cross(up).normalized()
    return Matrix((up.cross(front), up, front)).transposed().to_quaternion()


def retarget(arm, rig, poses):
    """Bake full-rate glTF joint samples onto a bound character, in its own rest space."""
    scene = bpy.context.scene
    if poses.shape != (scene.frame_end, len(_NAMES), 3):
        fail(41)
    samples = _blender(poses, 41)
    if rig['mirror']:
        samples = samples[:, _MIRROR, :]
        samples[:, :, 0] *= -1
    bones = [arm.pose.bones[name] for name in _NAMES]
    rest = [bone.bone.head_local.copy() for bone in bones]
    basis = [bone.bone.matrix_local.to_quaternion() for bone in bones]
    frames = [_frame(rest, i).conjugated() for i in (0, 1)]
    strength = rig['strength']
    if rig['travel']:
        # Preserve relative hip displacement, not the camera framing or the performer's size.
        spine = np.linalg.norm(np.diff(samples[:, :3], axis=1), axis=2).sum(axis=1)
        length = sum((rest[i + 1] - rest[i]).length for i in (0, 1))
        travel = (samples[:, 0] - samples[0, 0]) * (length * strength / np.median(spine))
    previous = [Quaternion() for _ in bones]
    for f, sample in enumerate(samples, 1):
        pose = [Vector(point) for point in sample]
        absolute = {-1: Quaternion()}
        for i, children in enumerate(_CHILDREN):
            if not children:
                continue  # End joints inherit orientation; the capture has no finger/toe roll.
            parent = absolute[_PARENTS[i]]
            if len(children) > 1:
                absolute[i] = _frame(pose, i) @ frames[i]
                delta = parent.conjugated() @ absolute[i]
            else:
                child = children[0]
                goal = parent.conjugated() @ (pose[child] - pose[i])
                delta = (rest[child] - rest[i]).rotation_difference(goal)
                absolute[i] = parent @ delta
            # Solve at full strength before scaling each local angle, avoiding double compensation
            # for the parent's motion. Blender's channel axes follow the edit bone, not world XYZ.
            local = basis[i].conjugated() @ delta @ basis[i]
            if local.dot(previous[i]) < 0:
                local.negate()
            previous[i] = local
            bones[i].rotation_quaternion = local if strength == 1 else Quaternion(local.axis, local.angle * strength)
            bones[i].keyframe_insert(data_path='rotation_quaternion', frame=f)
        if rig['travel']:
            bones[0].location = basis[0].conjugated() @ Vector(travel[f - 1])
            bones[0].keyframe_insert(data_path='location', frame=f)
    scene.frame_set(1)


def bind(root, rig, p):
    """Bind the normalized static meshes before placement, keeping their original geometry and UVs."""
    parts = _geometry(root)
    joints, height = _fit(parts, rig['joints'])
    # A Blender bone starts at the exported joint. Give terminal joints a short tip along the limb.
    tips = [[joints[c] for c in children] or [joints[i] + .25 * (joints[i] - joints[_PARENTS[i]])]
            for i, children in enumerate(_CHILDREN)]
    arm = _armature(root, joints, tips)
    for obj, world, points in parts:
        _skin(obj, points, joints, tips, height)
        # The GLB exporter expects a direct armature parent. Keep nested normalization in the
        # parent inverse so the armature modifier and the mesh continue to share placement.
        obj.parent = arm
        obj.matrix_parent_inverse = world
        obj.matrix_basis = Matrix.Identity(4)
        obj.modifiers.new('Skin', 'ARMATURE').object = arm
    bpy.context.view_layer.update()
    if 'motion' in rig:
        from scene3d.capture import track
        retarget(arm, rig, track(p, rig))
    return arm
