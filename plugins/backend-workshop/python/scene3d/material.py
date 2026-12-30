"""Edit the workshop's opaque glTF materials without baking geometry or armatures."""

from functools import cache
from io import BytesIO
import math

import numpy as np
from PIL import Image, ImageOps

from worker import fail


_LUMA = np.array([0.2126, 0.7152, 0.0722], dtype=np.float32)


def _read(path, *, header=False):
    try:
        with Image.open(path, formats=('PNG', 'JPEG', 'WEBP')) as image:
            if getattr(image, 'n_frames', 1) != 1:
                fail(2)
            if max(image.size) > 8192 or image.width * image.height > 4096**2:
                fail(3)
            if header:
                return
            ImageOps.exif_transpose(image, in_place=True)
            rgb = image.convert('RGB')
            rgb.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
            rgb.info.clear()
            return rgb
    except Image.DecompressionBombError:
        fail(3)
    except (OSError, ValueError, SyntaxError):
        fail(2)


def inspect(p):
    for obj in p['spec']['objects']:
        if 'texture' in obj['material']:
            _read(p['media'][obj['material']['texture']], header=True)


def _linear(byte):
    x = byte / 255
    return x / 12.92 if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4


def _image(pixels, *, normal=False):
    import bpy

    # Use the same packed-file representation as Blender's GLB importer. No
    # temporary texture paths or source metadata become part of the asset.
    stream = BytesIO()
    pixels.save(stream, 'PNG')
    data = stream.getvalue()
    image = bpy.data.images.new('Relief' if normal else 'Albedo', 1, 1)
    image.pack(data=data, data_len=len(data))
    image.source = 'FILE'
    image.colorspace_settings.name = 'Non-Color' if normal else 'sRGB'
    return image


def _image_node(tree, image, uv):
    node = tree.nodes.new('ShaderNodeTexImage')
    node.image = image
    if uv:
        coords = tree.nodes.new('ShaderNodeUVMap')
        coords.uv_map = uv
        tree.links.new(coords.outputs['UV'], node.inputs['Vector'])
    return node


def _base_texture(shader):
    base = shader.inputs['Base Color']
    while base.is_linked:
        node = base.links[0].from_node
        if node.type == 'MIX':
            base = node.inputs[6]
            continue
        if node.type == 'TEX_IMAGE':
            vector = node.inputs['Vector']
            while vector.is_linked:
                coords = vector.links[0].from_node
                if coords.type == 'UVMAP':
                    return node.image, coords.uv_map
                if coords.type != 'MAPPING':
                    break
                vector = coords.inputs['Vector']
            return node.image, ''
        break
    return None, ''


def _normals(dx, dy):
    # Tangent-space normal proportional to (2*dx, 2*dy, 1). Strength stays
    # editable as glTF normalTexture.scale, not baked into the pixel range.
    scale = 127.5 / np.sqrt(dx * dx + dy * dy + 0.25)
    rgb = np.empty((*dx.shape, 3), dtype=np.uint8)
    rgb[..., 0] = np.rint(127.5 + dx * scale)
    rgb[..., 1] = np.rint(127.5 + dy * scale)
    rgb[..., 2] = np.rint(127.5 + 0.5 * scale)
    return Image.fromarray(rgb)


def _texture_normals(pixels):
    linear = np.array([_linear(i) for i in range(256)], dtype=np.float32)
    height = np.pad(linear[np.asarray(pixels)] @ _LUMA, 1, mode='edge')
    # Image rows increase downward, glTF tangent-space green points up.
    return _normals(height[1:-1, :-2] - height[1:-1, 2:], height[2:, 1:-1] - height[:-2, 1:-1])


def _indices(mesh):
    indices = np.empty(len(mesh.loops), dtype=np.int32)
    mesh.loops.foreach_get('vertex_index', indices)
    return indices


def _set_uv(mesh, uv, separate):
    active = mesh.uv_layers.active
    layer = mesh.uv_layers.new(do_init=False) if separate or not active else active
    layer.uv.foreach_set('vector', uv.ravel())
    return layer.name if separate and len(mesh.uv_layers) > 1 else ''


def _box_project(mesh, separate):
    positions = np.empty((len(mesh.vertices), 3), dtype=np.float32)
    mesh.vertices.foreach_get('co', positions.ravel())
    positions -= positions.min(axis=0)
    positions /= np.maximum(positions.max(axis=0), 1e-12)
    x, y, z = positions[_indices(mesh)].T
    normals = np.empty((len(mesh.polygons), 3), dtype=np.float32)
    mesh.polygons.foreach_get('normal', normals.ravel())
    # glTF XYZ is Blender X,Z,-Y. Pick a plane per triangle, not per vertex,
    # so a shared edge can have different UVs on adjacent sides of a box.
    axis = np.repeat(np.abs(normals[:, [0, 2, 1]]).argmax(axis=1), 3)
    return _set_uv(mesh, np.column_stack((np.where(axis == 0, 1 - y, x), np.where(axis == 1, y, z))), separate)


def _vertex_normals(mesh):
    # Vertex albedo varies linearly across each glTF triangle. Store its
    # constant slope in one texel and keep all three UVs inside that texel.
    paint = mesh.color_attributes[0]
    rgba = np.empty((len(paint.data), 4), dtype=np.float32)
    paint.data.foreach_get('color', rgba.ravel())
    height = rgba[:, :3] @ _LUMA
    if paint.domain == 'POINT':
        height = height[_indices(mesh)]
    a, b, c = height.reshape(-1, 3).T
    side = math.ceil(math.sqrt(len(a)))
    rows, cols = np.divmod(np.arange(len(a)), side)
    uv = np.empty((len(a), 3, 2), dtype=np.float32)
    uv[:, :, 0] = cols[:, None] + [0.25, 0.75, 0.25]
    uv[:, :, 1] = side - rows[:, None] - [0.75, 0.75, 0.25]
    uv /= side
    slopes = np.zeros((2, side * side), dtype=np.float32)
    slopes[:, :len(a)] = a - b, a - c
    image = _image(_normals(*slopes.reshape(2, side, side)), normal=True)
    return image, _set_uv(mesh, uv, separate=True)


