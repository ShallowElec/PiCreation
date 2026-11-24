import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MossLibrary } from './library.ts'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-library-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const hooks = {
  test: async () => {},
  engineChanged: async () => {},
  modelsChanged: () => {},
  source: () => 'auto',
  log: () => {},
  net: { download: async () => {} },
  archive: { extract: async () => {} },
}

describe('MossLibrary', () => {
  it('imports a file where it is, without copying it into its own folder', async () => {
    const data = join(dir, 'data')
    await mkdir(data)
    const model = join(dir, 'mine.safetensors')
    await writeFile(model, 'weights')
    const library = new MossLibrary(data, hooks)
    await library.import([model])
    expect(library.state().imports).toEqual([{ path: model }])
    expect(library.roots()).toContain(model)
    expect((await stat(model)).size).toBe(7)
    expect(await readdir(data)).toEqual(['library.json'])
  })
})
