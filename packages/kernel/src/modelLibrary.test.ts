import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { API_VERSION, type Contributes, type Manifest } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { APP_MANIFEST } from './appManifest'
import { Contributions } from './contributions'
import { createKernel, type Kernel } from './kernel'
import { folderIdentity, ModelLibrary, type HeldModel } from './modelLibrary'
import { libraryModels } from './modelQuery'
import type * as Classify from './classify'
import { ROLES, type Principal } from './shared/auth'
import type { LibraryEntry, ModelState, ModelsPage } from './shared/models'
import { gguf } from './testing'

/** While set, a scan opening a file waits on it, which lets a test act while a scan is under way. */
const reading = vi.hoisted(() => ({ wait: undefined as ((path: string) => Promise<void>) | undefined }))
vi.mock('./classify', async (actual) => {
  const real = await actual<typeof Classify>()
  return {
    ...real,
    classifyFile: async (...args: Parameters<typeof real.classifyFile>) => (await reading.wait?.(args[0]), real.classifyFile(...args)),
  }
})

let dir: string
/** The libraries a test opened, which may still be hashing when it ends. */
let opened: ModelLibrary[] = []
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-library-'))
})
afterEach(async () => {
  reading.wait = undefined
  await Promise.all(opened.map((library) => library.close()))
  opened = []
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

/** The built-in plugin that names the common families, which the library knows nothing of without. */
const MODELS_BASIC = fileURLToPath(new URL('../../../plugins/models-basic', import.meta.url))

/** The index of the app's and the common families' declarations, as a kernel with its built-in plugins has it. */
function withBasic(): Contributions {
  const index = new Contributions(APP_MANIFEST, () => {})
  index.rebuild([
    { manifest: JSON.parse(readFileSync(join(MODELS_BASIC, 'manifest.json'), 'utf8')) as Manifest, builtIn: true, enabled: true },
  ])
  return index
}

async function open(index = withBasic(), pending?: (folder: string) => boolean): Promise<ModelLibrary> {
  const library = new ModelLibrary(
    join(dir, 'data/library.json'),
    join(dir, 'data/models'),
    () => {},
    () => {},
    index,
    pending,
  )
  opened.push(library)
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

  it('answers how many models an import brought in, none for a folder imported again', async () => {
    await safetensors(join(dir, 'mine/loras/film.safetensors'), LORA)
    await safetensors(join(dir, 'mine/loras/grain.safetensors'), LORA)
    await writeFile(join(dir, 'mine/notes.txt'), 'not a model')
    const library = await open()
    expect([await library.import([join(dir, 'mine')]), await library.import([join(dir, 'mine')])]).toEqual([2, 0])
  })

  it('lists a model file that is a link, as every file of the Hugging Face cache is, with the size it leads to', async () => {
    const blob = await safetensors(join(dir, 'hub/models--a--film/blobs/0f3a'), LORA)
    const link = join(dir, 'hub/models--a--film/snapshots/1/film.safetensors')
    await mkdir(join(link, '..'), { recursive: true })
    await symlink(blob, link)
    const library = await open()
    await library.import([join(dir, 'hub')])
    await library.idle()
    expect(library.list()).toMatchObject([{ path: link, kind: 'lora', size: (await stat(blob)).size }])
  })

  it.each<[string, (library: ModelLibrary, id: string) => Promise<void>]>([
    ['moving it, which would leave the relative link leading nowhere', (library, id) => library.move([id], join(dir, 'data/models'))],
    ['deleting its files, which would delete the link and keep the bytes', (library, id) => library.remove([id], true)],
  ])('refuses %s for a model that is a cache link, and leaves it listed', async (_, act) => {
    const repo = join(dir, 'hub/models--a--film')
    const blob = await safetensors(join(repo, 'blobs/0f3a'), LORA)
    await mkdir(join(repo, 'snapshots/1'), { recursive: true })
    await symlink('../../blobs/0f3a', join(repo, 'snapshots/1/film.safetensors'))
    await mkdir(join(dir, 'data/models'), { recursive: true })
    const library = await open()
    await library.import([join(dir, 'hub')])
    await library.idle()
    const [model] = library.list()
    await expect(act(library, model!.id)).rejects.toThrow('是指向别处文件的链接')
    await library.idle()
    expect(library.list().map((m) => m.path)).toEqual([join(repo, 'snapshots/1/film.safetensors')])
    expect((await stat(blob)).isFile()).toBe(true)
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
    await library.remove([id(own), id(theirs)])
    expect(library.list()).toEqual([])
    expect(library.state().folders.map((f) => f.path)).toEqual([join(dir, 'data/models')])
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
    await safetensors(join(folder, 'transformer/model.safetensors'), ['w'])
    const files = await Promise.all(['model_index.json', 'transformer/model.safetensors'].map((f) => stat(join(folder, f))))
    const size = files.reduce((sum, f) => sum + f.size, 0)
    const modified = Math.max(...files.map((f) => f.mtimeMs))
    const known = { [folder]: { size, modified, format: 'folder', kind: 'video', architecture: 'ltx' } }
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
        engines: { '@picreation/plugin-api': '^0.7.0' },
        contributes: mochi,
      } satisfies Manifest,
      builtIn: false,
      enabled,
    })

    it('uses the families of an enabled plugin and drops them when it is turned off', async () => {
      const folder = join(dir, 'data/models/mochi-1')
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'model_index.json'), JSON.stringify({ _class_name: 'MochiPipeline' }))
      await safetensors(join(folder, 'transformer/model.safetensors'), ['w'])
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

    it('names a file it does not open again once a plugin names the folder it is in', async () => {
      const file = join(dir, 'data/models/loras/style.ckpt')
      await mkdir(join(file, '..'), { recursive: true })
      await writeFile(file, 'not read')
      const index = new Contributions(APP_MANIFEST, () => {})
      const library = await open(index)
      expect(library.list()).toMatchObject([{ path: file, kind: 'other' }])
      const tool: Manifest = {
        ...plugin(true).manifest,
        contributes: { toolFolders: [{ id: 't', name: 'T', tool: 'T', folderKinds: { loras: 'lora' }, installs: { marks: ['t.py'] } }] },
      }
      index.rebuild([{ manifest: tool, builtIn: false, enabled: true }])
      library.declarationsChanged()
      await library.idle()
      expect(library.list()).toMatchObject([{ path: file, kind: 'lora' }])
    })

    it('opens again only the files of no family when the folders of a kind change', async () => {
      const sdxl = await safetensors(join(dir, 'data/models/styles/xl.safetensors'), ['input_blocks.0.weight', 'label_emb.0.weight'])
      const ckpt = join(dir, 'data/models/styles/style.ckpt')
      await writeFile(ckpt, 'not read')
      const index = withBasic()
      const library = await open(index)
      const read: string[] = []
      reading.wait = async (path) => void read.push(path)
      const tool: Manifest = {
        ...plugin(true).manifest,
        contributes: { toolFolders: [{ id: 't', name: 'T', tool: 'T', folderKinds: { styles: 'lora' }, installs: { marks: ['t.py'] } }] },
      }
      index.rebuild([
        { manifest: JSON.parse(readFileSync(join(MODELS_BASIC, 'manifest.json'), 'utf8')) as Manifest, builtIn: true, enabled: true },
        { manifest: tool, builtIn: false, enabled: true },
      ])
      library.declarationsChanged()
      await library.idle()
      expect({ read, kinds: library.list().map((e) => [e.path, e.kind]) }).toEqual({
        read: [ckpt],
        kinds: expect.arrayContaining([
          [sdxl, 'model'],
          [ckpt, 'lora'],
        ]) as unknown,
      })
    })
  })

  it.each<[string, (bundle: string) => Promise<string[]>, ModelState, (string | null)?]>([
    ['downloading while a part of it is still queued', async (bundle) => [join(bundle, 'tokenizer/tokenizer_config.json')], 'downloading'],
    ['incomplete with a part it downloaded gone', async (bundle) => (await rm(join(bundle, 'tokenizer/tokenizer.json')), []), 'incomplete'],
    ['incomplete with the index it downloaded gone', async (bundle) => (await rm(join(bundle, 'model_index.json')), []), 'incomplete'],
    [
      'incomplete, of no family, with the part its family is told by gone',
      async (bundle) => (await rm(join(bundle, 'tokenizer'), { recursive: true }), []),
      'incomplete',
      null,
    ],
    [
      'incomplete when its index names a component it has no config of',
      async (bundle) => {
        const index = JSON.parse(await readFile(join(bundle, 'model_index.json'), 'utf8')) as object
        await writeFile(join(bundle, 'model_index.json'), JSON.stringify({ ...index, unet: ['diffusers', 'UNet2DConditionModel'] }))
        return []
      },
      'incomplete',
    ],
    ['ready when whole', async () => [], 'ready'],
  ])('lists a downloaded bundle of configs as no model of its own, of its family, %s', async (_, act, state, family = 'moss-image') => {
    const bundle = join(dir, 'data/models/OpenMOSS-Team--MOSS-Image-SFT')
    // As MOSS-Image's: its scheduler and tokenizer keep no config.json.
    const index = {
      _class_name: 'MOSSImagePipeline',
      scheduler: ['pipeline_moss_image', 'MOSSImageScheduler'],
      text_encoder: ['transformers', 'Qwen3_5Model'],
      tokenizer: ['transformers', 'Qwen2Tokenizer'],
      transformer: ['pipeline_moss_image', 'MOSSImageTransformer'],
      vae: ['diffusers', 'AutoencoderKLFlux2'],
    }
    const files = ['transformer/config.json', 'text_encoder/config.json', 'vae/config.json', 'tokenizer/tokenizer.json']
    await mkdir(bundle, { recursive: true })
    await writeFile(join(bundle, 'model_index.json'), JSON.stringify(index))
    for (const file of files) {
      await mkdir(dirname(join(bundle, file)), { recursive: true })
      await writeFile(join(bundle, file), '{}')
    }
    const library = await open()
    library.classify({ kind: 'model', architecture: 'moss-image', folder: ['transformer', 'text_encoder', 'tokenizer', 'vae'] })
    for (const file of ['model_index.json', ...files]) await library.downloaded(join(bundle, file), { url: `https://hub.example/${file}` })
    const queued = await act(bundle)
    await library.rescan()
    const models = libraryModels({
      entries: library.list(),
      about: (id) => library.about(id),
      info: { models: [], runsOn: {}, backends: [] },
      libraries: [],
      incoming: queued.map((path) => ({ path, name: 'tokenizer_config.json', bytes: 0 })),
      updates: {},
    })
    expect(models.map(({ locations, kind, architecture, state }) => ({ locations, kind, architecture, state }))).toEqual([
      { locations: [bundle], kind: 'other', ...(family === null ? {} : { architecture: family }), state },
    ])
  })

  it('gives the hash it holds of a file only while the file is of the size and time of change it was hashed at', async () => {
    const file = await safetensors(join(dir, 'data/models/film.safetensors'), LORA)
    const library = await open()
    const { size, mtimeMs } = await stat(file)
    const sha256 = createHash('sha256')
      .update(await readFile(file))
      .digest('hex')
    expect([library.hashed(file, { size, modified: mtimeMs }), library.hashed(file, { size, modified: mtimeMs + 1 })]).toEqual([
      sha256,
      undefined,
    ])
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

  it('sends new downloads to the folder moved to, and keeps listing what was downloaded before, as it was, across restarts', async () => {
    const library = await open()
    const before = await safetensors(join(dir, 'data/models/film.safetensors'), LORA)
    await library.downloaded(before, { url: 'https://example.com/film.safetensors', card: { name: 'Film' } })
    const moved = join(dir, 'disk/models')
    await library.downloadInto(moved, () => false)
    const after = await safetensors(join(moved, 'grain.safetensors'), LORA, 'grain')
    await library.rescan()
    await library.close()
    const again = await open()
    expect(again.dir).toBe(moved)
    expect(again.state().folders).toMatchObject([
      { path: moved, own: true },
      { path: join(dir, 'data/models'), former: true },
    ])
    expect(again.list()).toMatchObject([
      { path: before, source: { url: 'https://example.com/film.safetensors' }, card: { name: 'Film' } },
      { path: after, downloaded: true },
    ])
  })

  it('makes a folder downloads went to before the app’s own again when it is chosen again', async () => {
    const library = await open()
    await safetensors(join(dir, 'data/models/film.safetensors'), LORA)
    const moved = join(dir, 'disk/models')
    await library.downloadInto(moved, () => false)
    await safetensors(join(moved, 'grain.safetensors'), LORA, 'grain')
    await library.downloadInto(join(dir, 'data/models'), () => false)
    await library.idle()
    expect(library.state().folders).toMatchObject([
      { path: join(dir, 'data/models'), own: true },
      { path: moved, former: true },
    ])
    expect(library.list().map((m) => m.downloaded)).toEqual([true, false])
  })

  it('keeps taking downloads into the folder left, though it held nothing, while one may still land there', async () => {
    const library = await open()
    const left = join(dir, 'data/models')
    await library.downloadInto(join(dir, 'disk/models'), (folder) => folder === left)
    expect(library.state().folders[1]).toMatchObject({ path: left, former: true })
    expect(library.takesDownload(join(left, 'film.safetensors'))).toBe(true)
  })

  it('tells that a folder downloads were moved to is gone, and refuses downloads into it rather than making it again', async () => {
    const library = await open()
    const moved = join(dir, 'disk/models')
    await library.downloadInto(moved, () => false)
    await rm(moved, { recursive: true })
    await library.rescan()
    expect(library.state().folders[0]).toMatchObject({ path: moved, own: true, problem: expect.stringContaining('路径不存在') })
    expect(await library.unreachable(join(moved, 'film.safetensors'))).toContain('接上磁盘后重试')
    expect(await library.unreachable(join(dir, 'data/models/film.safetensors'))).toBeUndefined()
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

  /** A diffusers folder at `folder`, its UNet's weights set apart by `extra`. */
  async function pipeline(folder: string, extra = ''): Promise<string> {
    await mkdir(join(folder, 'unet'), { recursive: true })
    await writeFile(join(folder, 'model_index.json'), JSON.stringify({ _class_name: 'StableDiffusionXLPipeline' }))
    await writeFile(join(folder, 'unet/config.json'), '{}')
    return safetensors(join(folder, 'unet/diffusion_pytorch_model.safetensors'), ['input_blocks.0.weight'], extra)
  }

  it('knows a folder by the same identity at two places, and by another once a weight file in one changes', async () => {
    const mine = join(dir, 'mine/pipe')
    const theirs = join(dir, 'theirs/pipe')
    await pipeline(mine)
    const weights = await pipeline(theirs)
    const library = await open()
    await library.import([join(dir, 'mine'), join(dir, 'theirs')])
    await library.idle()
    const [entry] = library.list()
    expect(library.list()).toMatchObject([{ id: expect.stringMatching(/^sha256:/), path: mine, copies: [theirs], format: 'folder' }])
    await safetensors(weights, ['input_blocks.0.weight'], 'retrained')
    await library.rescan()
    await library.idle()
    expect(library.list().map((e) => e.path)).toEqual([mine, theirs])
    expect(library.list().find((e) => e.path === mine)?.id).toBe(entry?.id)
    expect(library.list().find((e) => e.path === theirs)?.id).toMatch(/^sha256:/)
    expect(library.list().find((e) => e.path === theirs)?.id).not.toBe(entry?.id)
  })

  it('knows a downloaded folder by the hashes its site gave for its weights, without reading them', async () => {
    const folder = join(dir, 'data/models/hub/pipe')
    const weights = await pipeline(folder)
    const downloading = new Set([folder])
    const library = await open(undefined, (f) => downloading.has(f))
    downloading.delete(folder)
    // Not the file's own hash, so a folder known by it was not read.
    const told = 'e'.repeat(64)
    // Known as soon as the scan after the download lists it, before any file is hashed.
    await library.downloaded(weights, { sha256: told, site: 'Hub', folder })
    const identity = folderIdentity([{ path: 'unet/diffusion_pytorch_model.safetensors', sha256: told }])
    expect(library.list()).toMatchObject([{ id: `sha256:${identity}`, path: folder }])
  })

  it('knows a folder with a single checkpoint beside its components by the identity of its site group', async () => {
    const folder = join(dir, 'mine/pipe')
    const weights = await pipeline(folder)
    await safetensors(join(folder, 'sd_xl_base_1.0.safetensors'), ['conditioner.embedders.0.weight'])
    const library = await open()
    await library.import([join(dir, 'mine')])
    await library.idle()
    // The site's group lists only the index and the component folders' files.
    const sha256 = createHash('sha256')
      .update(await readFile(weights))
      .digest('hex')
    const group = folderIdentity([
      { path: 'model_index.json' },
      { path: 'unet/config.json' },
      { path: 'unet/diffusion_pytorch_model.safetensors', sha256 },
    ])
    expect(library.list()).toMatchObject([{ id: `sha256:${group}`, path: folder }])
  })

  describe('a model in ONNX, a folder of its graph and weights', () => {
    const RULE = { kind: 'other', architecture: 'sam-onnx', folder: ['sam.onnx', 'encoder.onnx_data'] } as const
    /** The model's files in the folder `sam` of `into`. */
    async function onnx(into: string): Promise<string[]> {
      const folder = join(dir, into, 'sam')
      await mkdir(folder, { recursive: true })
      return Promise.all(RULE.folder.map(async (name) => (await writeFile(join(folder, name), name), join(folder, name))))
    }

    it('is known by the bytes of both, wherever it is, and a graph on its own is not listed', async () => {
      await onnx('mine')
      await onnx('theirs')
      await writeFile(join(dir, 'mine/loose.onnx'), 'graph')
      const library = await open()
      library.classify({ ...RULE, folder: [...RULE.folder] })
      await library.import([join(dir, 'mine'), join(dir, 'theirs')])
      await library.idle()
      expect(library.list()).toMatchObject([
        { id: expect.stringMatching(/^sha256:/), path: join(dir, 'mine/sam'), copies: [join(dir, 'theirs/sam')], architecture: 'sam-onnx' },
      ])
    })

    it('is whole once the app has downloaded it, not a pipeline without its weights', async () => {
      const library = await open()
      library.classify({ ...RULE, folder: [...RULE.folder] })
      for (const file of await onnx('data/models')) await library.downloaded(file, { site: 'Hub' })
      await library.idle()
      expect(library.about(library.list()[0]!.id).incomplete).toBeUndefined()
    })

    it('is not what a pipeline with a component in ONNX and no weights is', () => {
      expect(folderIdentity([{ path: 'model_index.json' }, { path: 'unet/model.onnx', sha256: 'a'.repeat(64) }])).toBeUndefined()
    })
  })

  it('says an imported folder is being identified until its weights are hashed', async () => {
    await pipeline(join(dir, 'mine/pipe'))
    const library = await open()
    await library.import([join(dir, 'mine')])
    // The hashing starts after the scan and reads the weights, which has not happened yet.
    expect(library.about(library.list()[0]!.id).identifying).toBe(true)
    await library.idle()
    const [entry] = library.list()
    expect([entry?.id, library.about(entry!.id).identifying]).toEqual([expect.stringMatching(/^sha256:/), undefined])
  })

  it('keeps when a run last used a model, whichever of its copies the run named, across restarts', async () => {
    await safetensors(join(dir, 'data/models/film.safetensors'), LORA)
    const copy = await safetensors(join(dir, 'mine/film-copy.safetensors'), LORA)
    const library = await open()
    await library.import([join(dir, 'mine')])
    await library.idle()
    await library.used({ files: [copy], ids: ['cloud:seedream:v4'] }, 1234)
    await library.close()
    const again = await open()
    expect(again.about(again.list()[0]!.id)).toMatchObject({ used: 1234 })
    expect(again.about('cloud:seedream:v4')).toMatchObject({ used: 1234 })
  })

  it('reads a file again when asked to while a scan that already passed it is under way', async () => {
    const file = await safetensors(join(dir, 'data/models/film.safetensors'), LORA)
    await utimes(file, 1000, 1000)
    const library = await open()
    const id = library.list()[0]!.id
    // The same size and time of change, so only reading it again tells it is no longer a LoRA.
    await safetensors(file, ['aaaa_unet_input_blocks_1.aaaa_down.weight'])
    await utimes(file, 1000, 1000)
    await safetensors(join(dir, 'mine/grain.safetensors'), LORA, 'grain')
    const passed = Promise.withResolvers<void>()
    const go = Promise.withResolvers<void>()
    reading.wait = async (path) => {
      if (!path.endsWith('grain.safetensors')) return
      passed.resolve()
      await go.promise
    }
    const importing = library.import([join(dir, 'mine')])
    await passed.promise
    const refreshing = library.refresh([id])
    go.resolve()
    await Promise.all([importing, refreshing])
    expect(library.list().find((e) => e.path === file)).toMatchObject({ kind: 'model', architecture: 'sd1' })
  })

  it('moves models with their cards and marks, refusing two of one name or a name the folder has', async () => {
    const first = await safetensors(join(dir, 'data/models/a/model.safetensors'), LORA, 'a')
    const second = await safetensors(join(dir, 'data/models/b/model.safetensors'), LORA, 'b')
    await mkdir(join(dir, 'mine'))
    const library = await open()
    await library.import([join(dir, 'mine')])
    await library.idle()
    const id = (path: string) => library.list().find((e) => e.path === path)!.id
    await library.register({ path: first, architecture: 'flux' })
    await library.setCard(id(first), { name: 'Film' })
    await library.favourite([id(first)], true)
    await expect(library.move([id(first), id(second)], join(dir, 'mine'))).rejects.toMatchObject({ code: 'conflict' })
    expect([await readFile(first, 'latin1'), await readFile(second, 'latin1')].map((b) => b.slice(-1))).toEqual(['a', 'b'])
    await library.move([id(first), id(first)], join(dir, 'mine'))
    await library.idle()
    const moved = join(dir, 'mine/model.safetensors')
    const entry = library.list().find((e) => e.path === moved)!
    expect(entry).toMatchObject({ architecture: 'flux', card: { name: 'Film' } })
    expect(library.about(entry.id)).toMatchObject({ favourite: true })
    await expect(library.move([id(second)], join(dir, 'mine'))).rejects.toMatchObject({ code: 'conflict' })
    expect((await readFile(moved, 'latin1')).slice(-1)).toBe('a')
  })

  describe('with a file that is not whole', () => {
    const film = () => join(dir, 'data/models/film.safetensors')
    const cut = async () => (await safetensors(film(), LORA), await truncate(film(), (await stat(film())).size - 1))
    const quantised = async (bytes: Buffer) => (
      await mkdir(join(dir, 'data/models'), { recursive: true }),
      await writeFile(join(dir, 'data/models/film.gguf'), bytes)
    )

    it.each([
      ['a safetensors file cut short', cut],
      ['a GGUF file cut short', () => quantised(gguf({}, { 'img_in.weight': [4, 64] }, true).subarray(0, -1))],
      ['a web page saved under a model’s name', () => quantised(Buffer.from('<!doctype html><title>Sign in</title>'))],
    ])('shows %s as incomplete, and gives no plugin it', async (_, write) => {
      await write()
      const library = await open()
      expect(library.state().models.map((m) => library.about(m.id).incomplete)).toEqual([true])
      expect(library.list()).toEqual([])
    })

    it('gives plugins the file once all of it is there', async () => {
      await cut()
      const library = await open()
      await safetensors(film(), LORA)
      await library.rescan()
      expect(library.list()).toMatchObject([{ path: film(), kind: 'lora' }])
      expect(library.about(library.list()[0]!.id)).not.toHaveProperty('incomplete')
    })

    it('asks whether a file is whole that an earlier version of the app kept without asking', async () => {
      await cut()
      const { size, mtimeMs: modified } = await stat(film())
      const known = { [film()]: { size, modified, kind: 'lora', format: 'safetensors', sha256: 'a'.repeat(64) } }
      await writeFile(join(dir, 'data/library.json'), JSON.stringify({ known }))
      expect((await open()).list()).toEqual([])
    })

    // Only another user than root is kept from reading a file by its mode, and only elsewhere than on Windows.
    describe.skipIf(!process.getuid?.())('or that cannot be read', () => {
      it('lists the file and the others all the same, and says what it is once the app is opened again', async () => {
        const grain = await safetensors(join(dir, 'data/models/grain.safetensors'), LORA)
        await safetensors(film(), LORA, 'locked')
        await chmod(film(), 0)
        const library = await open()
        expect(library.list().map((m) => [m.path, m.kind])).toEqual([
          [film(), 'other'],
          [grain, 'lora'],
        ])
        expect(library.state().models.filter((m) => library.about(m.id).incomplete)).toEqual([])
        await library.close()
        await chmod(film(), 0o644)
        expect((await open()).list().map((m) => m.kind)).toEqual(['lora', 'lora'])
      })

      it('keeps what it knew of the file', async () => {
        await safetensors(film(), LORA)
        const library = await open()
        await chmod(film(), 0)
        await library.refresh([library.list()[0]!.id])
        expect(library.list()).toMatchObject([{ path: film(), kind: 'lora' }])
      })
    })
  })

  it('takes what a plugin says a file is over what it worked out, and keeps it across restarts', async () => {
    const file = await safetensors(join(dir, 'data/models/dit.safetensors'), ['blocks.0.attn.weight'])
    await (await open()).register({ path: file, kind: 'model', architecture: 'moss-image' })
    expect((await open()).list()).toMatchObject([{ path: file, kind: 'model', architecture: 'moss-image' }])
  })
})

describe('models held on remote machines', () => {
  /** A model of the worker of machine `m-a`, as its library lists it. */
  const held = (sha256: string, architecture = 'sdxl'): HeldModel => ({
    sha256,
    kind: 'lora',
    architecture,
    format: 'safetensors',
    size: 9,
    modified: 1,
    source: {},
    card: { name: 'remote film' },
    present: true,
    checkedAt: 5,
  })
  const REMOTE = 'a'.repeat(64)

  it('lists a model only a remote machine holds as one entry with that machine, and none of its plugins sees it', async () => {
    const library = await open()
    library.held('m-a', [held(REMOTE)])
    expect(library.state().models).toEqual([
      expect.objectContaining({
        id: `sha256:${REMOTE}`,
        kind: 'lora',
        architecture: 'sdxl',
        format: 'safetensors',
        size: 9,
        machines: { 'm-a': { present: true, checkedAt: 5 } },
      }),
    ])
    expect(library.state().models[0]).not.toHaveProperty('path')
    expect(library.list()).toEqual([])
  })

  it('takes a remote machine’s model of a file’s hash here to be that file’s entry, keeping what the library made of it', async () => {
    const lora = await safetensors(join(dir, 'mine/film.safetensors'), LORA)
    const library = await open()
    await library.import([lora])
    await library.idle()
    const [here] = library.list()
    library.held('m-a', [held(here!.sha256!, 'flux')])
    expect(library.state().models).toEqual([{ ...here, machines: { 'm-a': { present: true, checkedAt: 5 } } }])
  })

  it('retains remote file settings separately without overwriting or persisting them in the local card', async () => {
    const path = await safetensors(join(dir, 'mine/film.safetensors'), LORA)
    const library = await open()
    await library.import([path])
    await library.idle()
    const [local] = library.list()
    await library.setCard(local!.id, { settings: { cfg: 0 } })
    const copy = { ...held(local!.sha256!), card: { name: 'Remote', settings: { cfg: 5, steps: 8 } } }
    library.held('remote', [copy])
    expect(library.state().models[0]).toMatchObject({
      card: { settings: { cfg: 0 } },
      machines: { remote: { settings: { cfg: 5, steps: 8 } } },
    })
    library.held('remote', null)
    expect(library.list()[0]?.card.settings).toEqual({ cfg: 0 })
  })

  it('forgets what a machine held once it is not offered: its key goes from every entry, and an entry only it held goes', async () => {
    const lora = await safetensors(join(dir, 'mine/film.safetensors'), LORA)
    const library = await open()
    await library.import([lora])
    await library.idle()
    const [here] = library.list()
    library.held('m-a', [held(here!.sha256!), held(REMOTE)])
    library.held('m-a', null)
    expect(library.state().models).toEqual([here])
  })
})

describe('the 模型库 query', () => {
  let kernel: Kernel | undefined
  afterEach(async () => {
    await kernel?.close()
    kernel = undefined
  })

  /**
   * A kernel on the test's data folder, using `imported` in place, once it has looked through every folder and hashed
   * every file, which gives a file its lasting id and lists its copies with it.
   */
  async function start(imported: string[] = []): Promise<Kernel> {
    await mkdir(join(dir, 'built-in'))
    await symlink(MODELS_BASIC, join(dir, 'built-in', 'models-basic'))
    const k = await createKernel({
      dataDir: join(dir, 'data'),
      projectsDir: join(dir, 'projects'),
      pluginDirs: [join(dir, 'built-in')],
      version: '1.2.3',
    })
    kernel = k
    if (imported.length) await k.importModels(imported)
    await k.rescanModels()
    await identified(k)
    return k
  }

  /**
   * Resolves once every file has its hash and no folder is still being identified, which the library tells on `models`
   * with each change: a folder is listed before its hash is known, and reads as `identifying` until it is.
   */
  async function identified(k: Kernel): Promise<void> {
    const settled = async () =>
      (await k.queryModels({})).models.every((m) => m.state !== 'identifying' && (m.entry?.format === 'folder' || m.entry?.sha256))
    await new Promise<void>((resolve, reject) => {
      const check = () =>
        settled().then((yes) => {
          if (!yes) return
          off()
          resolve()
        }, reject)
      const off = k.on('models', () => void check())
      void check()
    })
  }

  it('lists the same bytes in two folders as one model, in both places, and counts the disk each copy takes', async () => {
    const own = await safetensors(join(dir, 'data/models/film.safetensors'), LORA)
    const theirs = await safetensors(join(dir, 'shared/loras/film-copy.safetensors'), LORA)
    const k = await start([join(dir, 'shared')])
    const { models, disk } = await k.queryModels({})
    expect(models).toMatchObject([{ locations: [own, theirs], source: 'downloaded', kind: 'lora', architecture: 'sd1' }])
    const size = models[0]!.size
    expect(disk).toEqual({ kinds: { lora: 2 * size }, folders: { [join(dir, 'data/models')]: size, [join(dir, 'shared')]: size } })
  })

  const SD1 = ['model.diffusion_model.input_blocks.0.0.weight']
  const SDXL = ['model.diffusion_model.input_blocks.0.0.weight', 'model.diffusion_model.label_emb.0.0.weight']
  const FLUX = ['double_blocks.0.img_attn.qkv.weight']
  const VAE = ['decoder.conv_in.weight']
  const T5 = ['encoder.block.0.layer.0.SelfAttention.q.weight']
  const FULL = [...SD1, 'first_stage_model.decoder.conv_in.weight', 'cond_stage_model.transformer.text_model.x']
  it.each([
    ['an SD1.5 checkpoint with its VAE and text encoder', { 'sd.safetensors': FULL }, []],
    ['a Flux diffusion model alone', { 'flux.safetensors': FLUX }, ['vae', 'text-encoder']],
    [
      'a Flux diffusion model beside a VAE and a text encoder',
      { 'flux.safetensors': FLUX, 'ae.safetensors': VAE, 't5.safetensors': T5 },
      [],
    ],
    ['an SDXL UNet beside a text encoder only', { 'unet.safetensors': SDXL, 't5.safetensors': T5 }, ['vae']],
    ['a diffusers folder without its vae folder', { 'pipe/text_encoder/model.safetensors': T5 }, ['vae']],
  ])('names what %s lacks', async (_, files: Record<string, string[]>, lacks) => {
    for (const [name, names] of Object.entries(files)) await safetensors(join(dir, 'data/models', name), names, name)
    if (files['pipe/text_encoder/model.safetensors'])
      await writeFile(join(dir, 'data/models/pipe/model_index.json'), JSON.stringify({ _class_name: 'StableDiffusionXLPipeline' }))
    const k = await start()
    const { models } = await k.queryModels({ facets: { kind: ['model'] } })
    expect(models).toHaveLength(1)
    expect(models[0]!.state).toBe(lacks.length ? 'partial' : 'ready')
    expect(models[0]!.missing?.map((m) => m.kind) ?? []).toEqual(lacks)
  })

  it('counts no file cut short as a part a model lacks', async () => {
    await safetensors(join(dir, 'data/models/flux.safetensors'), FLUX)
    await safetensors(join(dir, 'data/models/t5.safetensors'), T5)
    const vae = await safetensors(join(dir, 'data/models/ae.safetensors'), VAE)
    await truncate(vae, (await stat(vae)).size - 1)
    const { models } = await (await start()).queryModels({})
    expect(Object.fromEntries(models.map((m) => [m.name, m.state]))).toEqual({ ae: 'incomplete', flux: 'partial', t5: 'ready' })
  })

  it.each([
    [
      'only configs, which make it no model of its own but a bundle of configs',
      ['transformer/config.json', 'vae/config.json'],
      'unrecognised',
    ],
    [
      'a component’s config without its weights',
      ['transformer/config.json', 'transformer/model.safetensors', 'vae/config.json'],
      'incomplete',
    ],
    [
      'every component’s weights, and a tokenizer and scheduler that have none',
      ['transformer/config.json', 'transformer/model.safetensors', 'tokenizer/tokenizer_config.json', 'scheduler/scheduler_config.json'],
      'ready',
    ],
  ])('tells whether a diffusers folder holding %s has the weights it needs', async (_, files, state) => {
    const pipe = join(dir, 'data/models/pipe')
    for (const file of files) {
      await mkdir(dirname(join(pipe, file)), { recursive: true })
      await writeFile(join(pipe, file), file)
    }
    await writeFile(join(pipe, 'model_index.json'), JSON.stringify({ _class_name: 'SomePipeline' }))
    const k = await start()
    expect((await k.queryModels({})).models).toMatchObject([{ locations: [pipe], state }])
  })

  it('counts each facet’s values as if that facet asked for nothing, and every other facet as asked', async () => {
    const file = (name: string, names: string[]) => safetensors(join(dir, `data/models/${name}.safetensors`), names, name)
    await file('film', LORA)
    await file('grain', LORA)
    await file('ink', ['lora_te2_text_model_encoder_layers_0_mlp_fc1.lora_down.weight'])
    await file('ae', VAE)
    const k = await start()
    const loras = await k.queryModels({ facets: { kind: ['lora'] } })
    expect(loras.total).toBe(3)
    expect(loras.facets.kind).toEqual({ lora: 3, vae: 1 })
    expect(loras.facets.base).toEqual({ sd1: 2, sdxl: 1 })
    const sdxl = await k.queryModels({ facets: { kind: ['lora'], base: ['sdxl'] } })
    expect(sdxl.models.map((m) => m.name)).toEqual(['ink'])
    expect(sdxl.facets.base).toEqual({ sd1: 2, sdxl: 1 })
    expect(sdxl.facets.kind).toEqual({ lora: 1 })
  })

  it('takes the type the person set over what the file was worked out to be', async () => {
    await mkdir(join(dir, 'data/models'), { recursive: true })
    await writeFile(join(dir, 'data/models/mystery.gguf'), gguf({}))
    const k = await start()
    const [found] = (await k.queryModels({})).models
    expect(found).toMatchObject({ kind: 'other', state: 'unrecognised' })
    await k.setModelType(found!.id, { kind: 'lora', architecture: 'flux' })
    expect((await k.queryModels({})).models).toMatchObject([
      { kind: 'lora', architecture: 'flux', state: 'ready', type: { kind: 'lora', architecture: 'flux' } },
    ])
  })

  it.each([
    ['a name', 'grain', ['grain']],
    ['a trigger word', 'analog', ['film']],
    ['a note', 'portraits', ['film']],
    ['every one of several words', 'film warm', ['film']],
    ['no model for a word none has', 'film cold', []],
  ])('finds by %s', async (_, text, names) => {
    await safetensors(join(dir, 'data/models/film.safetensors'), LORA, 'film')
    await safetensors(join(dir, 'data/models/grain.safetensors'), LORA, 'grain')
    const k = await start()
    const film = (await k.queryModels({ text: 'film' })).models[0]!
    await k.setModelCard(film.id, { triggerWords: ['analog'], notes: 'Warm tones for portraits' })
    expect((await k.queryModels({ text })).models.map((m) => m.name)).toEqual(names)
  })

  it('sorts by size, largest first, and pages what matches, counting all of it', async () => {
    for (const [name, extra] of [
      ['small', ''],
      ['large', 'x'.repeat(200)],
      ['medium', 'x'.repeat(100)],
    ])
      await safetensors(join(dir, `data/models/${name}.safetensors`), LORA, extra)
    const k = await start()
    const page = await k.queryModels({ sort: 'size', offset: 1, limit: 1 })
    expect([page.models.map((m) => m.name), page.total]).toEqual([['medium'], 3])
  })

  it('marks models as favourites and takes the mark off again, refusing an id it does not list', async () => {
    await safetensors(join(dir, 'data/models/film.safetensors'), LORA)
    const k = await start()
    const [film] = (await k.queryModels({})).models
    const favourites = async () => (await k.queryModels({ facets: { favourite: ['yes'] } })).total
    await k.favouriteModels([film!.id], true)
    expect(await favourites()).toBe(1)
    await k.favouriteModels([film!.id], false)
    expect(await favourites()).toBe(0)
    await expect(k.favouriteModels(['sha256:none'], true)).rejects.toMatchObject({ code: 'not-found' })
  })

  it('keeps the stars of each person a gateway names to themselves, apart from the library’s', async () => {
    await safetensors(join(dir, 'data/models/film.safetensors'), LORA)
    const k = await start()
    const [film] = (await k.queryModels({})).models
    const member = (account: string): { principal: Principal } => ({
      principal: { id: account, name: account, kind: 'person', scopes: [...ROLES.member], account, createdAt: 0, expiresAt: null },
    })
    const starred = async (ctx: object) =>
      ((await k.dispatch('queryModels', [{ facets: { favourite: ['yes'] } }], ctx)) as ModelsPage).models.map((m) => m.id)
    await k.dispatch('favouriteModels', [[film!.id], true], member('小明'))
    expect([await starred(member('小明')), await starred(member('小红')), await starred({})]).toEqual([[film!.id], [], []])
  })

  it('lists a removed model of a shared folder again once the person imports it', async () => {
    const theirs = await safetensors(join(dir, 'ComfyUI/models/loras/film.safetensors'), LORA)
    const k = await start([join(dir, 'ComfyUI/models')])
    await k.removeModels([(await k.queryModels({})).models[0]!.id])
    expect((await k.queryModels({})).total).toBe(0)
    await k.importModels([theirs])
    expect((await k.queryModels({})).models.map((m) => m.locations)).toEqual([[theirs]])
  })

  it('removes a model of a shared folder from the list without deleting its file, unless asked to', async () => {
    const theirs = await safetensors(join(dir, 'ComfyUI/models/loras/film.safetensors'), LORA, 'theirs')
    const other = await safetensors(join(dir, 'ComfyUI/models/loras/grain.safetensors'), LORA, 'other')
    const k = await start([join(dir, 'ComfyUI/models')])
    const id = async (path: string) => (await k.queryModels({})).models.find((m) => m.locations.includes(path))!.id
    await k.removeModels([await id(theirs)])
    expect((await k.queryModels({})).models.map((m) => m.locations)).toEqual([[other]])
    expect(await readFile(theirs)).toBeTruthy()
    await k.removeModels([await id(other)], { files: true })
    await expect(stat(other)).rejects.toThrow()
  })
})

describe('the download folder', () => {
  let kernel: Kernel | undefined
  beforeEach(async () => {
    // Home folders of the test's own, so a refusal that fails makes nothing in the real one.
    await mkdir(join(dir, 'home'))
    vi.stubEnv('HOME', join(dir, 'home'))
    vi.stubEnv('APPDATA', join(dir, 'home/AppData/Roaming'))
  })
  afterEach(async () => {
    await kernel?.close()
    kernel = undefined
    vi.unstubAllEnvs()
  })

  const start = async (downloads: object[] = []) => {
    await mkdir(join(dir, 'data'), { recursive: true })
    await writeFile(join(dir, 'data/downloads.json'), JSON.stringify(downloads))
    kernel = await createKernel({
      dataDir: join(dir, 'data'),
      projectsDir: join(dir, 'projects'),
      pluginDirs: [join(dir, 'plugins')],
      version: '1.2.3',
    })
    return kernel
  }

  it.each([
    ['the root', () => '/', '它是根目录'],
    ['a system folder', () => '/usr/share/models', '系统文件夹'],
    ['the data folder', () => join(dir, 'data'), '应用的数据文件夹'],
    ['a folder in the data folder other than the default', () => join(dir, 'data/plugins'), '应用的数据文件夹'],
    ['a plugin’s folder', () => join(dir, 'plugins/notes/models'), '插件「笔记」的文件夹'],
    ['a folder inside one imported in place', () => join(dir, 'shared/loras'), '导入的文件夹'],
    ['a link to one imported in place', () => join(dir, 'linked/loras'), '导入的文件夹'],
    ['a folder of programs’ settings in the home folder', () => join(homedir(), '.config/autostart'), '隐藏文件夹'],
    ['a folder of desktop entries', () => join(homedir(), '.local/share/applications'), '隐藏文件夹'],
    ['a folder of keys', () => join(homedir(), '.ssh'), '隐藏文件夹'],
    ['the startup folder', () => join(dir, 'home/AppData/Roaming/Microsoft/Windows/Start Menu/Programs/Startup'), '启动项'],
    ['a folder that holds files', () => join(dir, 'documents'), '不是空文件夹'],
    ['a file', () => join(dir, 'notes.txt'), '它不是文件夹'],
  ])('refuses %s, saying why, and downloads go where they went', async (_, path, why) => {
    await mkdir(join(dir, 'shared'))
    await symlink(join(dir, 'shared'), join(dir, 'linked'), 'junction')
    await mkdir(join(dir, 'documents'))
    await writeFile(join(dir, 'documents/letter.txt'), '')
    await writeFile(join(dir, 'notes.txt'), '')
    await mkdir(join(dir, 'plugins/notes'), { recursive: true })
    const manifest = {
      schemaVersion: 2,
      id: 'test.notes',
      version: '1.0.0',
      name: '笔记',
      engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    }
    await writeFile(join(dir, 'plugins/notes/manifest.json'), JSON.stringify(manifest))
    const k = await start()
    await k.importModels([join(dir, 'shared')])
    await expect(k.setDownloadFolder(path())).rejects.toThrow(why)
    expect((await k.firstRun()).disk.path).toBe(join(dir, 'data/models'))
  })

  it('lets downloads go back to the data folder’s own, though the data folder is among programs’ settings', async () => {
    const data = join(homedir(), '.config/PiCreation')
    kernel = await createKernel({ dataDir: data, projectsDir: join(dir, 'projects'), version: '1.2.3' })
    await kernel.setDownloadFolder(join(dir, 'disk/models'))
    await kernel.setDownloadFolder(join(data, 'models'))
    expect((await kernel.firstRun()).disk.path).toBe(join(data, 'models'))
  })

  it('refuses while a model is still downloading into the folder, and downloads go where they went', async () => {
    const file = join(dir, 'data/models/film.safetensors')
    const paused = {
      id: 'd',
      owner: 'test',
      name: 'film',
      urls: ['https://example.com/film'],
      file,
      state: 'paused',
      priority: 0,
      bytes: 0,
      order: 1,
    }
    const k = await start([paused])
    await expect(k.setDownloadFolder(join(dir, 'disk/models'))).rejects.toThrow('还有模型正在下载')
    expect((await k.firstRun()).disk.path).toBe(join(dir, 'data/models'))
  })

  it('lists a download that finishes, after the move, in the folder it was queued for, with where it came from', async () => {
    const file = await safetensors(join(dir, 'data/models/film.safetensors'), LORA)
    const bytes = await readFile(file)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const url = 'https://example.com/film.safetensors'
    const failed = {
      id: 'd',
      owner: 'test',
      name: 'film',
      urls: [url],
      file,
      size: bytes.length,
      sha256,
      state: 'failed',
      priority: 0,
      bytes: 0,
      order: 1,
    }
    const k = await start([failed])
    await k.setDownloadFolder(join(dir, 'disk/models'))
    const listed = new Promise<LibraryEntry>((resolve) =>
      k.on('models', ({ models }) => {
        const entry = models.find((m) => m.path === file && m.source.url)
        if (entry) resolve(entry)
      }),
    )
    await k.resumeDownload('d')
    expect(await listed).toMatchObject({ path: file, source: { url } })
  })
})
