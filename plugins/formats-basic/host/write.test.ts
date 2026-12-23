import type { ExportMeta, ExportProvenance } from '@picreation/plugin-api'
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { jpegXmp, parameters, pngText, webpXmp } from './write.ts'

const recipe = {
  output: 'image',
  prompt: '雾中灯塔',
  negative: '模糊',
  model: 'sdxl-base',
  tier: '',
  loras: [{ id: 'ink', strength: 0.8 }],
  sampler: 'euler',
  scheduler: 'karras',
  vae: 'sdxl-vae',
  steps: 30,
  cfg: 6,
  shift: 0,
  seed: null,
  width: 96,
  height: 64,
}

const provenance = (models: ExportProvenance['models']): ExportProvenance => ({
  app: '1.4.0',
  backend: { id: 'diffusers', plugin: 'picreation.backend-diffusers', version: '0.2.0' },
  models,
})

const meta = (extra: Partial<ExportMeta> = {}): ExportMeta => ({
  name: '灯塔',
  recipe,
  seed: 11,
  modelName: 'SDXL Base',
  edits: [],
  ...extra,
})

const picture = () => sharp({ create: { width: 96, height: 64, channels: 3, background: '#c0603a' } })

/** What another tool reads back: the PNG text chunks, or the XMP description and the app's JSON in it. */
async function readBack(file: Buffer) {
  const m = await sharp(file).metadata()
  const text = Object.fromEntries((m.comments ?? []).map((c) => [c.keyword, c.text]))
  const xmp = m.xmp?.toString() ?? ''
  const unxml = (s: string) =>
    s
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
  const own = text['picreation'] ?? unxml(xmp.match(/<picreation:recipe>(.*)<\/picreation:recipe>/s)?.[1] ?? '{}')
  const description = text['parameters'] ?? unxml(xmp.match(/<dc:description>.*?<rdf:li[^>]*>(.*?)<\/rdf:li>/s)?.[1] ?? '')
  return { own: JSON.parse(own) as Record<string, unknown>, description }
}

