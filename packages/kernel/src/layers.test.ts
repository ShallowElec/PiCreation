import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initializeCanvas, readPsd } from 'ag-psd'
import sharp from 'sharp'
import { expect, it, onTestFinished } from 'vitest'
import { createKernel, type Kernel } from './kernel'
import { aiLabel, APP, labelledPicture, pictureLabel } from './shared/aiLabel'
import type { Principal } from './shared/auth'
import { IMAGE, readImage, type ImageParams } from './shared/image'
import { MAX_LAYERS, type Layer } from './shared/studio'

const label = aiLabel(APP, 'studio')
const picture = (background: string, width = 4) => sharp({ create: { width, height: 4, channels: 4, background } })
const pixel = (data: ArrayLike<number>, x: number, y: number) => {
  const i = 4 * (4 * y + x)
  return [data[i], data[i + 1], data[i + 2], data[i + 3]]
}

async function open() {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-layers-'))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), pluginDirs: [], version: '1.0.0' })
  onTestFinished(async () => {
    await kernel.close()
    await rm(dir, { force: true, recursive: true })
  })
  const png = (color: string) => picture(color).png().toBuffer()
  const asset = await kernel.importImage(await labelledPicture(await png('#0000ff'), label))
  const blue: Layer = { asset, name: '海', x: 0, y: 0, scale: 1, opacity: 1, visible: true }
  const red = { ...blue, asset: await kernel.importImage(await png('#ff0000')), name: '帆', x: 0.25, y: 0.25, scale: 0.5, opacity: 0.5 }
  const green = { ...blue, asset: await kernel.importImage(await png('#00ff00')), name: '雨"/><script>&', visible: false }
  const layers = [blue, red, green]
  const params: ImageParams = {
    name: '海风',
    recipe: null,
    size: 300,
    steps: [],
    outputs: {},
    current: 0,
    results: [{ asset, width: 4, height: 4, layers }],
  }
  const make = async (p: ImageParams) => {
    const node = { key: 'k', type: IMAGE, position: { x: 0, y: 0 }, params: p }
    const made = await kernel.execute({ command: 'canvas.paste', args: { nodes: [node], edges: [] } })
    if (!made.ok) throw new Error(made.message)
    return (made.result as { ids: [string] }).ids[0]
  }
  const id = await make(params)
  return { kernel, make, params, blue, red, green, edit: { id, asset, resultIndex: 0, layers } }
}

async function exported(kernel: Kernel, url: string) {
  const file = kernel.download(url.split('/')[2]!)!
  const chunks: Uint8Array[] = []
  await file.send(async (bytes) => void chunks.push(bytes))
  return Buffer.concat(chunks)
}

it('saves editable sources without flattening the new card onto the original, and keeps transparency when moving a layer past an edge', async () => {
  const { kernel, make, params, edit, blue, red } = await open()
  const result = await kernel.composeLayers(edit)
  const bytes = await readFile(kernel.assetPath(result.asset)!)
  const data = await sharp(bytes).raw().toBuffer()
  expect(pixel(data, 0, 0)).toEqual([0, 0, 255, 255])
  expect(pixel(data, 2, 2)).toEqual([128, 0, 128, 255])
  expect(await pictureLabel(bytes)).toBe(label)
  const id = await make({ ...params, results: [result] })
  const { nodes } = (await kernel.session()).document
  expect(readImage(nodes[edit.id])?.results).toEqual(params.results)
  expect(readImage(nodes[id])?.results[0]?.layers).toEqual(edit.layers)
  const moved = { ...red, x: -1.25, y: 0.5, scale: 2 }
  const edited = await kernel.composeLayers({ id, resultIndex: 0, asset: result.asset, layers: [{ ...blue, visible: false }, moved] })
  const again = await sharp(kernel.assetPath(edited.asset)!).raw().toBuffer()
  expect(pixel(again, 2, 3)).toEqual([255, 0, 0, 128])
  expect(pixel(again, 3, 3)).toEqual([0, 0, 0, 0])
  expect(pixel(again, 0, 0)).toEqual([0, 0, 0, 0])
})

it('fits even a hidden replacement onto a full-size transparent PNG and exports it alone without the other layers', async () => {
  const { kernel, edit, blue, green } = await open()
  const asset = await kernel.importImage(await picture('#ff0000', 2).jpeg().toBuffer())
  const made = await kernel.composeLayers({ ...edit, layers: [blue, { ...green, asset }] })
  const replacement = made.layers[1]!
  expect(replacement.asset).toMatch(/^[a-f0-9]{64}\.png$/)
  const { width, height } = await sharp(kernel.assetPath(replacement.asset)!).metadata()
  expect({ width, height }).toEqual({ width: 4, height: 4 })
  const file = await kernel.prepareLayers({ ...edit, layers: [{ ...replacement, visible: true }] }, 'png')
  const image = await sharp(await exported(kernel, file))
    .raw()
    .toBuffer()
  expect(pixel(image, 0, 0)[3]).toBe(0)
  expect(pixel(image, 1, 0)[0]).toBeGreaterThan(248)
  expect(pixel(image, 3, 3)[3]).toBe(0)
})