def _tint(tree, base, color):
    if color == (1, 1, 1):
        return
    if base.is_linked:
        source = base.links[0].from_node
        # Imported glTF puts the factor in B of an RGBA Multiply. Fold the
        # new tint into it: nested factors are not recognized by the exporter.
        if source.type == 'MIX' and not source.inputs[7].is_linked:
            base = source.inputs[7]
        else:
            mix = tree.nodes.new('ShaderNodeMix')
            mix.data_type = 'RGBA'
            mix.blend_type = 'MULTIPLY'
            mix.inputs['Factor'].default_value = 1
            mix.inputs[7].default_value = (*color, 1)
            tree.links.new(base.links[0].from_socket, mix.inputs[6])
            tree.links.new(mix.outputs[2], base)
            return
    base.default_value = (*[x * y for x, y in zip(base.default_value, color)], 1)


def _relief(tree, shader, mesh, image, strength, atlas):
    normal = shader.inputs['Normal']
    if image is None and normal.is_linked:
        # A nested scene already carries its baked map.
        normal.links[0].from_node.inputs['Strength'].default_value = strength
        return
    base, uv = _base_texture(shader)
    if base is not None:
        if image is None:
            pixels = _read(BytesIO(base.packed_file.data))
            image = _image(_texture_normals(pixels), normal=True)
        texture = _image_node(tree, image, uv)
    elif mesh.color_attributes:
        image, uv = atlas(mesh)
        texture = _image_node(tree, image, uv)
        texture.interpolation = 'Closest'
    else:
        return  # Uniform albedo has no slope.
    mapping = tree.nodes.new('ShaderNodeNormalMap')
    mapping.uv_map = uv
    mapping.inputs['Strength'].default_value = strength
    tree.links.new(texture.outputs['Color'], mapping.inputs['Color'])
    tree.links.new(mapping.outputs['Normal'], normal)


def _surface(mesh, source, settings, tint, albedo, relief, projection, atlas):
    import bpy

    mat = source if source is not None else bpy.data.materials.new('Surface')
    if mat.users > 1:
        mat = mat.copy()
    mat.use_nodes = True
    tree = mat.node_tree
    shader = next(node for node in tree.nodes if node.type == 'BSDF_PRINCIPLED')
    base = shader.inputs['Base Color']
    if albedo is not None:
        original, uv = _base_texture(shader)
        texture = _image_node(tree, albedo, uv if original is not None else projection)
        tree.links.new(texture.outputs['Color'], base)
        alpha = shader.inputs['Alpha']
        if alpha.is_linked:
            tree.links.remove(alpha.links[0])
        alpha.default_value = 1
    elif source is None:
        if mesh.color_attributes:
            vertex = tree.nodes.new('ShaderNodeVertexColor')
            vertex.layer_name = mesh.color_attributes[0].name
            tree.links.new(vertex.outputs['Color'], base)
        else:
            base.default_value = (1, 1, 1, 1)
    for key, name, fallback in (('metalness', 'Metallic', 0), ('roughness', 'Roughness', 0.6)):
        if source is not None and key not in settings:
            continue
        socket = shader.inputs[name]
        if socket.is_linked:
            tree.links.remove(socket.links[0])
        socket.default_value = settings.get(key, fallback)
    if settings['relief']:
        _relief(tree, shader, mesh, relief, settings['relief'], atlas)
    _tint(tree, base, tint)
    return mat


def apply(root, material, p):
    albedo = relief = None
    if 'texture' in material:
        pixels = _read(p['media'][material['texture']])
        albedo = _image(pixels)
        if material['relief']:
            relief = _image(_texture_normals(pixels), normal=True)
    tint = tuple(_linear(value) for value in bytes.fromhex(material['color'][1:]))
    meshes = {}
    for child in root.children_recursive:
        if child.type == 'MESH':
            meshes.setdefault(child.data, []).append(child)

    # Material slots on the same mesh must share a single atlas and UV layer.
    atlas = cache(_vertex_normals)
    replacement = None
    swap = material.get('replaceSurface')
    for mesh, owners in meshes.items():
        if mesh.users > len(owners):
            mesh = mesh.copy()
            for child in owners:
                child.data = mesh
        projection = ''
        if albedo is not None:
            # A vertex-relief atlas has one texel per triangle, not an albedo unwrap.
            if not mesh.uv_layers or (mesh.color_attributes and any(
                    node.type == 'BSDF_PRINCIPLED' and node.inputs['Normal'].is_linked
                    and (swap or _base_texture(node)[0] is None)
                    for mat in mesh.materials if mat and mat.use_nodes for node in mat.node_tree.nodes)):
                projection = _box_project(mesh, separate=not swap)
            # Blender exports unused paint as COLOR_1 and invents a white
            # COLOR_0. Replacement discards that albedo on this instance only.
            while mesh.color_attributes:
                mesh.color_attributes.remove(mesh.color_attributes[0])
            if swap and replacement is None:
                replacement = _surface(mesh, None, material, tint, albedo, relief, projection, atlas)
        if not mesh.materials:
            mesh.materials.append(replacement or _surface(mesh, None, material, tint, albedo, relief, projection, atlas))
        else:
            for i, source in enumerate(mesh.materials):
                edited = replacement or _surface(mesh, source, material, tint, albedo, relief, projection, atlas)
                if edited != source:
                    mesh.materials[i] = edited
