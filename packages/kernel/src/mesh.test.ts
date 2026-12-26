import { mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { glb, triangle } from './fakeMesh'
import { checkMesh, readMesh } from './mesh'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-mesh-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

async function save(bytes: Buffer) {
  const path = join(dir, 'transfer.tmp')
  await writeFile(path, bytes)
  return path
}

const view = (byteOffset: number, byteLength: number) => ({ buffer: 0, byteOffset, byteLength })
const position = { bufferView: 0, componentType: 5126, type: 'VEC3', count: 3, min: [0, 0, 0], max: [1, 1, 0] }
const indices = { bufferView: 1, componentType: 5125, type: 'SCALAR', count: 3, max: [2] }
const colour = { bufferView: 2, componentType: 5121, type: 'VEC4', normalized: true, count: 3 }
const views = [view(0, 36), view(36, 12), view(48, 12)]
const attributes = { POSITION: 0, COLOR_0: 2 }
const primitive = { attributes, indices: 1, mode: 4 }
const base = Buffer.alloc(60)
base.writeFloatLE(1, 12)
base.writeFloatLE(1, 28)
base.writeUInt32LE(1, 40)
base.writeUInt32LE(2, 44)
base.set([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255], 48)

function indexed(patch: object = {}, bin: Buffer = base) {
  return glb(
    {
      asset: { version: '2.0', generator: 'https://github.com/mikedh/trimesh' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ children: [1] }, { mesh: 0 }],
      meshes: [{ extras: {}, primitives: [primitive] }],
      accessors: [position, indices, colour],
      buffers: [{ byteLength: bin.length }],
      bufferViews: views,
      ...patch,
    },
    bin,
  )
}

const triangles: [string, Buffer][] = [
  ['unindexed triangle', triangle()],
  ['indexed vertex colours', indexed()],
]
it.each(triangles)('returns unchanged %s bytes from a transfer file', async (_kind, bytes) => {
  const path = await save(bytes)
  await checkMesh(path)
  expect(await readMesh(path)).toEqual(bytes)
})

it.each(['png', 'jpeg'] as const)('checks the embedded %s bytes rather than trusting a PBR texture declaration', async (format) => {
  const pixels = sharp({ create: { width: 4, height: 4, channels: 3, background: '#c08040' } })
  const image = await (format === 'png' ? pixels.png() : pixels.jpeg()).toBuffer()
  const uv = Buffer.alloc(24)
  uv.writeFloatLE(1, 8)
  uv.writeFloatLE(1, 20)
  const bin = Buffer.concat([base, uv, image, Buffer.alloc((4 - (image.length % 4)) % 4, 32)])
  const textured = (mime: string, bytes: Buffer) =>
    indexed(
      {
        meshes: [{ primitives: [{ ...primitive, attributes: { ...attributes, TEXCOORD_0: 3 }, material: 0 }] }],
        accessors: [position, indices, colour, { bufferView: 3, componentType: 5126, type: 'VEC2', count: 3 }],
        bufferViews: [...views, view(60, 24), view(84, bytes.length - 84)],
        images: [{ mimeType: `image/${mime}`, bufferView: 4 }],
        textures: [{ source: 0 }],
        materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } }, extensions: { KHR_materials_ior: { ior: 1.5 } } }],
        extensionsUsed: ['KHR_materials_ior'],
      },
      bytes,
    )
  const good = textured(format, bin)
  expect(await readMesh(await save(good))).toEqual(good)
  await expect(checkMesh(await save(textured(format === 'png' ? 'jpeg' : 'png', bin)))).rejects.toMatchObject({ code: 'invalid' })
  await expect(checkMesh(await save(textured(format, bin.subarray(0, -8))))).rejects.toMatchObject({ code: 'invalid' })
})

it('accepts an animated skin but refuses a joint outside its palette or a missing channel target', async () => {
  const bin = Buffer.concat([base, Buffer.alloc(156)])
  for (const at of [72, 88, 104, 124, 140, 152, 172, 192, 212]) bin.writeFloatLE(1, at)
  const skin = (node: number) =>
    indexed(
      {
        nodes: [{ children: [1, 2] }, { mesh: 0, skin: 0 }, { name: 'Hip' }],
        skins: [{ joints: [2], inverseBindMatrices: 7 }],
        meshes: [{ primitives: [{ ...primitive, attributes: { ...attributes, JOINTS_0: 3, WEIGHTS_0: 4 } }] }],
        bufferViews: [...views, view(60, 12), view(72, 48), view(120, 8), view(128, 24), view(152, 64)],
        accessors: [
          position,
          indices,
          colour,
          { bufferView: 3, componentType: 5121, type: 'VEC4', count: 3 },
          { bufferView: 4, componentType: 5126, type: 'VEC4', count: 3 },
          { bufferView: 5, componentType: 5126, type: 'SCALAR', count: 2, min: [0], max: [1] },
          { bufferView: 6, componentType: 5126, type: 'VEC3', count: 2 },
          { bufferView: 7, componentType: 5126, type: 'MAT4', count: 1 },
        ],
        animations: [{ samplers: [{ input: 5, output: 6 }], channels: [{ sampler: 0, target: { node, path: 'translation' } }] }],
      },
      bin,
    )
  const good = skin(2)
  expect(await readMesh(await save(good))).toEqual(good)
  await expect(checkMesh(await save(skin(3)))).rejects.toMatchObject({ code: 'invalid' })
  bin[60] = 1
  await expect(checkMesh(await save(skin(2)))).rejects.toMatchObject({ code: 'invalid' })
})

