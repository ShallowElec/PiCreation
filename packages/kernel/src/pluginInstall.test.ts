import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { API_VERSION } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { installPlugin } from './pluginInstall'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-install-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** A plugin folder at `at` with the given manifest id and a marker file. */
async function plugin(at: string, id: string, version = '1.0.0') {
  await mkdir(at, { recursive: true })
  const manifest = { schemaVersion: 1, id, version, name: id, engines: { '@picreation/plugin-api': `^${API_VERSION}` } }
  await writeFile(join(at, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(join(at, 'marker.txt'), version)
}

describe('installPlugin', () => {
  it('copies a plugin folder under its id, replacing an earlier version', async () => {
    const into = join(dir, 'installed')
    await plugin(join(dir, 'v1'), 'someone.tool', '1.0.0')
    await plugin(join(dir, 'v2'), 'someone.tool', '2.0.0')
    await installPlugin(join(dir, 'v1'), into, new Set())
    await installPlugin(join(dir, 'v2'), into, new Set())
    expect(await readFile(join(into, 'someone.tool', 'marker.txt'), 'utf8')).toBe('2.0.0')
  })

  it('installs from an archive whose plugin sits in one folder inside it', async () => {
    await plugin(join(dir, 'src', 'tool'), 'someone.tool')
    execFileSync('tar', ['-czf', join(dir, 'tool.tar.gz'), '-C', join(dir, 'src'), 'tool'])
    await installPlugin(join(dir, 'tool.tar.gz'), join(dir, 'installed'), new Set())
    expect(await readFile(join(dir, 'installed', 'someone.tool', 'marker.txt'), 'utf8')).toBe('1.0.0')
  })

  it.each([
    ['a manifest that does not validate', 'Not An Id', new Set<string>(), '不是能用的插件'],
    ['the id of a built-in plugin', 'picreation.fake-backend', new Set(['picreation.fake-backend']), '内置插件'],
  ])('refuses %s and installs nothing', async (_, id, taken, message) => {
    await plugin(join(dir, 'src'), id)
    await expect(installPlugin(join(dir, 'src'), join(dir, 'installed'), taken)).rejects.toThrow(message)
    await expect(readFile(join(dir, 'installed', id, 'manifest.json'))).rejects.toThrow()
  })
})
