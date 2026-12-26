import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { z } from 'zod'
import { loadSharp } from './loadSharp'
import { KernelError } from './shared/rpc'

export const MESH_BYTES = 96 * 1024 * 1024
const VERTICES = 8 * 1024 ** 2
const CORNERS = 3 * VERTICES

function valid(ok: unknown): asserts ok {
  if (!ok) throw new KernelError('invalid', '三维模型损坏或含不支持的内容，请重新生成独立的 GLB 2.0 模型')
}

// Only the two exporters' profile. In particular there is no URI, sparse accessor, custom property or decoder extension.
const id = z.int().min(0).max(MESH_BYTES)
const label = z
  .string()
  .max(512)
  .refine((s) => !s.includes('\0') && !/\\|(?:^|\/)\.\.(?:\/|$)|^(?:\/|[a-z]+:)/i.test(s))
const named = { name: label.optional(), extras: z.strictObject({}).optional() }
const vector = (size: number) => z.array(z.number()).length(size)
const extension = z.enum([
  'KHR_materials_specular',
  'KHR_materials_ior',
  'KHR_materials_emissive_strength',
  'KHR_materials_unlit',
  'KHR_texture_transform',
])
const coord = z.int().min(0).max(7).optional()
const transform = z.strictObject({
  offset: vector(2).optional(),
  rotation: z.number().optional(),
  scale: vector(2).optional(),
  texCoord: coord,
})
const slot = z
  .strictObject({
    index: id,
    texCoord: coord,
    scale: z.number().optional(),
    strength: z.number().optional(),
    extensions: z.strictObject({ KHR_texture_transform: transform }).optional(),
  })
  .optional()
const material = z.strictObject({
  ...named,
  doubleSided: z.boolean().optional(),
  alphaMode: z.enum(['OPAQUE', 'MASK', 'BLEND']).optional(),
  alphaCutoff: z.number().optional(),
  normalTexture: slot,
  occlusionTexture: slot,
  emissiveTexture: slot,
  emissiveFactor: vector(3).optional(),
  pbrMetallicRoughness: z
    .strictObject({
      baseColorTexture: slot,
      metallicRoughnessTexture: slot,
      baseColorFactor: vector(4).optional(),
      metallicFactor: z.number().optional(),
      roughnessFactor: z.number().optional(),
    })
    .optional(),
  extensions: z
    .strictObject({
      KHR_materials_unlit: z.strictObject({}).optional(),
      KHR_materials_ior: z.strictObject({ ior: z.number().optional() }).optional(),
      KHR_materials_emissive_strength: z.strictObject({ emissiveStrength: z.number().optional() }).optional(),
      KHR_materials_specular: z
        .strictObject({
          specularFactor: z.number().optional(),
          specularColorFactor: vector(3).optional(),
          specularTexture: slot,
          specularColorTexture: slot,
        })
        .optional(),
    })
    .optional(),
})
const primitive = z.strictObject({
  mode: z.literal(4).optional(),
  indices: id.optional(),
  material: id.optional(),
  attributes: z.record(z.string().regex(/^(?:POSITION|NORMAL|TANGENT|(?:COLOR|TEXCOORD|JOINTS|WEIGHTS)_[0-7])$/), id),
})
const animation = z.strictObject({
  ...named,
  samplers: z.array(z.strictObject({ input: id, output: id, interpolation: z.enum(['STEP', 'LINEAR', 'CUBICSPLINE']).optional() })).min(1),
  channels: z
    .array(z.strictObject({ sampler: id, target: z.strictObject({ node: id, path: z.enum(['rotation', 'translation', 'scale']) }) }))
    .min(1),
})
const gltf = z.strictObject({
  asset: z.strictObject({
    version: z.literal('2.0'),
    minVersion: z.literal('2.0').optional(),
    copyright: label.optional(),
    generator: z.union([label, z.literal('https://github.com/mikedh/trimesh')]).optional(),
  }),
  extensionsUsed: z.array(extension).optional(),
  extensionsRequired: z.array(extension).optional(),
  buffers: z.tuple([z.strictObject({ ...named, byteLength: id })]),
  bufferViews: z.array(
    z.strictObject({
      ...named,
      buffer: z.literal(0),
      byteOffset: id.default(0),
      byteLength: id,
      byteStride: z.int().min(4).max(252).multipleOf(4).optional(),
      target: z.literal([34962, 34963]).optional(),
    }),
  ),
  accessors: z.array(
    z.strictObject({
      ...named,
      bufferView: id,
      byteOffset: id.default(0),
      count: id,
      normalized: z.boolean().optional(),
      componentType: z.literal([5121, 5123, 5125, 5126]),
      type: z.enum(['SCALAR', 'VEC2', 'VEC3', 'VEC4', 'MAT4']),
      min: z.array(z.number()).optional(),
      max: z.array(z.number()).optional(),
    }),
  ),
  meshes: z.array(z.strictObject({ ...named, primitives: z.array(primitive).min(1) })),
  scene: z.literal(0).optional(),
  scenes: z.tuple([z.strictObject({ ...named, nodes: z.array(id).min(1) })]),
  nodes: z.array(
    z.strictObject({
      ...named,
      mesh: id.optional(),
      skin: id.optional(),
      children: z.array(id).optional(),
      matrix: vector(16).optional(),
      translation: vector(3).optional(),
      rotation: vector(4).optional(),
      scale: vector(3).optional(),
    }),
  ),
  skins: z
    .array(z.strictObject({ ...named, joints: z.array(id).min(1).max(256), skeleton: id.optional(), inverseBindMatrices: id.optional() }))
    .default([]),
  animations: z.array(animation).default([]),
  materials: z.array(material).max(512).default([]),
  images: z
    .array(z.strictObject({ ...named, bufferView: id, mimeType: z.enum(['image/png', 'image/jpeg']) }))
    .max(128)
    .default([]),
  textures: z
    .array(z.strictObject({ ...named, source: id, sampler: id.optional() }))
    .max(128)
    .default([]),
  samplers: z
    .array(z.strictObject({ ...named, minFilter: id.optional(), magFilter: id.optional(), wrapS: id.optional(), wrapT: id.optional() }))
    .default([]),
})
type Model = z.infer<typeof gltf>

