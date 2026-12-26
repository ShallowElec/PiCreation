"""Bake the surface field and render the exported mesh without a graphics context."""

from pathlib import Path

import numpy as np
from PIL import Image
from scipy.ndimage import distance_transform_edt, map_coordinates
from trimesh import Trimesh
from trimesh.exchange.gltf import export_glb
from trimesh.geometry import mean_vertex_normals
from trimesh.visual.material import PBRMaterial
from trimesh.visual.texture import TextureVisuals
import xatlas

from worker import fail, picture, progress

_PREVIEW = 768
_BATCH = 131072


def _fragments(xy, faces, size, *, cull=False):
    """Yield covered pixel centers and barycentrics in bounded batches, for either UVs or screen space."""
    triangles = (xy.astype(np.float64) * size - .5)[faces]
    lo = np.ceil(triangles.min(axis=1)).astype(np.int32).clip(min=0)
    hi = np.floor(triangles.max(axis=1)).astype(np.int32).clip(max=size - 1)
    width, height = (hi - lo + 1).clip(min=0).T
    a, b, c = triangles.transpose(1, 0, 2)
    bx, by = (b - a).T
    cx, cy = (c - a).T
    area = bx * cy - by * cx

    # Treat all bounding rectangles as one stream. Even one very large triangle can span batches.
    # CCW fronts have negative area on the Y-down screen. UV charts can have either winding.
    keep = area < 0 if cull else area != 0
    ends = np.cumsum(np.where(keep, width * height, 0), dtype=np.int64)
    for start in range(0, ends[-1], _BATCH):
        stop = min(start + _BATCH, ends[-1])
        cursor = np.arange(start, stop)
        face = np.searchsorted(ends, cursor, side='right')
        y, x = np.divmod(ends[face] - 1 - cursor, width[face])
        x += lo[face, 0]
        y += lo[face, 1]
        dx, dy = x - a[face, 0], y - a[face, 1]
        u = (dx * cy[face] - dy * cx[face]) / area[face]
        v = (dy * bx[face] - dx * by[face]) / area[face]
        w = 1 - u - v
        inside = (u >= -1e-8) & (v >= -1e-8) & (w >= -1e-8)
        if inside.any():
            weights = np.column_stack((w[inside], u[inside], v[inside])).astype(np.float32)
            yield y[inside] * size + x[inside], faces[face[inside]], weights, stop / ends[-1]


def _interpolate(values, triangles, weights):
    return np.einsum('ij,ijk->ik', weights, values[triangles])


def _linear(rgb):
    return np.where(rgb <= .04045, rgb / 12.92, ((rgb + .055) / 1.055) ** 2.4)


def _bytes(rgb):
    return np.rint(rgb.clip(0, 1) * 255).astype(np.uint8)


def _sample(sample, points):
    color = sample(np.ascontiguousarray(points, np.float32))
    if color.shape != points.shape or not np.isfinite(color).all():
        fail(9)
    return color


def _atlas(vertices, faces, size):
    atlas = xatlas.Atlas()
    atlas.add_mesh(vertices, faces)
    packing = xatlas.PackOptions()
    packing.resolution = size
    packing.padding = size // 256
    atlas.generate(pack_options=packing)
    mapping, indices, uv = atlas[0]
    if not np.isfinite(uv).all() or uv.min() < 0 or uv.max() > 1:
        fail(9)
    return mapping, indices, uv


def _bake(vertices, faces, uv, size, sample):
    pixels = np.empty((size * size, 3), np.uint8)
    covered = np.zeros(size * size, bool)
    for index, triangles, weights, done in _fragments(uv, faces, size):
        points = _interpolate(vertices, triangles, weights)
        pixels[index] = _bytes(_sample(sample, points))
        covered[index] = True
        progress(.76 + .15 * done)
    if not covered.any():
        fail(9)
    # Extend the nearest surface texel through each gutter so filtering won't draw dark seams.
    nearest = distance_transform_edt(~covered.reshape(size, size), return_distances=False, return_indices=True)
    return pixels.reshape(size, size, 3)[tuple(nearest)]


