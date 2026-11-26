import { mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32 } from 'node:zlib'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { embeddedRecipe } from './embedded'
import { createKernel, type Kernel } from './kernel'
import { defaultRecipe, IMAGE, type ImageParams } from './shared/image'

const base = {
  ...defaultRecipe(
    { model: 'moss-image', tier: 'high', width: 1024, height: 1024, count: 1 },
    { models: [], samplers: ['euler', 'dpmpp_2m'], schedulers: ['moss', 'karras'], capabilities: [], controls: [] },
  ),
  width: 96,
  height: 64,
}
const offers = { samplers: ['euler', 'euler_ancestral', 'dpmpp_2m'], schedulers: ['moss', 'karras', 'normal'] }

const pixels = () => sharp({ create: { width: 96, height: 64, channels: 3, background: '#3a60c0' } })

/** A PNG with text chunks right after its header, as other tools write them: tEXt for Latin-1 keys, iTXt for UTF-8. */
async function pngWith(texts: Record<string, string>): Promise<Buffer> {
  const png = await pixels().png().toBuffer()
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(data.length, 0)
    head.write(type, 4, 'latin1')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
    return Buffer.concat([head, data, crc])
  }
  const chunks = Object.entries(texts).map(([key, text]) =>
    chunk('iTXt', Buffer.concat([Buffer.from(key, 'latin1'), Buffer.from([0, 0, 0, 0, 0]), Buffer.from(text, 'utf8')])),
  )
  return Buffer.concat([png.subarray(0, 33), ...chunks, png.subarray(33)])
}

/** A JPEG whose EXIF holds `text` as A1111 writes it: a UserComment in the Exif IFD, `UNICODE` then UTF-16 big-endian. */
async function jpegWithComment(text: string): Promise<Buffer> {
  const jpeg = await pixels().jpeg().toBuffer()
  const comment = Buffer.concat([Buffer.from('UNICODE\0', 'latin1'), Buffer.from(text, 'utf16le').swap16()])
  const tiff = Buffer.alloc(8 + 2 + 12 + 4 + 2 + 12 + 4)
  tiff.write('MM', 0, 'latin1')
  tiff.writeUInt16BE(42, 2)
  tiff.writeUInt32BE(8, 4)
  // IFD0: one entry, the pointer to the Exif IFD.
  tiff.writeUInt16BE(1, 8)
  tiff.writeUInt16BE(0x8769, 10)
  tiff.writeUInt16BE(4, 12)
  tiff.writeUInt32BE(1, 14)
  tiff.writeUInt32BE(26, 18)
  // The Exif IFD: one entry, the UserComment, whose bytes follow the IFD.
  tiff.writeUInt16BE(1, 26)
  tiff.writeUInt16BE(0x9286, 28)
  tiff.writeUInt16BE(7, 30)
  tiff.writeUInt32BE(comment.length, 32)
  tiff.writeUInt32BE(tiff.length, 36)
  const exif = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff, comment])
  const app1 = Buffer.alloc(4)
  app1.writeUInt16BE(0xffe1, 0)
  app1.writeUInt16BE(exif.length + 2, 2)
  return Buffer.concat([jpeg.subarray(0, 2), app1, exif, jpeg.subarray(2)])
}

const read = async (file: Buffer) => embeddedRecipe(await sharp(file).metadata(), base, offers)

const A1111 = [
  'a lighthouse at dusk, (warm light:1.2)',
  'Negative prompt: blurry, lowres',
  'Steps: 28, Sampler: DPM++ 2M, Schedule type: Karras, CFG scale: 6.5, Seed: 1234567, Size: 832x1216, Model hash: 31e35c80fc, Model: sd_xl_base_1.0, Lora hashes: "a: 1, b: 2", Version: f2.0.1',
].join('\n')

