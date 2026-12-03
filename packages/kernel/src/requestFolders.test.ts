import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { RequestFolders } from './requestFolders'

it.each([
  ['keeps a root it was given, as a worker’s outputs outlive a restart', true],
  ['removes a root of its own', false],
])('%s, with what calls left in it, when closed', async (_, given) => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-requests-test-'))
  try {
    const folders = await RequestFolders.create(given ? join(dir, 'requests') : undefined)
    const run = await folders.folder('picreation.test', 'run')
    await folders.close()
    expect(
      await stat(run).then(
        () => true,
        () => false,
      ),
    ).toBe(given)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