it('exports a PSD with real editable pixels, original per-layer alpha, offsets, opacity, hidden flags and composite', async () => {
  const { kernel, edit, blue, red, green } = await open()
  const bytes = await exported(kernel, await kernel.prepareLayers(edit, 'psd'))
  initializeCanvas(
    () => {
      throw new Error('Reading pixels does not need a canvas')
    },
    (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4), colorSpace: 'srgb' }),
  )
  const psd = readPsd(bytes, { useImageData: true })
  expect(psd.children?.map((l) => l.name)).toEqual([blue.name, red.name, green.name])
  expect(psd.children?.[2]?.hidden).toBe(true)
  expect(psd.children?.[1]).toMatchObject({ top: 1, left: 1, imageData: { width: 2, height: 2 } })
  expect(psd.children?.[1]?.opacity).toBeCloseTo(0.5)
  expect(psd.children?.[1]?.imageData?.data.slice(0, 4)).toEqual(new Uint8ClampedArray([255, 0, 0, 255]))
  expect(pixel(psd.imageData!.data, 1, 2)).toEqual([128, 0, 128, 255])
  expect(psd.imageResources?.xmpMetadata).toContain(label)
})

it('renders a self-contained layered SVG without interpreting a name as markup or putting project hashes in the document', async () => {
  const { kernel, edit } = await open()
  const bytes = await exported(kernel, await kernel.prepareLayers(edit, 'svg'))
  const svg = bytes.toString()
  expect(svg.match(/data:image\/png;base64,/g)).toHaveLength(3)
  expect(svg).toContain('雨&quot;/&gt;&lt;script&gt;&amp;')
  expect(svg).not.toContain('<script>')
  expect(svg).not.toContain(edit.asset)
  const rendered = await sharp(bytes).raw().toBuffer()
  expect(pixel(rendered, 0, 0)).toEqual([0, 0, 255, 255])
  expect(pixel(rendered, 2, 2)[0]).toBeCloseTo(128, -1)
  expect(pixel(rendered, 2, 2)[2]).toBeCloseTo(128, -1)
})

it('encodes a labelled WebP loop in which the foreground passes left and right over the background', async () => {
  const { kernel, edit, blue, red, green } = await open()
  const layers = [blue, { ...red, opacity: 1 }, green]
  const bytes = await exported(kernel, await kernel.prepareLayers({ ...edit, layers }, 'webp'))
  expect(await pictureLabel(bytes)).toBe(label)
  const animation = sharp(bytes, { animated: true })
  const meta = await animation.metadata()
  expect(meta).toMatchObject({ format: 'webp', width: 4, pageHeight: 4, loop: 0 })
  expect(meta.delay!.reduce((sum, milliseconds) => sum + milliseconds, 0)).toBeCloseTo(2000, -2)
  const data = await animation.ensureAlpha().raw().toBuffer()
  // WebP can merge identical consecutive frames and subsample colour. Compare the red on opposite edges.
  const shift = Array.from({ length: meta.pages! }, (_, i) => {
    const row = i * 4 + 1
    return pixel(data, 3, row)[0]! - pixel(data, 0, row)[0]!
  })
  expect(Math.max(...shift)).toBeGreaterThan(40)
  expect(Math.min(...shift)).toBeLessThan(-40)
})

it('does not count hidden and zero-opacity layers towards a parallax animation', async () => {
  const { kernel, edit, blue, red, green } = await open()
  const layers = [blue, { ...red, opacity: 0 }, green]
  await expect(kernel.prepareLayers({ ...edit, layers }, 'webp')).rejects.toMatchObject({
    code: 'refused',
    message: expect.stringContaining('两个可见图层'),
  })
})

it('ties the layer edit to the selected result even if another candidate has the same flattened image', async () => {
  const { kernel, make, edit, params } = await open()
  const id = await make({ ...params, results: [{ asset: edit.asset, width: 4, height: 4 }, ...params.results] })
  await expect(kernel.composeLayers({ ...edit, id })).rejects.toMatchObject({ code: 'conflict' })
  const file = await kernel.prepareLayers({ ...edit, id, resultIndex: 1 }, 'png')
  expect(
    pixel(
      await sharp(await exported(kernel, file))
        .raw()
        .toBuffer(),
      2,
      2,
    ),
  ).toEqual([128, 0, 128, 255])
})

it('refuses paths, oversized and empty stacks, unauthorized saves, and downloads prepared in a project that is no longer open', async () => {
  const { kernel, edit, blue } = await open()
  const principal: Principal = { kind: 'person', id: 'viewer', name: 'Viewer', scopes: ['view'], createdAt: 1, expiresAt: null }
  await expect(kernel.dispatch('composeLayers', [edit], { principal })).rejects.toMatchObject({ code: 'forbidden' })
  for (const layers of [[], Array(MAX_LAYERS + 1).fill(blue), [{ ...blue, asset: '../other.png' }], [{ ...blue, scale: 50 }]])
    await expect(kernel.dispatch('prepareLayers', [{ ...edit, layers }, 'psd'], { principal })).rejects.toMatchObject({ code: 'invalid' })
  await expect(kernel.composeLayers({ ...edit, id: 'deleted' })).rejects.toMatchObject({ code: 'conflict' })
  await expect(kernel.composeLayers({ ...edit, layers: [{ ...blue, asset: `${'0'.repeat(64)}.png` }] })).rejects.toMatchObject({
    code: 'not-found',
  })
  const url = await kernel.prepareLayers(edit, 'svg')
  await kernel.newProject()
  expect(kernel.download(url.split('/')[2]!)).toBeNull()
  await expect(kernel.prepareLayers(edit, 'svg')).rejects.toMatchObject({ code: 'conflict' })
})

it('does not accept project layer calls on a worker', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'picreation-layer-worker-'))
  const worker = await createKernel({ dataDir, worker: true, noHalt: true, pluginDirs: [], version: '1.0.0' })
  try {
    for (const name of ['composeLayers', 'prepareLayers']) {
      await expect(worker.dispatch(name, [], {})).rejects.toMatchObject({ code: 'not-found' })
    }
  } finally {
    await worker.close()
    await rm(dataDir, { force: true, recursive: true })
  }
})