describe('writing the recipe into a picture', () => {
  it.each([
    ['PNG', () => picture().png().toBuffer(), pngText],
    ['JPEG', () => picture().jpeg().toBuffer(), jpegXmp],
    ['WebP', () => picture().webp().toBuffer(), webpXmp],
    ['lossless WebP with alpha', () => picture().ensureAlpha(0.5).webp({ lossless: true }).toBuffer(), webpXmp],
  ])('a %s carries the recipe and seed that a reader takes back', async (_, make, write) => {
    const before = await make()
    const after = write(before, meta({ provenance: provenance([]) }))
    const { own, description } = await readBack(after)
    expect(own).toMatchObject({ app: 'PiCreation', name: '灯塔', recipe, seed: 11, provenance: { app: '1.4.0' } })
    expect(description).toMatch(/^雾中灯塔\nNegative prompt: 模糊\nSteps: 30, .*Seed: 11, Size: 96x64/)
    expect(await sharp(after).metadata()).toMatchObject({ width: 96, height: 64 })
  })

  const model = { kind: 'model' as const, id: 'sdxl-base', name: 'SDXL Base', sha256: 'A1B2C3D4E5F6'.padEnd(64, '0') }
  const lora = { kind: 'lora' as const, id: 'ink', name: 'Ink Wash', sha256: 'fe'.repeat(32) }
  const vae = { kind: 'vae' as const, id: 'sdxl-vae', name: 'SDXL VAE', sha256: '0123456789'.padEnd(64, 'f') }
  it.each([
    ['none of the files hashed', [], {}],
    ['only the model hashed', [model], { 'Model hash': 'a1b2c3d4e5' }],
    [
      'the model, LoRA and VAE hashed',
      [model, lora, vae],
      { 'Model hash': 'a1b2c3d4e5', 'VAE hash': '0123456789', 'Lora hashes': '"Ink Wash: fefefefefe"' },
    ],
  ])('the parameters line with %s names those hashes, in AutoV2, and the version', (_, models, hashes) => {
    const line = parameters(meta({ provenance: provenance(models) }))?.split('\n')[2] ?? ''
    // A field starts at ", Key: " outside the quotes that hold a list.
    const fields = Object.fromEntries(line.split(/, (?=[A-Z][A-Za-z ]*: )/).map((f) => f.split(/: (.*)/s)))
    expect(Object.fromEntries(Object.entries(fields).filter(([key]) => key.includes(' hash')))).toEqual(hashes)
    expect(fields['Version']).toBe('PiCreation 1.4.0')
  })

  it.each([
    ['names the VAE as the result recorded it', [vae], 'SDXL VAE'],
    ['leaves out a VAE the result did not record', [], undefined],
  ])('the parameters line %s, never by its id', (_, models, name) => {
    const line = parameters(
      meta({
        recipe: { ...recipe, vae: `sha256:${vae.sha256}` },
        provenance: provenance(models.map((m) => ({ ...m, id: `sha256:${m.sha256}` }))),
      }),
    )
    const fields = Object.fromEntries((line?.split('\n')[2] ?? '').split(/, (?=[A-Z][A-Za-z ]*: )/).map((f) => f.split(/: (.*)/s)))
    expect(fields['VAE']).toBe(name)
  })

  it('the parameters line leaves out a setting left empty, as the tier of a model without tiers is', () => {
    const line = parameters(meta({ recipe: { ...recipe, tier: '' } }))?.split('\n')[2] ?? ''
    const fields = Object.fromEntries(line.split(/, (?=[A-Z][A-Za-z ]*: )/).map((f) => f.split(/: (.*)/s)))
    expect({ tier: 'Tier' in fields, model: fields['Model id'] }).toEqual({ tier: false, model: 'sdxl-base' })
  })

  const graph = { '3': { class_type: 'KSampler', inputs: { seed: 11 } } }
  it.each([
    ['a ComfyUI graph', 'comfy-api', graph],
    ['a platform’s request body', 'json', null],
  ] as const)('a PNG made from %s carries it as ComfyUI’s prompt only when it is a graph', async (_, format, prompt) => {
    const png = pngText(await picture().png().toBuffer(), meta({ request: { title: '请求', format, body: graph } }))
    const text = Object.fromEntries(((await sharp(png).metadata()).comments ?? []).map((c) => [c.keyword, c.text]))
    expect(JSON.parse(text['prompt'] ?? 'null')).toEqual(prompt)
    expect((await readBack(png)).own['name']).toBe('灯塔')
  })

  it.each([
    ['JPEG', () => picture().jpeg().toBuffer(), jpegXmp],
    ['WebP', () => picture().webp().toBuffer(), webpXmp],
  ])('a %s carries no ComfyUI graph', async (_, make, write) => {
    const written = write(await make(), meta({ request: { title: '请求', format: 'comfy-api', body: graph } }))
    expect(written.includes(Buffer.from('KSampler'))).toBe(false)
  })

  it('splices XMP into a JPEG without changing a pixel', async () => {
    const noise = Buffer.from(Array.from({ length: 96 * 64 * 3 }, (_, i) => (i * 7919) % 251))
    const jpeg = await sharp(noise, { raw: { width: 96, height: 64, channels: 3 } })
      .jpeg({ quality: 80 })
      .toBuffer()
    const pixels = (file: Buffer) => sharp(file).raw().toBuffer()
    expect((await pixels(jpegXmp(jpeg, meta()))).equals(await pixels(jpeg))).toBe(true)
  })

  it.each([
    ['PNG', () => picture().png().toBuffer(), pngText],
    ['JPEG', () => picture().jpeg().toBuffer(), jpegXmp],
    ['WebP', () => picture().webp().toBuffer(), webpXmp],
  ])('a %s written twice carries only the newer recipe', async (_, make, write) => {
    const twice = write(write(await make(), meta({ name: '旧灯塔' })), meta({ name: '新灯塔' }))
    expect((await readBack(twice)).own['name']).toBe('新灯塔')
    expect(twice.includes(Buffer.from('旧灯塔'))).toBe(false)
  })

  it('leaves what follows the end of a WebP where it was, such as a picture somebody appended', async () => {
    const appended = Buffer.from('ffd8ffe01000000000112233445566778899aabbccddeeff', 'hex')
    const webp = await picture().webp().toBuffer()
    const written = webpXmp(Buffer.concat([webp, appended]), meta())
    expect(written.subarray(-appended.length)).toEqual(appended)
    expect(await sharp(written).raw().toBuffer()).toEqual(await sharp(webp).raw().toBuffer())
    expect(written.readUInt32LE(4)).toBe(written.length - appended.length - 8)
  })

  it.each([
    ['JPEG', (xmp: string) => picture().jpeg().withXmp(xmp).toBuffer(), jpegXmp],
    ['WebP', (xmp: string) => picture().webp().withXmp(xmp).toBuffer(), webpXmp],
  ])('a %s keeps what its platform says in XMP, but for its title and description', async (_, make, write) => {
    const platform = [
      '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
      '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/"',
      ' xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/" Iptc4xmpExt:DigitalSourceType="trainedAlgorithmicMedia">',
      '<dc:description><rdf:Alt><rdf:li xml:lang="x-default">a lighthouse</rdf:li></rdf:Alt></dc:description>',
      '</rdf:Description></rdf:RDF></x:xmpmeta>',
    ].join('')
    const written = write(await make(platform), meta())
    const xmp = (await sharp(written).metadata()).xmp?.toString() ?? ''
    expect(xmp).toContain('Iptc4xmpExt:DigitalSourceType="trainedAlgorithmicMedia"')
    expect(xmp.match(/<dc:description>/g)).toHaveLength(1)
    expect((await readBack(written)).description).toMatch(/^雾中灯塔\n/)
  })
})
