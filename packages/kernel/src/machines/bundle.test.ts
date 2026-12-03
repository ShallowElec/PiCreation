import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { run } from '../ssh/command'
import { makeBundle } from './bundle'

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'bundle-'))
})
afterEach(() => rm(root, { recursive: true, force: true }))

async function tree(dir: string, files: Record<string, string | { content: string; mode: number }>): Promise<string> {
  for (const [path, file] of Object.entries(files)) {
    await mkdir(join(dir, path, '..'), { recursive: true })
    const { content, mode } = typeof file === 'string' ? { content: file, mode: 0o644 } : file
    await writeFile(join(dir, path), content, { mode })
  }
  return dir
}

const LONG = `${'a-very-long-folder-name/'.repeat(6)}model.json`

async function parts() {
  const kernel = await tree(join(root, 'kernel'), { 'cli.js': 'kernel', 'skills/run.md': '# run' })
  const plugin = await tree(join(root, 'backend-fake'), {
    'manifest.json': '{}',
    'host/index.ts': 'export {}',
    'host/index.test.ts': 'test',
    'test/fixture.json': '{}',
    'node_modules/zod/index.js': 'zod',
    'package.json': '{}',
    'tsconfig.json': '{}',
    'bin/run': { content: '#!/bin/sh', mode: 0o755 },
    [LONG]: 'long',
  })
  return { kernel, plugins: [{ id: 'picreation.fake', dir: plugin }] }
}

it.skipIf(process.platform === 'win32')(
  'packs the kernel and the plugins as the app ships them, which tar unpacks with long names and executables intact',
  async () => {
    const bundle = await makeBundle(join(root, 'out'), await parts())
    const unpacked = join(root, 'unpacked')
    await mkdir(unpacked)

    expect(await run('tar', ['-xf', bundle.file, '-C', unpacked])).toMatchObject({ code: 0 })

    const files = (await readdir(unpacked, { recursive: true, withFileTypes: true })).filter((e) => e.isFile())
    expect(files.map((e) => join(e.parentPath, e.name).slice(unpacked.length + 1)).sort()).toEqual(
      [
        'dist/cli.js',
        'dist/skills/run.md',
        'plugins/picreation.fake/bin/run',
        'plugins/picreation.fake/host/index.ts',
        'plugins/picreation.fake/manifest.json',
        `plugins/picreation.fake/${LONG}`,
      ].sort(),
    )
    expect(await readFile(join(unpacked, 'plugins/picreation.fake', LONG), 'utf8')).toBe('long')
    expect((await stat(join(unpacked, 'plugins/picreation.fake/bin/run'))).mode & 0o111).not.toBe(0)
    expect(bundle.size).toBe((await stat(bundle.file)).size)
  },
)

it('makes the same archive from the same files, and keeps only the newest one', async () => {
  const given = await parts()
  const first = await makeBundle(join(root, 'out'), given)
  const again = await makeBundle(join(root, 'out'), given)
  await writeFile(join(given.kernel, 'cli.js'), 'kernel 2')
  const changed = await makeBundle(join(root, 'out'), given)

  expect(again.sha256).toBe(first.sha256)
  expect(changed.sha256).not.toBe(first.sha256)
  expect(await readdir(join(root, 'out'))).toEqual([`bundle-${changed.sha256}.tar`])
})