const rejected: [string, object][] = [
  ['a different asset version', { asset: { version: '1.0' } }],
  ['a relative buffer path', { buffers: [{ byteLength: 60, uri: '../texture.bin' }] }],
  ['a second buffer', { buffers: [{ byteLength: 60 }, { byteLength: 12 }] }],
  ['an image with both a view and an external URI', { images: [{ mimeType: 'image/png', bufferView: 1, uri: 'file:///tmp/p.png' }] }],
  ['an inline URL', { images: [{ uri: 'data:image/png;base64,AA==' }] }],
  ['an unsafe metadata path', { nodes: [{ mesh: 0, extras: { path: 'C:\\private\\file' } }] }],
  ['a required decoder', { extensionsRequired: ['KHR_draco_mesh_compression'] }],
  ['an undeclared decoder', { bufferViews: [{ ...views[0], extensions: { EXT_meshopt_compression: {} } }, ...views.slice(1)] }],
  ['a short declared buffer', { buffers: [{ byteLength: 56 }] }],
  ['a view past the end', { bufferViews: [view(0, 61), ...views.slice(1)] }],
  ['a stride too large for the view', { bufferViews: [{ ...views[0], byteStride: 16 }, ...views.slice(1)] }],
  ['a sparse allocation without bytes', { accessors: [{ ...position, bufferView: undefined, count: 100_000_000 }, indices, colour] }],
  ['a non-triangle primitive', { meshes: [{ primitives: [{ ...primitive, mode: 1 }] }] }],
  ['an invalid attribute', { meshes: [{ primitives: [{ ...primitive, attributes: { ...attributes, NORMAL: 9 } }] }] }],
  ['a missing material', { meshes: [{ primitives: [{ ...primitive, material: 1 }] }] }],
  ['a missing scene', { scene: 1 }],
  ['a missing child', { nodes: [{ mesh: 0, children: [1] }] }],
  ['a cycle', { nodes: [{ children: [1] }, { mesh: 0, children: [0] }] }],
  ['a multiply parented node', { nodes: [{ children: [1, 2] }, { children: [2] }, { mesh: 0 }] }],
  ['an unreachable mesh', { nodes: [{}] }],
]
it.each(rejected)('rejects %s', async (_why, change) => {
  await expect(checkMesh(await save(indexed(change)))).rejects.toMatchObject({ code: 'invalid' })
})

const corrupt: [string, (b: Buffer) => void][] = [
  ['bad GLB magic', (b) => b.write('gltf')],
  ['bad header version', (b) => b.writeUInt32LE(1, 4)],
  ['a false total length', (b) => b.writeUInt32LE(b.length + 4, 8)],
  ['a false JSON length', (b) => b.writeUInt32LE(0xffffffff, 12)],
  [
    'invalid UTF-8 in a name',
    (b) => {
      b[b.indexOf('trimesh')] = 0xff
    },
  ],
  ['bad BIN signature', (b) => b.write('JSON', b.length - base.length - 4)],
  ['a false BIN length', (b) => b.writeUInt32LE(56, b.length - base.length - 8)],
  ['a non-finite vertex', (b) => b.writeFloatLE(NaN, b.length - base.length)],
  ['a face outside the claimed vertex range', (b) => b.writeUInt32LE(3, b.length - 16)],
  ['zero-area faces', (b) => b.writeUInt32LE(1, b.length - 16)],
]
it.each(corrupt)('refuses %s even when the file is named like a transfer', async (_why, damage) => {
  const file = indexed()
  damage(file)
  await expect(checkMesh(await save(file))).rejects.toMatchObject({ code: 'invalid' })
})

it('rejects a truncated BIN chunk even with an adjusted overall length', async () => {
  const cut = indexed().subarray(0, -4)
  cut.writeUInt32LE(cut.length, 8)
  await expect(checkMesh(await save(cut))).rejects.toMatchObject({ code: 'invalid' })
})

it('does not follow a link to a valid model', async () => {
  const link = join(dir, 'model.glb')
  await symlink(await save(triangle()), link)
  await expect(checkMesh(link)).rejects.toMatchObject({ code: 'invalid' })
})

it('refuses a file over 96 MiB before parsing its contents', async () => {
  const path = await save(triangle())
  await truncate(path, 96 * 1024 ** 2 + 1)
  await expect(checkMesh(path)).rejects.toThrow('96 MiB')
})
