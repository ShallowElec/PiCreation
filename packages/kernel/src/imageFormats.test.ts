import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ExportMeta } from '@picreation/plugin-api'
import sharp from 'sharp'
import { ImageFormats } from './imageFormats'
import { RequestFolders } from './requestFolders'
import { aiLabel, labelledPicture, pictureLabel } from './shared/aiLabel'
import type { Contribution } from './shared/api'

let requests: RequestFolders
beforeAll(async () => {
  requests = await RequestFolders.create()
})
afterAll(() => requests.close())

const importer = (plugin: string, id: string, mime: string[], order?: number): Contribution<'importers'> => ({
  plugin,
  version: '0.1.0',
  enabled: true,
  builtIn: true,
  kind: 'importers',
  id,
  data: { name: `读取 ${id}`, mime, ...(order === undefined ? {} : { order }) },
})

const exporter = (plugin: string, id: string, mime: string[], enabled = true): Contribution<'exporters'> => ({
  plugin,
  version: '0.1.0',
  enabled,
  builtIn: true,
  kind: 'exporters',
  id,
  data: { name: id, mime },
})

/**
 * Formats over `entries`, whose plugins write the target and the meta's name after the bytes they read, saying whether
 * both files were in their plugin's folder of calls.
 */
function formats(entries: Contribution<'exporters'>[]) {
  const calls: string[] = []
  const f = new ImageFormats({
    contributions: { list: (_kind, o) => entries.filter((e) => o?.enabled === undefined || e.enabled === o.enabled) as never },
    invoke: async (plugin, target, method, args) => {
      const [from, to, , meta] = args as [string, string, string, ExportMeta]
      const own = [from, to].every((file) => file.startsWith(join(requests.of(plugin), '/')))
      calls.push(`${plugin} ${target} ${method}${own ? ' in its own folder' : ''}`)
      await writeFile(to, Buffer.concat([await readFile(from), Buffer.from(`+${meta.name}`)]))
      return null
    },
    warn: () => {},
    requests,
  })
  return { f, calls }
}

const meta: ExportMeta = { name: '灯塔', recipe: null, edits: [] }

