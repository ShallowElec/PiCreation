"""Preflight and run one offline scene job. Preflight never initializes Blender or a pose model."""

import json
import os
from pathlib import Path
import re
import struct
from tempfile import TemporaryDirectory

from worker import fail, output_path, progress
from scene3d import capture, material


_EXTENSIONS = {'KHR_materials_specular', 'KHR_materials_ior', 'KHR_materials_emissive_strength',
               'KHR_materials_unlit', 'KHR_texture_transform', 'KHR_lights_punctual'}


def _number(value, low, high):
    return type(value) in (float, int) and low <= value <= high


def _integer(value, low, high):
    return type(value) is int and low <= value <= high


def _vector(value, limit=20):
    return isinstance(value, list) and len(value) == 3 and all(_number(x, -limit, limit) for x in value)


def _color(value):
    return isinstance(value, str) and re.fullmatch('#[0-9A-Fa-f]{6}', value)


def _parameters(p):
    s = p['spec']
    objects, camera, lights = s['objects'], s['camera'], s['lights']
    if not (isinstance(objects, list) and 1 <= len(objects) <= 6 and len(objects) == len(p['meshes'])
            and isinstance(lights, list) and len(lights) <= 3 and _number(s['ambient'], 0, 3)
            and _color(s['background']) and type(s['floor']) is bool and s['output'] in ('image', 'video')
            and _integer(s['fps'], 1, 30) and _integer(s['seconds'], 1, 12)
            and _integer(s['frame'], 0, s['fps'] * s['seconds'] - 1)
            and _number(camera['fov'], 10, 100) and _number(camera['orbit'], -360, 360)
            and _vector(camera['position']) and _vector(camera['target'])
            and camera['position'][::2] != camera['target'][::2]):
        fail(4)
    video = s['output'] == 'video'
    if not all(_integer(s[k], 128, 1920) and s[k] % 2 == 0 and s[k] == p[k] for k in ('width', 'height')):
        fail(3)
    if video and (p.get('fps') != s['fps'] or p.get('duration') != s['seconds']):
        fail(3)
    for light in lights:
        if not (_vector(light['position']) and any(light['position']) and _color(light['color'])
                and _number(light['power'], 0, 20)):
            fail(4)
    index = len(objects)
    placements = p.get('meshPlacements')
    if 'meshPlacements' in p and not (isinstance(placements, list) and len(placements) == index):
        fail(4)
    rig = None
    for i, obj in enumerate(objects):
        name, mat = obj['name'], obj['material']
        if not (isinstance(name, str) and 1 <= len(name) <= 60 and name.strip() == name
                and len(name.splitlines()) == 1 and _vector(obj['position']) and _vector(obj['rotation'], 360)
                and _number(obj['scale'], 0.01, 10) and type(obj.get('autoLevel', False)) is bool
                and _color(mat['color']) and _number(mat['relief'], 0, 2)
                and all(key not in mat or _number(mat[key], 0, 1) for key in ('metalness', 'roughness'))):
            fail(4)
        if 'replaceSurface' in mat and not (mat['replaceSurface'] is True and
                                            {'texture', 'metalness', 'roughness'} <= mat.keys()):
            fail(4)
        placement = placements[i] if placements else None
        if placement is not None and not (obj.get('autoLevel') and 'rig' not in obj
                and isinstance(placement, dict) and placement.keys() == {'rotation', 'position'}
                and _vector(placement['rotation'], 360) and _vector(placement['position'], 5)):
            fail(4)
        if 'texture' in mat:
            if type(mat['texture']) is not int or mat['texture'] != index:
                fail(4)
            index += 1
        if 'rig' in obj:
            if rig is not None:
                fail(4)
            rig = obj['rig']
            joints = rig['joints']
            if not (isinstance(joints, list) and len(joints) in (0, 18) and all(_vector(v, 3) for v in joints)
                    and _number(rig['strength'], 0, 2) and type(rig['mirror']) is type(rig['travel']) is bool):
                fail(4)
    motion = rig is not None and 'motion' in rig
    if motion:
        if type(rig['motion']) is not int or rig['motion'] != index:
            fail(4)
        index += 1
    if index != len(p['media']):
        fail(4)
    if (motion or video) and not p['ffmpeg']:
        fail(7)


def _embedded(node):
    # The importer can resolve even relative file URIs. Reject them everywhere, including extensions.
    if (node.keys() & {'uri', 'script', 'scripts', 'extras'} or not node.get('extensions', {}).keys() <= _EXTENSIONS
            or any(not set(node.get(k, [])) <= _EXTENSIONS for k in ('extensionsUsed', 'extensionsRequired'))):
        raise ValueError
    return node


