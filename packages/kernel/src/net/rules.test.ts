import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Manifest } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { APP_MANIFEST } from '../appManifest'
import { Contributions } from '../contributions'
import { RuleFiles } from './rules'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-rules-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const hf = {
  schemaVersion: 1,
  upstreams: [{ id: 'huggingface', name: 'Hugging Face', match: ['https://huggingface.co/{path*}'] }],
  mirrors: [
    {
      id: 'hf-mirror',
      name: 'hf-mirror',
      upstream: 'huggingface',
      rewrite: [
        {
          from: 'https://huggingface.co/{path*}',
          to: 'https://hf-mirror.com/{path*}',
          example: { from: 'https://huggingface.co/a', to: 'https://hf-mirror.com/a' },
        },
      ],
    },
  ],
}

/** A plugin folder in `dir` whose manifest lists `mirrors.json`, holding `file`. */
async function plugin(id: string, file: unknown, enabled = true) {
  const at = join(dir, id)
  await mkdir(at)
  await writeFile(join(at, 'mirrors.json'), JSON.stringify(file))
  const manifest: Manifest = {
    schemaVersion: 2,
    id,
    version: '0.1.0',
    name: id,
    engines: { '@picreation/plugin-api': '^0.5.0' },
    contributes: { mirrors: ['mirrors.json'] },
  }
  return { manifest, dir: at, builtIn: false, enabled }
}

describe('RuleFiles', () => {
  it('reads the rules of the plugins turned on, leaving out a broken file with why', async () => {
    const problems: string[] = []
    const files = new RuleFiles((problem) => problems.push(problem))
    const index = new Contributions(APP_MANIFEST, () => files.read(index))
    index.rebuild([
      await plugin('acme.broken', { schemaVersion: 1, mirrors: [{ id: 'x' }] }),
      await plugin('picreation.mirrors', hf),
      await plugin('acme.off', { ...hf, upstreams: [{ ...hf.upstreams[0], id: 'off' }], mirrors: [] }, false),
    ])
    const rules = await files.rules()
    expect(rules.upstreams.map((u) => u.id)).toEqual(['huggingface'])
    expect(rules.mirrors.map((m) => m.id)).toEqual(['hf-mirror'])
    expect(problems).toEqual([expect.stringMatching(/^acme\.broken: mirrors\.json: /)])
  })

  it('makes a download that asks before the plugins are found wait for their rules', async () => {
    const files = new RuleFiles(() => {})
    const index = new Contributions(APP_MANIFEST, () => files.read(index))
    const asked = files.rules()
    index.rebuild([await plugin('picreation.mirrors', hf)])
    expect((await asked).mirrors.map((m) => m.id)).toEqual(['hf-mirror'])
  })
})
