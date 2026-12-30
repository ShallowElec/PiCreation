"""Assemble reusable Y-up GLBs, then render the recipe's stage with CPU Cycles."""

from math import pi, radians
import re

import bpy
import addon_utils
from mathutils import Color, Matrix, Vector
import numpy as np
from PIL import Image

from clips import encode
from scene3d import binding, material
from worker import fail, output_path, picture, progress


def _point(v):
    # Blender's glTF importer converts +Y up, +Z forward to +Z up, -Y forward.
    return Vector((v[0], -v[2], v[1]))


def _linear(color):
    return Color(tuple(c / 255 for c in bytes.fromhex(color[1:]))).from_srgb_to_scene_linear()


def _object(scene, name, data=None):
    obj = bpy.data.objects.new(name, data)
    scene.collection.objects.link(obj)
    return obj


def setup(p):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.context.preferences.filepaths.use_scripts_auto_execute = False
    bpy.context.preferences.system.use_online_access = False
    for module in ('cycles', 'io_scene_gltf2'):
        if not addon_utils.check(module)[1] and not addon_utils.enable(module, default_set=True):
            fail(34)
    scene = bpy.context.scene
    video = p['spec']['output'] == 'video'
    render = scene.render
    render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = 8 if video else 16
    scene.cycles.max_bounces = 3
    scene.cycles.seed = p['seed'] & 0x7fffffff
    scene.cycles.denoising_use_gpu = False
    render.use_persistent_data = video
    render.resolution_x, render.resolution_y = p['width'], p['height']
    render.resolution_percentage = 100
    render.fps, render.fps_base = p['spec']['fps'], 1
    scene.frame_start, scene.frame_end = 1, render.fps * p['spec']['seconds']
    scene.view_settings.view_transform = 'Standard'
    render.dither_intensity = 0
    render.use_stamp_filename = False
    render.use_stamp_date = False
    render.use_stamp_render_time = False
    render.image_settings.file_format = 'PNG'
    render.image_settings.color_mode = 'RGB'
    render.image_settings.color_depth = '8'
    render.image_settings.compression = 5 if video else 50
    return scene


def _start_at_one(action):
    # Imported keys start at seconds * fps. Move each slot once, even when a clip drives many nodes.
    for layer in action.layers:
        for strip in layer.strips:
            for bag in strip.channelbags:
                for curve in bag.fcurves:
                    keys = curve.keyframe_points
                    co = np.empty(2 * len(keys), dtype=np.float32)
                    keys.foreach_get('co', co)
                    co[::2] += 1
                    keys.foreach_set('co', co)
                    curve.update()


def _normalize(anchor, objects):
    # Use the deformed positions at t=0, not a rotated local AABB or an armature's rest bounds.
    graph = bpy.context.evaluated_depsgraph_get()
    low, high = np.full(3, np.inf), np.full(3, -np.inf)
    for obj in objects:
        if obj.type != 'MESH':
            continue
        mesh = obj.evaluated_get(graph)
        vertices = mesh.data.vertices
        if not vertices or not mesh.data.polygons:
            fail(31)
        points = np.empty((len(vertices), 3), dtype=np.float32)
        vertices.foreach_get('co', points.ravel())
        matrix = np.asarray(mesh.matrix_world, dtype=np.float32)
        points @= matrix[:3, :3].T
        low = np.minimum(low, points.min(axis=0) + matrix[:3, 3])
        high = np.maximum(high, points.max(axis=0) + matrix[:3, 3])
    extent = float((high - low).max())
    if not np.isfinite(extent) or extent <= 0:
        fail(31)
    scale = 2 / extent
    center = (low + high) * 0.5
    center[2] = low[2]
    anchor.scale = (scale,) * 3
    anchor.location = -center * scale
    bpy.context.view_layer.update()


def _transform(obj):
    # Three's intrinsic XYZ order is Rx Ry Rz, expressed here in Blender's basis.
    x, y, z = map(radians, obj['rotation'])
    return (Matrix.Translation(_point(obj['position'])) @ Matrix.Rotation(x, 4, 'X')
            @ Matrix.Rotation(y, 4, 'Z') @ Matrix.Rotation(-z, 4, 'Y'))


def place(scene, path, obj, p, *, placement):
    before, actions = set(scene.objects), set(bpy.data.actions)
    scene.frame_set(1)
    try:
        result = bpy.ops.import_scene.gltf(filepath=str(path), import_pack_images=True,
                                           import_scene_extras=False, import_scene_as_collection=False,
                                           disable_bone_shape=True, bone_heuristic='BLENDER')
    except RuntimeError:
        fail(30)
    if 'FINISHED' not in result:
        fail(30)
    for action in bpy.data.actions:
        if action not in actions:
            _start_at_one(action)
    imported = [item for item in scene.objects if item not in before]
    root = _object(scene, re.sub(r'[\\/:\x00-\x1f]|\.\.', '_', obj['name']))
    # Keep the normalization outside animated nodes so a translation key cannot overwrite it.
    anchor = _object(scene, 'Normalize')
    anchor.parent = root
    for item in imported:
        if item.parent is None:
            item.parent = anchor
    scene.frame_set(1)
    _normalize(anchor, imported)
    material.apply(root, obj['material'], p)
    if 'rig' in obj:
        binding.bind(root, obj['rig'], p)
    transform = _transform(obj) @ Matrix.Scale(obj['scale'], 4)
    root.matrix_world = transform @ _transform(placement) if placement else transform
    scene.frame_set(1)