def _preview(vertices, faces, normals, uv, paint):
    size = 2 * _PREVIEW
    eye = np.array([.26, .18, 1], np.float32)
    eye /= np.linalg.norm(eye)
    right = np.array([eye[2], 0, -eye[0]], np.float32)
    right /= np.linalg.norm(right)
    xy = vertices @ np.stack((right, np.cross(right, eye)), axis=1)
    depth = vertices @ eye
    xy = .5 + (xy - (xy.min(axis=0) + xy.max(axis=0)) / 2) * (.88 / np.ptp(xy, axis=0).max())
    z = np.full(size * size, -np.inf, np.float32)
    frame = np.empty((size * size, 3), np.uint8)
    frame[:] = [53, 56, 63]
    light = np.array([-.36, .64, .68], np.float32)
    light /= np.linalg.norm(light)
    # glTF stores vertex color in linear space but encodes base-color images in sRGB.
    if uv is None:
        albedo = paint[:, :3].astype(np.float32) / 255
    else:
        albedo = _linear(np.arange(256, dtype=np.float32) / 255)[paint]
    for index, triangles, weights, _ in _fragments(xy, faces, size, cull=True):
        distance = np.einsum('ij,ij->i', depth[triangles], weights)
        np.maximum.at(z, index, distance)
        visible = z[index] == distance
        if not visible.any():
            continue
        triangles, weights = triangles[visible], weights[visible]
        if uv is None:
            color = _interpolate(albedo, triangles, weights)
        else:
            coords = _interpolate(uv, triangles, weights).T[::-1] * len(paint) - .5
            color = np.column_stack([map_coordinates(channel, coords, order=1, mode='nearest')
                                     for channel in albedo.transpose(2, 0, 1)])
        normal = _interpolate(normals, triangles, weights)
        diffuse = (normal @ light) / np.maximum(np.linalg.norm(normal, axis=1), 1e-8)
        rgb = color.clip(min=0) * (.48 + .52 * diffuse.clip(0, 1))[:, None]
        frame[index[visible]] = _bytes(np.where(rgb <= .0031308, rgb * 12.92, 1.055 * rgb ** (1 / 2.4) - .055))
    if not np.isfinite(z).any():
        fail(9)
    return Image.fromarray(frame.reshape(size, size, 3)).resize((_PREVIEW, _PREVIEW), Image.Resampling.LANCZOS)


def _strip_extras(value):
    # The scene importer excludes custom properties, including Trimesh's empty metadata objects.
    if isinstance(value, dict):
        value.pop('extras', None)
        for item in value.values():
            _strip_extras(item)
    elif isinstance(value, list):
        for item in value:
            _strip_extras(item)


def finish(p, vertices, faces, sample):
    """Accept a canonical Y-up, CCW triangle mesh and its sRGB surface sampler."""
    if not len(faces) or not np.isfinite(vertices).all() or faces.min() < 0 or faces.max() >= len(vertices):
        fail(9)
    progress(.70)
    # Compute smooth normals before the atlas splits shared vertices at UV seams.
    a, b, c = vertices[faces].transpose(1, 0, 2)
    normals = mean_vertex_normals(len(vertices), faces, np.cross(b - a, c - a)).astype(np.float32)
    del a, b, c
    if not np.all(np.linalg.norm(normals, axis=1) > 0):
        fail(9)
    size = p['spec']['texture']
    material = PBRMaterial(metallicFactor=0., roughnessFactor=.6)
    if size:
        mapping, faces, uv = _atlas(vertices, faces, size)
        vertices, normals = vertices[mapping], normals[mapping]
        progress(.76)
        paint = _bake(vertices, faces, uv, size, sample)
        # Trimesh flips V on glTF export. Match it by storing v=0 in the bottom image row.
        material.baseColorTexture = Image.fromarray(paint[::-1])
        visual = TextureVisuals(uv=uv, material=material)
    else:
        uv = None
        paint = np.empty((len(vertices), 4), np.uint8)
        paint[:, 3] = 255
        for start in range(0, len(vertices), _BATCH):
            rows = slice(start, start + _BATCH)
            paint[rows, :3] = _bytes(_linear(_sample(sample, vertices[rows])))
        visual = TextureVisuals(material=material)
        visual.vertex_attributes['color'] = paint
    progress(.92)
    preview = _preview(vertices, faces, normals, uv, paint)
    progress(.96)
    mesh = Trimesh(vertices, faces, vertex_normals=normals, visual=visual, process=False)
    data = export_glb(mesh, include_normals=True, tree_postprocessor=_strip_extras)
    if len(data) > 96 * 1024**2:
        fail(9)
    root = Path(p['dir'])
    with (root / 'scene.glb').open('xb') as stream:
        stream.write(data)
    with (root / 'preview.png').open('xb') as stream:
        preview.save(stream, format='PNG')
    progress(.99)
    return {'outputs': [picture('preview.png', *preview.size)], 'mesh': 'scene.glb'}
