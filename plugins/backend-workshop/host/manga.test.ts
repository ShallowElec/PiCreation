import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { localProcesses } from '@picreation/kernel/testing'
import { studioDataSchema } from '@picreation/plugin-api'
import { expect, it, onTestFinished } from 'vitest'
import { manga } from './manga.ts'

const runtime = process.env['PICREATION_MAGI_PYTHON']
const python = runtime ?? (process.platform === 'win32' ? 'python' : 'python3')
const scripts = fileURLToPath(new URL('../python/', import.meta.url))

it('decodes Magi reading order, uncertain links and the chapter text budget', async ({ signal }) => {
  const processes = localProcesses(() => {})
  onTestFinished(() => processes.close())
  const result = await processes.run({
    name: 'Magi v2 decoder',
    command: python,
    args: ['-IB', '-X', 'utf8', join(scripts, 'manga', 'inference.test.py'), ...(runtime ? [] : ['Transcript'])],
    signal,
  })
  expect(result.code, result.tail.join('\n')).toBe(0)
})

// Opt in after licensing and installation. Supply the managed magi-v2 data directory, weight file,
// an English manga page (PNG) and a crop of a character who speaks on that page. Never download here.
const data = process.env['PICREATION_MAGI_DATA']
const weights = process.env['PICREATION_MAGI_WEIGHTS']
const page = process.env['PICREATION_MAGI_PAGE']
const portrait = process.env['PICREATION_MAGI_PORTRAIT']

it.skipIf(!runtime || !data || !weights || !page || !portrait)(
  'reads a real page offline, associates speech with a reference and never emits the bank as a page',
  { timeout: 300_000 },
  async ({ signal }) => {
    const root = await mkdtemp(join(tmpdir(), 'magi-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const dir = join(root, 'out')
    await mkdir(dir)
    const input = await open(page!, 'r')
    const header = Buffer.alloc(24)
    try {
      await input.read(header)
    } finally {
      await input.close()
    }
    const width = header.readUInt32BE(16)
    const height = header.readUInt32BE(20)
    const job = {
      kind: 'manga',
      check: false,
      seed: 0,
      device: 'cpu',
      ffmpeg: '',
      dir,
      width,
      height,
      spec: { kind: 'manga', names: ['角色甲'], ocr: true },
      media: [resolve(page!), resolve(portrait!)],
      files: Object.fromEntries(manga.files.map((part) => [part.key, part.data ? resolve(data!, part.file) : resolve(weights!)])),
      hashes: Object.fromEntries(manga.files.map((part) => [part.key, part.sha256])),
    }
    const request = join(root, 'job.json')
    await writeFile(request, JSON.stringify(job), { mode: 0o600 })
    const processes = localProcesses(() => {})
    onTestFinished(() => processes.close())
    const result = await processes.run({
      name: 'Magi v2',
      command: runtime!,
      args: ['-IBu', '-X', 'utf8', join(scripts, 'worker.py'), request],
      signal,
    })
    expect(result.code).toBe(0)
    const report: { outputs: unknown; studioData: unknown } = JSON.parse(await readFile(join(root, 'report.json'), 'utf8'))
    expect(report.outputs).toMatchObject([{ kind: 'image', width, height }])
    const { pages } = studioDataSchema.parse(report.studioData)
    expect(pages?.length).toBe(1)
    expect(pages?.[0]?.panels.length).toBeGreaterThan(0)
    expect(pages?.[0]?.dialogue.some((line) => line.speaker === '角色甲' && line.text.trim())).toBe(true)
  },
)