function at<T>(rows: T[], index: number | undefined): T {
  valid(index !== undefined && index < rows.length)
  return rows[index]!
}

function contents(file: Buffer<ArrayBuffer>) {
  valid(file.length >= 28 && file.toString('latin1', 0, 4) === 'glTF' && file.readUInt32LE(4) === 2 && file.readUInt32LE(8) === file.length)
  const end = 20 + file.readUInt32LE(12)
  valid(end % 4 === 0 && end <= 20 + 4 * 1024 * 1024 && end + 8 < file.length && file.toString('latin1', 16, 20) === 'JSON')
  const bin = file.subarray(end + 8)
  valid(file.toString('latin1', end + 4, end + 8) === 'BIN\0' && bin.length === file.readUInt32LE(end) && bin.length % 4 === 0)
  let json: unknown
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file.subarray(20, end))
    // Bound the number of entries before schema errors or referenced objects can multiply a short file.
    let fields = 0
    json = JSON.parse(text, (key, value: unknown) => {
      valid(++fields <= 100_000 && key !== '__proto__' && (typeof value !== 'number' || Number.isFinite(Math.fround(value))))
      return value
    })
  } catch {
    throw new KernelError('invalid', '三维模型的 GLB 描述无效，请重新生成模型')
  }
  const result = gltf.safeParse(json)
  valid(result.success)
  const model = result.data
  const length = model.buffers[0].byteLength
  valid(length > 0 && length <= bin.length && bin.length - length <= 3 && bin.subarray(length).every((v) => v === 0))
  return { model, bin: bin.subarray(0, length) }
}

function accessors(model: Model, bin: Buffer<ArrayBuffer>) {
  let viewBytes = 0
  for (const view of model.bufferViews) {
    viewBytes += view.byteLength
    valid(view.byteLength && view.byteOffset + view.byteLength <= bin.length && viewBytes <= MESH_BYTES)
  }
  let accessed = 0
  return model.accessors.map((a) => {
    const view = at(model.bufferViews, a.bufferView)
    const width = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[a.type]
    const ArrayType = { 5121: Uint8Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array }[a.componentType]
    const size = ArrayType.BYTES_PER_ELEMENT
    const step = view.byteStride === undefined ? width : view.byteStride / size
    const offset = view.byteOffset + a.byteOffset
    const span = (a.count - 1) * step + width
    accessed += a.count * width * size
    valid(
      a.count &&
        step >= width &&
        a.byteOffset % size === 0 &&
        offset % size === 0 &&
        a.byteOffset + span * size <= view.byteLength &&
        accessed <= MESH_BYTES,
    )
    valid(!a.normalized || size < 4)
    valid((!a.min || a.min.length === width) && (!a.max || a.max.length === width))
    if (a.min && a.max) valid(a.min.every((low, k) => low <= a.max![k]!))
    const values = new ArrayType(bin.buffer, bin.byteOffset + offset, span)
    // Index and joint values must be checked against the bytes, not the bounds claimed in JSON.
    let peak = 0
    for (let i = 0; i < span; i += step) {
      for (let k = i; k < i + width; k++) {
        const value = values[k]!
        valid(Number.isFinite(value))
        if (value > peak) peak = value
      }
    }
    return { ...a, values, peak, step, size, offset, view }
  })
}