describe('ImageFormats', () => {
  it('uses the exporter registered for the mime', async () => {
    const { f, calls } = formats([exporter('a.png', 'png-text', ['image/png']), exporter('a.jpeg', 'jpeg-xmp', ['image/jpeg'])])
    const out = await f.embed(Buffer.from('jpeg'), 'image/jpeg', meta)
    expect(Buffer.from(out).toString()).toBe('jpeg+灯塔')
    expect(calls).toEqual(['a.jpeg exporter:jpeg-xmp embed in its own folder'])
  })

  it('rewrites a picture that is in another plugin’s folder with a copy in the exporter’s own', async () => {
    const dir = await requests.folder('b.backend', 'run')
    const file = join(dir, 'made.png')
    await writeFile(file, 'png')
    const { f, calls } = formats([exporter('a.png', 'png-text', ['image/png'])])
    await f.embedFile(file, 'image/png', meta)
    expect([await readFile(file, 'utf8'), calls]).toEqual(['png+灯塔', ['a.png exporter:png-text embed in its own folder']])
  })

  it.each([
    ['no plugin declares one', []],
    ['its plugin is turned off', [exporter('a.png', 'png-text', ['image/png'], false)]],
  ])('returns the bytes unchanged when no exporter is enabled: %s', async (_, entries) => {
    const { f, calls } = formats(entries)
    expect(Buffer.from(await f.embed(Buffer.from('png'), 'image/png', meta)).toString()).toBe('png')
    expect(calls).toEqual([])
  })

  it('puts back the AI label an exporter lost', async () => {
    const plain = await sharp({ create: { width: 4, height: 3, channels: 3, background: 'red' } })
      .png()
      .toBuffer()
    const f = new ImageFormats({
      contributions: { list: () => [exporter('a.png', 'png-text', ['image/png'])] as never },
      invoke: (_plugin, _target, _method, [, to]) => writeFile(to as string, plain),
      warn: () => {},
      requests,
    })
    const label = aiLabel('PiCreation', '7')
    expect(await pictureLabel(await f.embed(await labelledPicture(plain, label), 'image/png', meta))).toBe(label)
  })

  it('leaves the file as it was, and nothing beside it, when the exporter fails midway', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'picreation-formats-'))
    try {
      const file = join(dir, 'made.png')
      await writeFile(file, 'png')
      const f = new ImageFormats({
        contributions: { list: () => [exporter('a.png', 'png-text', ['image/png'])] as never },
        invoke: async (_plugin, _target, _method, [, to]) => {
          await writeFile(to as string, 'pn')
          throw new Error('disk full')
        },
        warn: () => {},
        requests,
      })
      await expect(f.embedFile(file, 'image/png', meta)).rejects.toThrow('disk full')
      expect([await readFile(file, 'utf8'), await readdir(dir)]).toEqual(['png', ['made.png']])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('the recipe as text other tools read', () => {
  it.each<[string, [id: string, answer: string | null | Error, enabled?: boolean][], string | null, string[]]>([
    [
      'past one that gives none, as one without the method does',
      [
        ['plain', null],
        ['a1111', 'Steps: 30'],
      ],
      'Steps: 30',
      [],
    ],
    [
      'past one of a plugin turned off',
      [
        ['off', 'Off: 1', false],
        ['a1111', 'Steps: 30'],
      ],
      'Steps: 30',
      [],
    ],
    [
      'past one that fails, which the log names',
      [
        ['broken', new Error('crashed')],
        ['a1111', 'Steps: 30'],
      ],
      'Steps: 30',
      ['exporter broken of p gave no text: crashed'],
    ],
    ['none when none gives one', [['plain', null]], null, []],
  ])('is the first text the exporters give, in their order: %s', async (_, answers, text, warned) => {
    const entries = answers.map(([id, , enabled]) => exporter('p', id, ['image/png'], enabled))
    const warnings: string[] = []
    const f = new ImageFormats({
      contributions: { list: (_kind, o) => entries.filter((e) => o?.enabled === undefined || e.enabled === o.enabled) as never },
      invoke: async (_plugin, target, method) => {
        if (method !== 'text') throw new Error(`asked ${method}`)
        const answer = answers.find(([id]) => `exporter:${id}` === target)?.[1] ?? null
        if (answer instanceof Error) throw answer
        return answer
      },
      warn: (message) => warnings.push(message),
      requests,
    })
    expect({ text: await f.text(meta), warnings }).toEqual({ text, warnings: warned })
  })
})

describe('reading the recipe in a picture', () => {
  /** Formats over `entries`, whose importers answer as `answers` says by id, and the importers asked in turn. */
  function readers(entries: Contribution<'importers'>[], answers: Record<string, string | null | Error>) {
    const asked: string[] = []
    const warnings: string[] = []
    const f = new ImageFormats({
      contributions: { list: (kind) => (kind === 'importers' ? entries : []) as never },
      invoke: async (_plugin, target) => {
        const id = target.replace('importer:', '')
        asked.push(id)
        const answer = answers[id] ?? null
        if (answer instanceof Error) throw answer
        return answer
      },
      warn: (message) => warnings.push(message),
      requests,
    })
    return { f, asked, warnings }
  }
  const use = (found: unknown) => (found === 'unusable' ? null : found)

  it.each([
    [
      'the lowest order',
      [importer('p', 'late', ['image/png'], 2), importer('p', 'early', ['image/png'], 1)],
      { late: 'b', early: 'a' },
      'a',
      ['early'],
    ],
    [
      'one with an order before one without',
      [importer('p', 'plain', ['image/png']), importer('p', 'ranked', ['image/png'], 9)],
      { plain: 'b', ranked: 'a' },
      'a',
      ['ranked'],
    ],
    [
      'the next when one finds nothing',
      [importer('p', 'a', ['image/png'], 1), importer('p', 'b', ['image/png'], 2)],
      { a: null, b: 'b' },
      'b',
      ['a', 'b'],
    ],
    [
      'the next when the first answer is of no use',
      [importer('p', 'a', ['image/png'], 1), importer('p', 'b', ['image/png'], 2)],
      { a: 'unusable', b: 'b' },
      'b',
      ['a', 'b'],
    ],
    [
      'only those for the type',
      [importer('p', 'jpeg', ['image/jpeg'], 0), importer('p', 'png', ['image/png'], 1)],
      { jpeg: 'j', png: 'p' },
      'p',
      ['png'],
    ],
  ])('the first importer that recognises the image wins: %s', async (_, entries, answers, found, asked) => {
    const r = readers(entries, answers)
    expect(await r.f.read('/pictures/a.png', 'image/png', use)).toEqual({ value: found, by: `读取 ${asked.at(-1)}` })
    expect(r.asked).toEqual(asked)
  })

  it('asks only the importers of the plugin named', async () => {
    const r = readers([importer('p', 'a', ['image/png'], 1), importer('q', 'b', ['image/png'], 2)], { a: 'a', b: 'b' })
    expect(await r.f.read('/pictures/a.png', 'image/png', use, { plugin: 'q' })).toEqual({ value: 'b', by: '读取 b' })
    expect(r.asked).toEqual(['b'])
  })

  it('asks only the importers that say they keep nothing, for a file read in the background', async () => {
    const declaring = (id: string, order: number, keeps?: boolean): Contribution<'importers'> => ({
      ...importer('p', id, ['image/png']),
      data: { name: `读取 ${id}`, mime: ['image/png'], order, ...(keeps === undefined ? {} : { keeps }) },
    })
    const r = readers([declaring('keeps', 1, true), declaring('silent', 2), declaring('reads', 3, false)], {
      keeps: 'a',
      silent: 'b',
      reads: null,
    })
    expect([await r.f.read('/pictures/a.png', 'image/png', use, { keepsNothing: true }), r.asked]).toEqual([null, ['reads']])
  })

  it('passes over an importer that fails, and says so in the log', async () => {
    const r = readers([importer('p', 'a', ['image/png'], 1), importer('p', 'b', ['image/png'], 2)], { a: new Error('crashed'), b: 'b' })
    expect(await r.f.read('/pictures/a.png', 'image/png', use)).toEqual({ value: 'b', by: '读取 b' })
    expect(r.warnings).toEqual(['importer a of p failed: crashed'])
  })
})

describe('reading the recipe in a file brought in without a picture', () => {
  it.each([
    ['../../灯塔 工作流.json', '灯塔 工作流.json'],
    ['\n/../../../../home/u/.bashrc', '.bashrc'],
    ['\r\u0000\\..\\..\\x.json', 'x.json'],
  ])('an importer reads a copy of %j under the name %j, in its own folder', async (sent, name) => {
    const read: { file: string; text: string }[] = []
    const f = new ImageFormats({
      contributions: { list: (kind) => (kind === 'importers' ? [importer('p', 'flows', ['application/json'])] : []) as never },
      invoke: async (_plugin, _target, _method, args) => {
        const [file] = args as [string]
        read.push({ file, text: await readFile(file, 'utf8') })
        return 'found'
      },
      warn: () => {},
      requests,
    })
    const found = await f.readText('{"nodes":[]}', sent, 'application/json', (answer) => answer)
    expect(found).toEqual({ value: 'found', by: '读取 flows' })
    const [{ file, text }] = read as [{ file: string; text: string }]
    expect({ name: basename(file), folder: dirname(dirname(file)), text }).toEqual({
      name,
      folder: requests.of('p'),
      text: '{"nodes":[]}',
    })
    await expect(readdir(dirname(file))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
