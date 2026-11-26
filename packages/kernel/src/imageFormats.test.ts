import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ExportMeta } from '@picreation/plugin-api'
import { ImageFormats } from './imageFormats'
import type { Contribution } from './shared/api'

const exporter = (plugin: string, id: string, mime: string[], enabled = true): Contribution<'exporters'> => ({
  plugin,
  version: '0.1.0',
  enabled,
  builtIn: true,
  kind: 'exporters',
  id,
  data: { name: id, mime },
})

/** Formats over `entries`, whose plugins write the target and the meta's name after the bytes they read. */
function formats(entries: Contribution<'exporters'>[]) {
  const calls: string[] = []
  const f = new ImageFormats({
    contributions: { list: (_kind, o) => entries.filter((e) => o?.enabled === undefined || e.enabled === o.enabled) as never },
    invoke: async (plugin, target, method, args) => {
      const [from, to, , meta] = args as [string, string, string, ExportMeta]
      calls.push(`${plugin} ${target} ${method}`)
      await writeFile(to, Buffer.concat([await readFile(from), Buffer.from(`+${meta.name}`)]))
      return null
    },
  })
  return { f, calls }
}

const meta: ExportMeta = { name: '灯塔', recipe: null, edits: [] }

describe('ImageFormats', () => {
  it('uses the exporter registered for the mime', async () => {
    const { f, calls } = formats([exporter('a.png', 'png-text', ['image/png']), exporter('a.jpeg', 'jpeg-xmp', ['image/jpeg'])])
    const out = await f.embed(Buffer.from('jpeg'), 'image/jpeg', meta)
    expect(Buffer.from(out).toString()).toBe('jpeg+灯塔')
    expect(calls).toEqual(['a.jpeg exporter:jpeg-xmp embed'])
  })

  it.each([
    ['no plugin declares one', []],
    ['its plugin is turned off', [exporter('a.png', 'png-text', ['image/png'], false)]],
  ])('returns the bytes unchanged when no exporter is enabled: %s', async (_, entries) => {
    const { f, calls } = formats(entries)
    expect(Buffer.from(await f.embed(Buffer.from('png'), 'image/png', meta)).toString()).toBe('png')
    expect(calls).toEqual([])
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
      })
      await expect(f.embedFile(file, 'image/png', meta)).rejects.toThrow('disk full')
      expect([await readFile(file, 'utf8'), await readdir(dir)]).toEqual(['png', ['made.png']])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
