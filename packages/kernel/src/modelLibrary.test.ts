import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Contributes, Manifest } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { APP_MANIFEST } from './appManifest'
import { Contributions } from './contributions'
import { ModelLibrary } from './modelLibrary'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-library-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** A safetensors file of one-byte tensors with these names, and `extra` bytes after them to set it apart. */
async function safetensors(path: string, names: string[], extra = ''): Promise<string> {
  const tensors = Object.fromEntries(names.map((n, i) => [n, { dtype: 'U8', shape: [1], data_offsets: [i, i + 1] }]))
  const header = Buffer.from(JSON.stringify(tensors))
  const length = Buffer.alloc(8)
  length.writeBigUInt64LE(BigInt(header.length))
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, Buffer.concat([length, header, Buffer.alloc(names.length), Buffer.from(extra)]))
  return path
}

async function open(index = new Contributions(APP_MANIFEST, () => {}), pending?: (folder: string) => boolean): Promise<ModelLibrary> {
  const library = new ModelLibrary(
    join(dir, 'data/library.json'),
    join(dir, 'data/models'),
    () => {},
    () => {},
    index,
    pending,
  )
  await mkdir(join(dir, 'data'), { recursive: true })
  await library.load()
  await library.idle()
  return library
}

const LORA = ['lora_unet_input_blocks_1.lora_down.weight']