def export(scene, path):
    # Export before adding the floor, lights and orbit camera. SCENE bakes all active actions together,
    # retaining their armatures and skin weights instead of evaluating the mesh into one frozen pose.
    scene.frame_set(1)
    animated = bool(bpy.data.actions)
    skinned = any(obj.type == 'ARMATURE' for obj in scene.objects)
    try:
        result = bpy.ops.export_scene.gltf(
            filepath=str(path), export_format='GLB', export_yup=True, export_apply=False, export_extras=False,
            export_skins=True, export_animations=animated, export_animation_mode='SCENE',
            export_anim_scene_split_object=False, export_anim_slide_to_zero=True, export_current_frame=True,
            export_rest_position_armature=True, export_optimize_animation_keep_anim_object=True)
    except RuntimeError:
        fail(32)
    if 'FINISHED' not in result:
        fail(32)
    return skinned, animated


def _stage(scene, spec):
    world = bpy.data.worlds.new('Stage')
    scene.world = world
    world.use_nodes = True
    tree = world.node_tree
    tree.nodes.clear()
    light_path = tree.nodes.new('ShaderNodeLightPath')
    sky = tree.nodes.new('ShaderNodeBackground')
    sky.inputs['Color'].default_value = (*_linear(spec['background']), 1)
    ambient = tree.nodes.new('ShaderNodeBackground')
    ambient.inputs['Color'].default_value = (1, 1, 1, 1)
    # World emits radiance over a hemisphere; the viewport's ambient intensity is irradiance.
    ambient.inputs['Strength'].default_value = spec['ambient'] / pi
    mix = tree.nodes.new('ShaderNodeMixShader')
    tree.links.new(light_path.outputs['Is Camera Ray'], mix.inputs[0])
    tree.links.new(ambient.outputs[0], mix.inputs[1])
    tree.links.new(sky.outputs[0], mix.inputs[2])
    tree.links.new(mix.outputs[0], tree.nodes.new('ShaderNodeOutputWorld').inputs['Surface'])
    for light in spec['lights']:
        sun = bpy.data.lights.new('Sun', 'SUN')
        sun.energy = light['power']
        sun.color = _linear(light['color'])
        obj = _object(scene, 'Sun', sun)
        obj.location = _point(light['position'])
        obj.rotation_euler = (-obj.location).to_track_quat('-Z', 'Y').to_euler()
    if spec['floor']:
        bpy.ops.mesh.primitive_plane_add(size=200, location=(0, 0, 0))
        floor = bpy.data.materials.new('Ground')
        floor.use_nodes = True
        surface = next(node for node in floor.node_tree.nodes if node.type == 'BSDF_PRINCIPLED')
        surface.inputs['Base Color'].default_value = (*_linear('#808080'), 1)
        surface.inputs['Roughness'].default_value = 0.8
        bpy.context.object.data.materials.append(floor)
    camera = bpy.data.cameras.new('Camera')
    camera.sensor_fit = 'VERTICAL'
    camera.angle_y = radians(spec['camera']['fov'])
    camera.clip_start, camera.clip_end = 0.01, 1000
    scene.camera = _object(scene, 'Camera', camera)


def _frame(scene, camera, frame):
    scene.frame_set(frame + 1)
    target = _point(camera['target'])
    angle = radians(camera['orbit']) * frame / max(1, scene.frame_end - 1)
    offset = Matrix.Rotation(angle, 3, 'Z') @ (_point(camera['position']) - target)
    scene.camera.location = target + offset
    scene.camera.rotation_euler = (-offset).to_track_quat('-Z', 'Y').to_euler()
    try:
        if 'FINISHED' not in bpy.ops.render.render(write_still=True):
            fail(33)
    except RuntimeError:
        fail(33)


def render(scene, p, scratch):
    spec = p['spec']
    _stage(scene, spec)
    if spec['output'] == 'image':
        path = output_path(p['dir'], 'render.png', 'png')
        scene.render.filepath = str(path)
        _frame(scene, spec['camera'], spec['frame'])
        return picture(path.name, p['width'], p['height'])

    # Reuse one color-managed scratch frame. Never hold an entire clip in RAM or on disk.
    path = scratch / 'frame.png'
    scene.render.filepath = str(path)

    def frames():
        for index in range(scene.frame_end):
            _frame(scene, spec['camera'], index)
            with Image.open(path, formats=('PNG',)) as frame:
                yield np.asarray(frame)
            progress(0.4 + 0.58 * (index + 1) / scene.frame_end)

    return encode(p, 'render.webm', frames(), spec['fps'])
