import { crc32, deflateSync } from 'node:zlib'
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { INFLATED_TEXT_LIMIT, LONGEST_TEXT, READERS, textsOf } from './read.ts'

const pixels = () => sharp({ create: { width: 96, height: 64, channels: 3, background: '#3a60c0' } })

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'latin1')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, crc])
}

const key = (k: string) => Buffer.from(`${k}\0`, 'latin1')
/** Each text chunk type as other tools write it. */
const TEXT_CHUNKS = {
  iTXt: (k: string, text: string) => chunk('iTXt', Buffer.concat([key(k), Buffer.from([0, 0, 0, 0]), Buffer.from(text, 'utf8')])),
  compressed: (k: string, text: string) =>
    chunk('iTXt', Buffer.concat([key(k), Buffer.from([1, 0, 0, 0]), deflateSync(Buffer.from(text, 'utf8'))])),
  tEXt: (k: string, text: string) => chunk('tEXt', Buffer.concat([key(k), Buffer.from(text, 'latin1')])),
  zTXt: (k: string, text: string) => chunk('zTXt', Buffer.concat([key(k), Buffer.from([0]), deflateSync(Buffer.from(text, 'latin1'))])),
}

/** A PNG with text chunks right after its header. */
async function pngWith(texts: Record<string, string>, as: keyof typeof TEXT_CHUNKS = 'iTXt'): Promise<Buffer> {
  const png = await pixels().png().toBuffer()
  const chunks = Object.entries(texts).map(([k, text]) => TEXT_CHUNKS[as](k, text))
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

/** What the importers take from a file, by importer id. */
const readAll = (file: Buffer, mime = 'image/png') =>
  Object.fromEntries(Object.entries(READERS).map(([id, read]) => [id, read(textsOf(file, mime))]))

const A1111 = [
  'a lighthouse at dusk, <lora:ink wash:0.7>, (warm light:1.2) <lora:grain>',
  'Negative prompt: blurry, lowres',
  'Steps: 28, Sampler: DPM++ 2M, Schedule type: Karras, CFG scale: 6.5, Seed: 1234567, Size: 832x1216, Model hash: 31e35c80fc, Model: sd_xl_base_1.0, VAE hash: 235745af8d, VAE: sdxl_vae.safetensors, Lora hashes: "ink wash: 4a1c2b3d4e5f, grain: 0123456789", Version: f2.0.1',
].join('\n')

const COMFY = {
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
  '9': { class_type: 'LoraLoaderModelOnly', inputs: { model: ['4', 0], lora_name: 'sub/film.safetensors', strength_model: 0.4 } },
  '10': { class_type: 'LoraLoader', inputs: { model: ['9', 0], clip: ['4', 1], lora_name: 'x.safetensors', strength_model: 0.8 } },
  '5': { class_type: 'EmptyLatentImage', inputs: { width: 768, height: 512, batch_size: 1 } },
  '6': { class_type: 'CLIPTextEncode', inputs: { text: ['11', 0], clip: ['10', 1] } },
  '11': { class_type: 'PrimitiveString', inputs: { value: '雪山上的小屋' } },
  '7': { class_type: 'CLIPTextEncode', inputs: { text: 'watermark', clip: ['10', 1] } },
}

/** `invokeai_metadata` as InvokeAI 5 writes it. */
const INVOKE = {
  app_version: '5.6.0',
  metadata_version: 1,
  generation_mode: 'sdxl_txt2img',
  positive_prompt: 'a red fox in snow',
  negative_prompt: 'text',
  seed: 3141592,
  steps: 25,
  cfg_scale: 5.5,
  scheduler: 'dpmpp_2m_k',
  width: 1024,
  height: 768,
  model: { key: 'k1', hash: 'blake3:' + 'ab'.repeat(32), name: 'Juggernaut XL v9', base: 'sdxl', type: 'main' },
  vae: { key: 'k2', hash: 'sha256:' + 'cd'.repeat(32), name: 'sdxl-vae-fp16-fix', base: 'sdxl', type: 'vae' },
  loras: [{ model: { key: 'k3', hash: 'blake3:' + 'ef'.repeat(32), name: 'pixel-art', base: 'sdxl', type: 'lora' }, weight: 0.75 }],
}

describe('reading the recipe other tools write into a picture', () => {
  it.each([
    [
      'A1111 parameters in a PNG',
      () => pngWith({ parameters: A1111 }),
      'image/png',
      'a1111',
      {
        settings: {
          prompt: 'a lighthouse at dusk, (warm light:1.2)',
          negative: 'blurry, lowres',
          steps: 28,
          sampler: 'dpmpp_2m',
          scheduler: 'karras',
          cfg: 6.5,
          seed: 1234567,
          width: 832,
          height: 1216,
        },
        refs: [
          { kind: 'model', name: 'sd_xl_base_1.0', autov2: '31e35c80fc' },
          { kind: 'vae', name: 'sdxl_vae', autov2: '235745af8d' },
          { kind: 'lora', name: 'ink wash', strength: 0.7, autov3: '4a1c2b3d4e5f' },
          { kind: 'lora', name: 'grain', strength: 1, autov2: '0123456789' },
        ],
      },
    ],
    [
      'A1111 parameters in a JPEG',
      () => jpegWithComment(A1111),
      'image/jpeg',
      'a1111',
      { settings: { prompt: 'a lighthouse at dusk, (warm light:1.2)', seed: 1234567 } },
    ],
    [
      'a ComfyUI graph with LoRA loaders',
      () => pngWith({ prompt: JSON.stringify(COMFY), workflow: '{}' }),
      'image/png',
      'comfyui',
      {
        settings: {
          prompt: '雪山上的小屋',
          negative: 'watermark',
          seed: 42,
          steps: 20,
          cfg: 7,
          sampler: 'euler_ancestral',
          scheduler: 'normal',
          width: 768,
          height: 512,
        },
        refs: [
          { kind: 'model', name: 'dreamshaper_8' },
          { kind: 'lora', name: 'film', strength: 0.4 },
          { kind: 'lora', name: 'x', strength: 0.8 },
        ],
      },
    ],
    [
      'InvokeAI metadata',
      () => pngWith({ invokeai_metadata: JSON.stringify(INVOKE) }),
      'image/png',
      'invoke',
      {
        settings: {
          prompt: 'a red fox in snow',
          negative: 'text',
          seed: 3141592,
          steps: 25,
          cfg: 5.5,
          sampler: 'dpmpp_2m',
          scheduler: 'karras',
          width: 1024,
          height: 768,
        },
        refs: [
          { kind: 'model', name: 'Juggernaut XL v9', blake3: 'ab'.repeat(32), family: 'sdxl' },
          { kind: 'vae', name: 'sdxl-vae-fp16-fix', sha256: 'cd'.repeat(32), family: 'sdxl' },
          { kind: 'lora', name: 'pixel-art', blake3: 'ef'.repeat(32), family: 'sdxl', strength: 0.75 },
        ],
      },
    ],
  ])('reads %s', async (_, make, mime, id, expected) => {
    expect(readAll(await make(), mime)[id]).toMatchObject(expected)
  })

  it('reads an InvokeAI 3 recipe, which names models by model_name and base_model', async () => {
    const v3 = {
      ...INVOKE,
      model: { model_name: 'dreamshaper_8', base_model: 'sd-1', model_type: 'main' },
      vae: null,
      loras: [{ lora: { model_name: 'ink', base_model: 'sd-1' }, weight: 0.5 }],
    }
    expect(readAll(await pngWith({ invokeai_metadata: JSON.stringify(v3) }))['invoke']).toMatchObject({
      refs: [
        { kind: 'model', name: 'dreamshaper_8', family: 'sd1' },
        { kind: 'lora', name: 'ink', family: 'sd1', strength: 0.5 },
      ],
    })
  })

  it("reads a ComfyUI editor workflow when the file has no API graph, by the sampler's widgets and its links", async () => {
    const workflow = {
      nodes: [
        {
          id: 3,
          type: 'KSampler',
          inputs: [
            { name: 'model', link: 4 },
            { name: 'positive', link: 1 },
            { name: 'negative', link: 2 },
            { name: 'latent_image', link: 3 },
          ],
          widgets_values: [7, 'fixed', 12, 4.5, 'euler', 'karras', 1],
        },
        { id: 6, type: 'CLIPTextEncode', inputs: [], widgets_values: ['a red fox'] },
        { id: 7, type: 'CLIPTextEncode', inputs: [], widgets_values: ['text'] },
        { id: 5, type: 'EmptyLatentImage', inputs: [], widgets_values: [640, 448, 1] },
        { id: 8, type: 'LoraLoader', inputs: [], widgets_values: ['ink.safetensors', 0.6, 1] },
      ],
      links: [
        [1, 6, 0, 3, 1, 'CONDITIONING'],
        [2, 7, 0, 3, 2, 'CONDITIONING'],
        [3, 5, 0, 3, 3, 'LATENT'],
        [4, 8, 0, 3, 0, 'MODEL'],
      ],
    }
    expect(readAll(await pngWith({ workflow: JSON.stringify(workflow) }))['comfyui']).toMatchObject({
      settings: { prompt: 'a red fox', negative: 'text', seed: 7, steps: 12, cfg: 4.5, width: 640, height: 448 },
      refs: [{ kind: 'lora', name: 'ink', strength: 0.6 }],
    })
  })

  it.each(['tEXt', 'zTXt', 'compressed'] as const)('finds the text of a PNG %s chunk', async (as) => {
    expect(readAll(await pngWith({ parameters: 'a cat\nSteps: 9, Seed: 5' }, as))['a1111']).toMatchObject({ settings: { prompt: 'a cat' } })
  })

  it('skips deflated text past the limit and still reads the other chunks', async () => {
    const png = await pixels().png().toBuffer()
    const bomb = TEXT_CHUNKS.zTXt('comment', 'x'.repeat(INFLATED_TEXT_LIMIT + 1))
    const file = Buffer.concat([png.subarray(0, 33), bomb, TEXT_CHUNKS.tEXt('parameters', 'a cat\nSteps: 9'), png.subarray(33)])
    expect([...textsOf(file, 'image/png').keys()]).toEqual(['parameters'])
  })

  it("names the model of a parameters line PiCreation wrote by its Model id, not the model's display name", async () => {
    const line = 'a cat\nSteps: 9, Seed: 5, Model: Moss Image, Model id: moss-image, Version: PiCreation 1.4.0'
    expect(readAll(await pngWith({ parameters: line }))['a1111']).toMatchObject({ refs: [{ kind: 'model', name: 'moss-image' }] })
  })

  it('names the keys of a parameters line that set how the picture is made and that it does not read', async () => {
    const line = 'a cat\nSteps: 9, Clip skip: 2, Seed: 5, Denoising strength: 0.4, TI hashes: "bad: 0123456789ab", Version: v1.10.1'
    expect(readAll(await pngWith({ parameters: line }))['a1111']).toMatchObject({
      settings: { unread: ['Clip skip', 'Denoising strength'] },
    })
  })

  // Looking through the rest of the text anew at each of these takes half a minute.
  it.each([
    ['descriptions in XMP that never end', 'XML:com.adobe.xmp', '<dc:description>'.repeat(9_000) + '<rdf:li'.repeat(9_000), null],
    ['one word without an end', 'parameters', `a boat\nSteps: 9, ${'a'.repeat(250_000)}`, 'a boat'],
    ['LoRA tags without an end', 'parameters', `a boat ${'<lora:a'.repeat(70_000)}\nSteps: 9`, expect.stringMatching(/^a boat <lora:a/)],
    ['blanks between two words', 'parameters', `a${' '.repeat(250_000)}boat\nSteps: 9`, 'a boat'],
    ['empty lines between two words', 'parameters', `a${'\n'.repeat(250_000)}boat\nSteps: 9`, expect.stringMatching(/^a\n+boat$/)],
  ])('reads at once a text of a quarter of a megabyte made of %s', { timeout: 5_000 }, async (_what, keyword, text, prompt) => {
    const read = READERS['a1111']!(textsOf(await pngWith({ [keyword]: text }), 'image/png'))
    expect(read && 'settings' in read ? read.settings.prompt : null).toEqual(prompt)
  })

  it('passes over a text that is longer than any tool writes', async () => {
    const texts = { parameters: `${'a boat, '.repeat(LONGEST_TEXT / 8)}\nSteps: 9`, prompt: '{}' }
    expect(readAll(await pngWith(texts))['a1111']).toBeNull()
  })

  it('finds nothing in a picture without generation data, or with text that only looks like it', async () => {
    const none = { a1111: null, comfyui: null, invoke: null, picreation: null }
    expect(readAll(await pixels().png().toBuffer())).toEqual(none)
    expect(readAll(await pngWith({ parameters: 'just a caption', prompt: '{"not": "a graph"}', invokeai_metadata: '{}' }))).toEqual(none)
  })
})