describe('ModelLibrary', () => {
  it('lists the model files of an imported folder where they are, copying nothing', async () => {
    const lora = await safetensors(join(dir, 'mine/loras/film.safetensors'), LORA)
    await writeFile(join(dir, 'mine/notes.txt'), 'not a model')
    const library = await open()
    await library.import([join(dir, 'mine')])
    await library.idle()
    expect(library.list()).toMatchObject([{ path: lora, kind: 'lora', architecture: 'sd1', downloaded: false, card: { name: 'film' } }])
    expect(await readdir(join(dir, 'data'))).toEqual(['library.json'])
  })

  it('writes nothing more once closed, even with a scan under way when it was', async () => {
    for (let i = 0; i < 40; i++) await safetensors(join(dir, `many/loras/l${i}.safetensors`), LORA, String(i))
    const library = await open()
    const scanning = library.import([join(dir, 'many')])
    await library.close()
    const after = await stat(join(dir, 'data/library.json'))
    await scanning.catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect((await stat(join(dir, 'data/library.json'))).mtimeMs).toBe(after.mtimeMs)
    expect((await readdir(join(dir, 'data'))).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })

  it('lists the same bytes in two places once, as the app’s own copy with the other as a copy', async () => {
    const own = await safetensors(join(dir, 'data/models/film.safetensors'), LORA)
    const theirs = await safetensors(join(dir, 'ComfyUI/models/loras/film-copy.safetensors'), LORA)
    const library = await open()
    await library.import([join(dir, 'ComfyUI/models')], 'ComfyUI')
    await library.idle()
    expect(library.list()).toMatchObject([{ path: own, copies: [theirs], downloaded: true, id: expect.stringMatching(/^sha256:/) }])
  })

  it('deletes a model the app downloaded, and only forgets one it was pointed at', async () => {
    const own = await safetensors(join(dir, 'data/models/own.safetensors'), LORA, 'own')
    const theirs = await safetensors(join(dir, 'mine/theirs.safetensors'), LORA, 'theirs')
    const library = await open()
    await library.import([theirs])
    await library.idle()
    const id = (path: string) => library.list().find((e) => e.path === path)!.id
    await expect(library.remove(id(theirs))).rejects.toThrow('只能删除应用下载的模型')
    await library.remove(id(own))
    await library.forget(theirs)
    expect(library.list()).toEqual([])
    await expect(stat(own)).rejects.toThrow()
    expect(await readFile(theirs)).toBeTruthy()
  })

  it('lists a folder a plugin’s rule describes as one model, and not the files in it', async () => {
    for (const part of ['transformer', 'text_encoder', 'tokenizer', 'vae'])
      await mkdir(join(dir, 'data/models/MOSS-Image', part), { recursive: true })
    await safetensors(join(dir, 'data/models/MOSS-Image/vae/model.safetensors'), ['decoder.conv_in.weight'])
    const library = await open()
    library.classify({ kind: 'model', architecture: 'moss-image', folder: ['transformer', 'text_encoder', 'tokenizer', 'vae'] })
    await library.idle()
    expect(library.list()).toMatchObject([
      { path: join(dir, 'data/models/MOSS-Image'), format: 'folder', kind: 'model', architecture: 'moss-image' },
    ])
  })

  it('names a folder again that it worked out with other families, such as before an update', async () => {
    const folder = join(dir, 'data/models/LTX-2')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'model_index.json'), JSON.stringify({ _class_name: 'LTX2Pipeline' }))
    const { size, mtimeMs } = await stat(join(folder, 'model_index.json'))
    const known = { [folder]: { size, modified: mtimeMs, format: 'folder', kind: 'video', architecture: 'ltx' } }
    await mkdir(join(dir, 'data'), { recursive: true })
    await writeFile(join(dir, 'data/library.json'), JSON.stringify({ imports: [], known, told: {}, cards: {}, sources: {} }))
    const library = await open()
    expect(library.list()).toMatchObject([{ path: folder, kind: 'video', architecture: 'ltx2' }])
  })

  describe('families from the contributions index', () => {
    const mochi: Contributes = { modelFamilies: [{ id: 'mochi', name: 'Mochi', kind: 'video', diffusersClass: 'Mochi' }] }
    const plugin = (enabled: boolean) => ({
      manifest: {
        schemaVersion: 2,
        id: 'test.mochi',
        version: '0.1.0',
        name: 'Mochi',
        engines: { '@picreation/plugin-api': '^0.5.0' },
        contributes: mochi,
      } satisfies Manifest,
      builtIn: false,
      enabled,
    })

    it('uses the families of an enabled plugin and drops them when it is turned off', async () => {
      const folder = join(dir, 'data/models/mochi-1')
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'model_index.json'), JSON.stringify({ _class_name: 'MochiPipeline' }))
      const index = new Contributions(APP_MANIFEST, () => {})
      const library = await open(index)
      expect(library.list()).toMatchObject([{ path: folder, kind: 'model' }])
      expect(library.list()[0]?.architecture).toBeUndefined()
      index.rebuild([plugin(true)])
      library.declarationsChanged()
      await library.idle()
      expect(library.list()).toMatchObject([{ path: folder, kind: 'video', architecture: 'mochi' }])
      index.rebuild([plugin(false)])
      library.declarationsChanged()
      await library.idle()
      expect(library.list()[0]?.architecture).toBeUndefined()
    })

    it('keeps what it worked out when it starts again with the same families', async () => {
      const folder = join(dir, 'data/models/LTX-2')
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'model_index.json'), JSON.stringify({ _class_name: 'LTX2Pipeline' }))
      const first = new Contributions(APP_MANIFEST, () => {})
      first.rebuild([plugin(true)])
      await (await open(first)).close()
      const saved = JSON.parse(await readFile(join(dir, 'data/library.json'), 'utf8')) as {
        known: Record<string, { architecture: string }>
      }
      saved.known[folder]!.architecture = 'kept'
      await writeFile(join(dir, 'data/library.json'), JSON.stringify(saved))
      const again = new Contributions(APP_MANIFEST, () => {})
      again.rebuild([plugin(true)])
      expect((await open(again)).list()).toMatchObject([{ path: folder, architecture: 'kept' }])
    })
  })

  it('lists a finished download with where it came from, the mirror that served it and the card its asker gave it', async () => {
    const library = await open()
    const file = await safetensors(join(dir, 'data/models/film.safetensors'), LORA)
    await library.downloaded(file, {
      url: 'https://example.com/film.safetensors',
      servedFrom: 'https://mirror.example/film.safetensors',
      mirror: 'Mirror',
      site: 'Civitai',
      card: { name: 'Film', triggerWords: ['film'] },
    })
    await library.idle()
    expect(library.list()).toMatchObject([
      {
        path: file,
        downloaded: true,
        source: {
          url: 'https://example.com/film.safetensors',
          servedFrom: 'https://mirror.example/film.safetensors',
          mirror: 'Mirror',
          site: 'Civitai',
        },
        card: { name: 'Film', triggerWords: ['film'] },
      },
    ])
  })

  it('does not list a folder while its group is downloading, and lists it as one model with its card once done', async () => {
    const folder = join(dir, 'data/models/hub/pipe')
    await mkdir(join(folder, 'unet'), { recursive: true })
    await writeFile(join(folder, 'model_index.json'), JSON.stringify({ _class_name: 'StableDiffusionXLPipeline' }))
    const weights = await safetensors(join(folder, 'unet/diffusion_pytorch_model.safetensors'), ['input_blocks.0.weight'])
    const downloading = new Set([folder])
    const library = await open(undefined, (f) => downloading.has(f))
    expect(library.list()).toEqual([])
    downloading.delete(folder)
    await library.downloaded(weights, { url: 'https://hub.example/f/unet.safetensors', site: 'Hub', card: { name: 'Pipe' }, folder })
    await library.idle()
    expect(library.list()).toMatchObject([
      { path: folder, format: 'folder', architecture: 'sdxl', card: { name: 'Pipe' }, source: { site: 'Hub' } },
    ])
    expect(library.list()[0]?.source).not.toHaveProperty('url')
  })

  it('takes what a plugin says a file is over what it worked out, and keeps it across restarts', async () => {
    const file = await safetensors(join(dir, 'data/models/dit.safetensors'), ['blocks.0.attn.weight'])
    await (await open()).register({ path: file, kind: 'model', architecture: 'moss-image' })
    expect((await open()).list()).toMatchObject([{ path: file, kind: 'model', architecture: 'moss-image' }])
  })
})