type Accessor = ReturnType<typeof accessors>[number]

function hasFace(position: Accessor, indices: Accessor | undefined): boolean {
  const p = position.values
  const start = (i: number) => (indices ? indices.values[i]! : i) * position.step
  for (let i = 0; i < (indices ?? position).count; i += 3) {
    const a = start(i),
      b = start(i + 1),
      c = start(i + 2)
    const x = p[b]! - p[a]!,
      y = p[b + 1]! - p[a + 1]!,
      z = p[b + 2]! - p[a + 2]!
    const u = p[c]! - p[a]!,
      v = p[c + 1]! - p[a + 1]!,
      w = p[c + 2]! - p[a + 2]!
    if (x * v !== y * u || y * w !== z * v || z * u !== x * w) return true
  }
  return false
}

function geometry(model: Model, data: Accessor[]) {
  const coords = model.materials.map((m) => {
    const pbr = m.pbrMetallicRoughness
    const spec = m.extensions?.KHR_materials_specular
    const used = new Set<number>()
    for (const texture of [
      pbr?.baseColorTexture,
      pbr?.metallicRoughnessTexture,
      m.normalTexture,
      m.occlusionTexture,
      m.emissiveTexture,
      spec?.specularTexture,
      spec?.specularColorTexture,
    ]) {
      if (!texture) continue
      at(model.textures, texture.index)
      used.add(texture.extensions?.KHR_texture_transform.texCoord ?? texture.texCoord ?? 0)
    }
    return used
  })
  let vertices = 0,
    corners = 0
  return model.meshes.map(({ primitives }) => {
    const start = vertices,
      first = corners
    let joint = -1,
      skinned = true
    for (const { attributes, indices, material } of primitives) {
      const p = at(data, attributes.POSITION)
      const faces = indices === undefined ? undefined : at(data, indices)
      vertices += p.count
      corners += (faces ?? p).count
      valid(vertices <= VERTICES && corners <= CORNERS && (faces ?? p).count % 3 === 0 && p.count >= 3 && p.min && p.max)
      if (faces)
        valid(
          faces.type === 'SCALAR' &&
            faces.componentType !== 5126 &&
            !faces.normalized &&
            !faces.view.byteStride &&
            faces.view.target !== 34962 &&
            faces.peak < Math.min(p.count, 2 ** (8 * faces.size) - 1),
        )
      for (const [key, index] of Object.entries(attributes)) {
        const a = at(data, index)
        valid(a.count === p.count && a.offset % 4 === 0 && a.view.target !== 34963)
        const float = a.componentType === 5126
        if (key === 'POSITION' || key === 'NORMAL' || key === 'TANGENT') valid(float && a.type === (key === 'TANGENT' ? 'VEC4' : 'VEC3'))
        else if (key.startsWith('JOINTS_')) {
          valid(a.type === 'VEC4' && a.size < 4 && !a.normalized && attributes[`WEIGHTS_${key.at(-1)}`] !== undefined)
          joint = Math.max(joint, a.peak)
        } else {
          valid(float || a.normalized)
          if (key.startsWith('TEXCOORD_')) valid(a.type === 'VEC2')
          else if (key.startsWith('COLOR_')) valid(a.type === 'VEC3' || a.type === 'VEC4')
          else valid(a.type === 'VEC4' && attributes[`JOINTS_${key.at(-1)}`] !== undefined)
        }
      }
      if (material !== undefined) for (const n of at(coords, material)) valid(attributes[`TEXCOORD_${n}`] !== undefined)
      if (attributes.JOINTS_0 === undefined) skinned = false
      valid(hasFace(p, faces))
    }
    return { joint, skinned, vertices: vertices - start, corners: corners - first }
  })
}