def _objects_only(doc, data):
    # Blender fabricates a Principled material for bare vertex paint. Supply the same
    # fallback as an unassigned mesh before that distinction is lost on import.
    fallback = None
    for mesh in doc['meshes']:
        for primitive in mesh['primitives']:
            if 'material' not in primitive and 'COLOR_0' in primitive['attributes']:
                if fallback is None:
                    materials = doc.setdefault('materials', [])
                    fallback = len(materials)
                    materials.append({'pbrMetallicRoughness': {'metallicFactor': 0, 'roughnessFactor': 0.6}})
                primitive['material'] = fallback
    if fallback is None and not any('camera' in n or 'KHR_lights_punctual' in n.get('extensions', {}) for n in doc['nodes']):
        return data
    # Keep transforms and children, but not a second camera or light rig.
    doc.pop('cameras', None)
    for node in doc['nodes']:
        node.pop('camera', None)
        node.get('extensions', {}).pop('KHR_lights_punctual', None)
    doc.get('extensions', {}).pop('KHR_lights_punctual', None)
    for key in ('extensionsUsed', 'extensionsRequired'):
        if 'KHR_lights_punctual' in doc.get(key, []):
            doc[key].remove('KHR_lights_punctual')
    data = json.dumps(doc, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode('utf-8')
    return data + b' ' * (-len(data) % 4)


def _linearize_bake(doc, stream, length):
    # Blender 4.5's SCENE exporter marks every two-key bake STEP, even for moving joints.
    # Omit that override for our sampled motion: glTF defaults to LINEAR, including when
    # reused at a different FPS. Shortening the JSON leaves the binary chunk untouched.
    changed = False
    for clip in doc.get('animations', []):
        for sampler in clip['samplers']:
            if sampler.get('interpolation') == 'STEP':
                del sampler['interpolation']
                changed = True
    if changed:
        data = json.dumps(doc, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode('utf-8')
        if len(data) > length:
            fail(32)
        stream.seek(20)
        stream.write(data.ljust(length, b' '))


def _mesh(path, destination=None, *, finalize=False):
    """Only let Blender open a job-private snapshot of the exact embedded document we inspected."""
    error = 32 if finalize else 30
    try:
        with open(path, 'r+b' if finalize else 'rb') as source:
            magic, version, size, length, kind = struct.unpack('<4sIII4s', source.read(20))
            if not (magic == b'glTF' and version == 2 and size == os.fstat(source.fileno()).st_size <= 96 * 1024**2
                    and kind == b'JSON' and 0 < length <= 4 * 1024**2 and length % 4 == 0):
                fail(error)
            data = source.read(length)
            doc = json.loads(data.decode('utf-8'), object_hook=_embedded)
            binary, kind = struct.unpack('<I4s', source.read(8))
            if not (kind == b'BIN\0' and binary % 4 == 0 and 28 + length + binary == size
                    and doc['asset']['version'] == '2.0' and len(doc['buffers']) == 1
                    and 0 < doc['buffers'][0]['byteLength'] <= binary <= doc['buffers'][0]['byteLength'] + 3
                    and len(doc['scenes']) == 1 and doc.get('scene', 0) == 0 and doc['nodes'] and doc['meshes']
                    and all(m['primitives'] and all(t.get('mode', 4) == 4 and 'POSITION' in t['attributes']
                                                   for t in m['primitives']) for m in doc['meshes'])
                    and all(i['mimeType'] in ('image/png', 'image/jpeg') and type(i['bufferView']) is int
                            for i in doc.get('images', []))):
                fail(error)
            if finalize:
                _linearize_bake(doc, source, length)
            elif destination is not None:
                data = _objects_only(doc, data)
                with destination.open('xb') as copy:
                    copy.write(struct.pack('<4sIII4s', magic, version, 28 + len(data) + binary, len(data), b'JSON'))
                    copy.write(data)
                    copy.write(struct.pack('<I4s', binary, kind))
                    while binary:
                        block = source.read(min(binary, 1024**2))
                        if not block:
                            fail(error)
                        copy.write(block)
                        binary -= len(block)
            return bool(doc.get('skins')), bool(doc.get('animations'))
    except (OSError, ValueError, TypeError, AttributeError, KeyError, IndexError, RecursionError, struct.error):
        fail(error)


def inspect(p):
    try:
        _parameters(p)
    except (KeyError, TypeError):
        fail(4)
    if p['check']:
        for path in p['meshes']:
            _mesh(path)
    material.inspect(p)
    capture.inspect(p)


def run(p):
    try:
        from scene3d import renderer
    except (ImportError, OSError):
        fail(34)
    scene = renderer.setup(p)
    progress(0.05)
    with TemporaryDirectory(dir=p['dir']) as scratch:
        staging = Path(scratch) / 'source.glb'
        placements = p.get('meshPlacements')
        for i, (obj, path) in enumerate(zip(p['spec']['objects'], p['meshes'], strict=True)):
            _mesh(path, staging)
            renderer.place(scene, staging, obj, p, placement=placements[i] if placements else None)
            staging.unlink()
        progress(0.32)
        target = output_path(p['dir'], 'scene.glb', 'glb')
        skinned, animated = renderer.export(scene, target)
        skins, clips = _mesh(target, finalize=True)
        if (skinned and not skins) or (animated and not clips):
            fail(32)
        progress(0.4)
        output = renderer.render(scene, p, Path(scratch))
    progress(1)
    return {'outputs': [output], 'mesh': target.name}