describe('recipes carried in picture files', () => {
  it.each([
    ['a PNG', () => pngWith({ parameters: A1111 })],
    ['a JPEG', () => jpegWithComment(A1111)],
  ])('reads the parameters text A1111 and Forge write into %s', async (_, make) => {
    const found = await read(await make())
    expect(found?.source).toBe('A1111')
    expect(found?.recipe).toMatchObject({
      prompt: 'a lighthouse at dusk, (warm light:1.2)',
      negative: 'blurry, lowres',
      steps: 28,
      sampler: 'dpmpp_2m',
      scheduler: 'karras',
      cfg: 6.5,
      seed: 1234567,
      width: 832,
      height: 1216,
      model: 'sd_xl_base_1.0',
    })
  })

  it('reads the first sampler of a ComfyUI graph and follows its inputs back to the descriptions, model and size', async () => {
    const prompt = {
      '3': {
        class_type: 'KSampler',
        inputs: {
          seed: 42,
          steps: 20,
          cfg: 7,
          sampler_name: 'euler_ancestral',
          scheduler: 'normal',
          denoise: 1,
          model: ['10', 0],
          positive: ['6', 0],
          negative: ['7', 0],
          latent_image: ['5', 0],
        },
      },
      '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'models/dreamshaper_8.safetensors' } },
      '10': { class_type: 'LoraLoader', inputs: { model: ['4', 0], clip: ['4', 1], lora_name: 'x.safetensors' } },
      '5': { class_type: 'EmptyLatentImage', inputs: { width: 768, height: 512, batch_size: 1 } },
      '6': { class_type: 'CLIPTextEncode', inputs: { text: ['11', 0], clip: ['10', 1] } },
      '11': { class_type: 'PrimitiveString', inputs: { value: '雪山上的小屋' } },
      '7': { class_type: 'CLIPTextEncode', inputs: { text: 'watermark', clip: ['10', 1] } },
    }
    const found = await read(await pngWith({ prompt: JSON.stringify(prompt), workflow: '{}' }))
    expect(found?.source).toBe('ComfyUI')
    expect(found?.recipe).toMatchObject({
      prompt: '雪山上的小屋',
      negative: 'watermark',
      seed: 42,
      steps: 20,
      cfg: 7,
      sampler: 'euler_ancestral',
      scheduler: 'normal',
      width: 768,
      height: 512,
      model: 'dreamshaper_8',
    })
  })

  it("reads a ComfyUI editor workflow when the file has no API graph, by the sampler's widgets and its links", async () => {
    const workflow = {
      nodes: [
        {
          id: 3,
          type: 'KSampler',
          inputs: [
            { name: 'positive', link: 1 },
            { name: 'negative', link: 2 },
            { name: 'latent_image', link: 3 },
          ],
          widgets_values: [7, 'fixed', 12, 4.5, 'euler', 'karras', 1],
        },
        { id: 6, type: 'CLIPTextEncode', inputs: [], widgets_values: ['a red fox'] },
        { id: 7, type: 'CLIPTextEncode', inputs: [], widgets_values: ['text'] },
        { id: 5, type: 'EmptyLatentImage', inputs: [], widgets_values: [640, 448, 1] },
      ],
      links: [
        [1, 6, 0, 3, 1, 'CONDITIONING'],
        [2, 7, 0, 3, 2, 'CONDITIONING'],
        [3, 5, 0, 3, 3, 'LATENT'],
      ],
    }
    const found = await read(await pngWith({ workflow: JSON.stringify(workflow) }))
    expect(found?.recipe).toMatchObject({ prompt: 'a red fox', negative: 'text', seed: 7, steps: 12, cfg: 4.5, width: 640, height: 448 })
  })

  it("keeps the backend's sampler for one it does not offer, and an engine's own name for a model it does not have", async () => {
    const found = await read(
      await pngWith({ parameters: 'a cat\nSteps: 9, Sampler: Heun, CFG scale: 2, Seed: 5, Size: 512x512, Model: flux1-dev' }),
    )
    expect(found?.recipe).toMatchObject({ sampler: base.sampler, scheduler: base.scheduler, model: 'flux1-dev' })
  })

  it('finds nothing in a picture without generation data, or with text that only looks like it', async () => {
    expect(await read(await pixels().png().toBuffer())).toBeNull()
    expect(await read(await pngWith({ parameters: 'just a caption', prompt: '{"not": "a graph"}' }))).toBeNull()
  })
})

describe('importing a picture that carries its recipe', () => {
  let dir = ''
  let kernel: Kernel

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-embedded-'))
    // The built-in formats write the recipe into exported files.
    await mkdir(join(dir, 'plugins'))
    await symlink(fileURLToPath(new URL('../../../plugins/formats-basic', import.meta.url)), join(dir, 'plugins', 'formats-basic'))
    kernel = await createKernel({
      dataDir: join(dir, 'data'),
      projectsDir: join(dir, 'projects'),
      pluginDirs: [join(dir, 'plugins')],
      version: '1.0.0',
    })
    await new Promise<void>((resolve) =>
      kernel.on('plugins', ({ plugins }) => plugins.some((p) => p.id === 'picreation.formats-basic' && p.state === 'active') && resolve()),
    )
  })

  afterAll(async () => {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  })

  it('gets back the recipe, name and seed PiCreation exported the picture with', async () => {
    const recipe = { ...base, prompt: '黄昏的灯塔', seed: null }
    const png = await pixels().png().toBuffer()
    const asset = await kernel.importImage(new Uint8Array(png))
    const params: ImageParams = {
      name: '灯塔',
      recipe,
      results: [{ asset, width: 96, height: 64, made: { recipe, inputs: [], seed: 99 } }],
      current: 0,
      size: 260,
      steps: [],
      outputs: {},
    }
    const created = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    const node = (created.ok && (created.result as { id: string }).id) || ''
    const out = join(dir, 'out')
    for (const format of ['png', 'jpeg', 'webp'] as const) {
      const options = {
        pictures: [{ node }],
        format,
        quality: 90,
        size: { kind: 'original' as const },
        naming: `{name}-${format}`,
        metadata: true,
      }
      await kernel.exportPictures(options, out, 'job')
      const exported = await readFile(join(out, `灯塔-${format}.${format === 'jpeg' ? 'jpg' : format}`))
      const info = await kernel.pictureInfo(await kernel.importImage(new Uint8Array(exported)))
      expect(info).toEqual({ width: 96, height: 64, source: 'PiCreation', name: '灯塔', recipe: { ...recipe, seed: 99 } })
    }
  })

  it('builds a recipe from the backend defaults with the size the picture has, when the file names none', async () => {
    const png = await pngWith({ parameters: 'a boat\nSteps: 9, Sampler: Euler, CFG scale: 2, Seed: 5' })
    const info = await kernel.pictureInfo(await kernel.importImage(new Uint8Array(png)))
    expect(info.recipe).toMatchObject({ prompt: 'a boat', steps: 9, seed: 5, width: 96, height: 64 })
  })
})