function scene(model: Model, data: Accessor[]) {
  const meshes = geometry(model, data)
  const { nodes, skins } = model
  for (const skin of skins) {
    valid(new Set(skin.joints).size === skin.joints.length)
    for (const joint of skin.joints) at(nodes, joint)
    if (skin.skeleton !== undefined) at(nodes, skin.skeleton)
    if (skin.inverseBindMatrices !== undefined) {
      const bind = at(data, skin.inverseBindMatrices)
      valid(bind.type === 'MAT4' && bind.componentType === 5126 && bind.count === skin.joints.length)
    }
  }
  const seen = new Set<number>()
  // Instancing a single small file repeatedly must not bypass the geometry budget.
  let vertices = 0,
    corners = 0
  function visit(index: number, depth: number) {
    valid(depth <= 128 && !seen.has(index))
    seen.add(index)
    const node = at(nodes, index)
    valid(!node.matrix || !(node.scale || node.rotation || node.translation))
    if (node.mesh !== undefined) {
      const m = at(meshes, node.mesh)
      if (node.skin !== undefined) valid(m.skinned && m.joint < at(skins, node.skin).joints.length)
      else valid(m.joint === -1)
      vertices += m.vertices
      corners += m.corners
      valid(vertices <= VERTICES && corners <= CORNERS)
    } else valid(node.skin === undefined)
    for (const child of node.children ?? []) visit(child, depth + 1)
  }
  for (const root of model.scenes[0].nodes) visit(root, 0)
  valid(vertices && seen.size === nodes.length)
  let keys = 0
  for (const { samplers, channels } of model.animations) {
    const tracks = samplers.map((s) => {
      const times = at(data, s.input),
        values = at(data, s.output)
      keys += times.count
      valid(keys <= 1024 ** 2 && times.componentType === 5126 && times.type === 'SCALAR' && times.step === 1 && times.min && times.max)
      for (let i = 0; i < times.count; i++) valid(i ? times.values[i]! > times.values[i - 1]! : times.values[i]! >= 0)
      valid(values.componentType === 5126 && values.count === times.count * (s.interpolation === 'CUBICSPLINE' ? 3 : 1))
      return values
    })
    const targets = new Set<string>()
    for (const { sampler, target } of channels) {
      const values = at(tracks, sampler)
      const key = `${target.node}:${target.path}`
      valid(!targets.has(key) && !at(nodes, target.node).matrix && values.type === (target.path === 'rotation' ? 'VEC4' : 'VEC3'))
      targets.add(key)
    }
  }
}

async function textures(model: Model, bin: Buffer) {
  for (const { source, sampler } of model.textures) {
    at(model.images, source)
    if (sampler !== undefined) at(model.samplers, sampler)
  }
  if (!model.images.length) return
  const sharp = await loadSharp()
  let pixels = 0,
    encoded = 0
  for (const image of model.images) {
    const view = at(model.bufferViews, image.bufferView)
    encoded += view.byteLength
    valid(!view.byteStride && !view.target && encoded <= MESH_BYTES)
    const bytes = bin.subarray(view.byteOffset, view.byteOffset + view.byteLength)
    const png = image.mimeType === 'image/png'
    // Sniff before passing bytes to a decoder. Trimesh counts up to three alignment spaces inside an image view.
    let end = bytes.length
    while (end && bytes.length - end < 3 && (bytes[end - 1] === 0 || bytes[end - 1] === 32)) end--
    valid(
      png
        ? bytes.toString('hex', 0, 8) === '89504e470d0a1a0a' && bytes.toString('hex', end - 8, end) === '49454e44ae426082'
        : bytes.toString('hex', 0, 3) === 'ffd8ff' && bytes.toString('hex', end - 2, end) === 'ffd9',
    )
    const decode = sharp(bytes.subarray(0, end), { limitInputPixels: 4096 ** 2, failOn: 'warning' })
    const invalid = (): never => {
      throw new KernelError('invalid', '三维模型的贴图损坏或过大，请降低贴图分辨率后重新生成')
    }
    const meta = await decode.metadata().catch(invalid)
    pixels += meta.width * meta.height
    valid(
      meta.format === (png ? 'png' : 'jpeg') &&
        (meta.pages ?? 1) === 1 &&
        meta.width <= 8192 &&
        meta.height <= 8192 &&
        pixels <= 64 * 1024 ** 2,
    )
    await decode.resize(1, 1).raw().toBuffer().catch(invalid)
  }
}

/** Return the same bytes we checked, so storage and transfers need not reopen a path supplied by an engine. */
export async function readMesh(file: string): Promise<Buffer> {
  valid(!file.includes('\0') && !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(file))
  const info = await lstat(file)
  valid(info.isFile())
  if (info.size > MESH_BYTES) throw new KernelError('invalid', '三维模型超过 96 MiB，请降低精度或贴图分辨率')
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  let bytes: Buffer<ArrayBuffer>
  try {
    const opened = await handle.stat()
    valid(opened.isFile() && opened.dev === info.dev && opened.ino === info.ino && opened.size === info.size)
    bytes = Buffer.allocUnsafe(info.size)
    for (let pos = 0; pos < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, pos, bytes.length - pos, pos)
      valid(bytesRead)
      pos += bytesRead
    }
    valid((await handle.stat()).size === bytes.length)
  } finally {
    await handle.close()
  }
  const { model, bin } = contents(bytes)
  scene(model, accessors(model, bin))
  await textures(model, bin)
  return bytes
}

export async function checkMesh(file: string): Promise<void> {
  await readMesh(file)
}
