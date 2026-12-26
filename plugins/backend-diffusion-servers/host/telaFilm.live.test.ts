import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { localProcesses } from '@picreation/kernel/testing'
import type { JobContext, ModelEntry, PluginContext } from '@picreation/plugin-api'
import { requestFor } from '@picreation/provider-kit/testing'
import { expect, it, onTestFinished } from 'vitest'
import { filmBundles, type FilmSpec } from './filmModels.ts'
import { TELA_VERSION } from './release.ts'
import { TelaFilm } from './telaFilm.ts'

// This opt-in runs the real CUDA binary from the managed install and reads only explicitly provided local weights.
// Both models: https://huggingface.co/Viggle/Viggle-Remake/blob/main/LICENSE (EU, UK, South Korea and USA excluded).
const install = process.env.PICREATION_TELA_DIR
const root = process.env.PICREATION_TELA_MODELS
const ffmpeg = process.env.PICREATION_FFMPEG
const authorized = process.env.PICREATION_TELA_H3_CONSENT === 'authorized-territory-and-terms'

it.skipIf(!install || !root || !ffmpeg || !authorized)(
  'renders a masked repair, a locked dub and a two-pin edit with the licensed local Tela installation',
  async ({ signal }) => {
    const process = localProcesses(() => {})
    const base = await requestFor({ model: 'tela', kind: 'video', width: 320, height: 192, duration: 5 / 24, fps: 24 })
    onTestFinished(async () => {
      await process.close()
      await rm(base.dir, { recursive: true, force: true })
    })
    const imports: ModelEntry[] = []
    const library = { dir: join(base.dir, 'downloads'), list: () => imports }
    const needed = new Set(filmBundles(library).flatMap((b) => b.model.lacking!))
    for (const folder of ['diffusion_models', 'text_encoders', 'vae', 'loras']) {
      for (const name of await readdir(join(root!, folder))) {
        if (!needed.has(name)) continue
        const path = join(root!, folder, name)
        const hash = createHash('sha256')
        for await (const bytes of createReadStream(path, { signal })) hash.update(bytes)
        const sha256 = hash.digest('hex')
        const info = await stat(path)
        imports.push({
          id: `sha256:${sha256}`,
          sha256,
          path,
          copies: [],
          size: info.size,
          modified: info.mtimeMs,
          kind: 'model',
          format: 'safetensors',
          card: { name },
          downloaded: false,
          source: {},
        })
      }
    }
    const host = {
      process,
      dataDir: base.dir,
      components: { need: async () => ffmpeg },
      models: library,
      ask: async () => authorized,
    } as unknown as PluginContext
    const runner = new TelaFilm(
      host,
      {
        dir: install!,
        version: TELA_VERSION,
        build: { variant: 'cu128', device: 'cuda:0', files: [], recommended: true, note: '', tip: '' },
      },
      4096,
    )
    const video = join(base.dir, 'source.mp4'),
      matte = join(base.dir, 'mask.png'),
      frame = join(base.dir, 'pin.png')
    const make = async (args: string[]) => {
      const result = await process.run({
        command: ffmpeg!,
        name: 'FFmpeg',
        args: ['-v', 'error', '-nostdin', ...args],
        signal,
        log: { skip: true },
      })
      expect(result.code).toBe(0)
    }
    const source = 'color=c=gray:s=320x192:r=24:d=0.208333,drawbox=100:30:90:120:red:fill'
    await make([
      '-f',
      'lavfi',
      '-i',
      source,
      '-f',
      'lavfi',
      '-i',
      'anoisesrc=seed=1:r=32000:d=0.208333',
      '-c:v',
      'mpeg4',
      '-c:a',
      'aac',
      video,
    ])
    for (const [color, output] of [
      ['white', matte],
      ['blue', frame],
    ] as const)
      await make([
        '-f',
        'lavfi',
        '-i',
        source.replace('red', color).replace('gray', color === 'white' ? 'black' : 'gray'),
        '-frames:v',
        '1',
        '-update',
        '1',
        output,
      ])
    const job: JobContext = {
      credentials: {},
      signal,
      progress() {},
      submitted() {
        throw new Error('unexpected remote job')
      },
    }
    const paint = { kind: 'videoEdit', mode: 'repair', strength: 0.65, invert: false, grow: 2, feather: 3 } as const
    const cases: [FilmSpec, string[], string][] = [
      [paint, [video, matte], 'A blue rectangle on a neutral gray field.'],
      [{ ...paint, mode: 'dub', lock: [0.04, 0.12] }, [video], 'Soft footsteps on fine gravel.'],
      [{ kind: 'remake', frames: [0, 4] }, [video, frame, frame], 'A blue rectangle on a neutral gray field.'],
    ]
    for (const [studio, media, prompt] of cases) {
      const model = runner.models().find((m) => m.creative?.studio?.kind === studio.kind)!
      expect(model.lacking).toBeUndefined()
      const dir = join(base.dir, studio.kind === 'videoEdit' ? studio.mode : 'remake')
      await mkdir(dir)
      const run = await runner.prepare({ ...base, model: model.id, creation: { studio }, dir, media, prompt }, job, 42)
      expect((await run()).outputs[0]).toMatchObject({ kind: 'video', width: 320, height: 192, fps: 24, duration: 5 / 24 })
      expect(await readdir(dir)).toEqual(['video.mp4'])
    }
  },
  900_000,
)
