import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createKernel } from './kernel'
import { Session } from './session'

afterEach(() => {
  vi.restoreAllMocks()
})

it('closes a different session for each of two project switches that overlap', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', backend: 'fake' })
  try {
    const close = vi.spyOn(Session.prototype, 'close')
    await Promise.all([kernel.openProject(join(dir, 'a')), kernel.openProject(join(dir, 'b'))])
    // Both closing the session they started from would leave the one opened first running unseen.
    expect(new Set(close.mock.contexts).size).toBe(2)
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})
