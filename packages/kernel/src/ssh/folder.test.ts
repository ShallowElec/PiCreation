import { stat } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { privateFolder } from './folder'

it.skipIf(process.platform === 'win32')(
  'makes a folder only its user may enter, in /tmp when the runtime folder is too deep for a socket',
  async () => {
    const folder = await privateFolder({ XDG_RUNTIME_DIR: `/run/user/${'9'.repeat(80)}` })
    try {
      expect(folder.dir).toMatch(/^\/tmp\/pc-/)
      expect(Buffer.byteLength(folder.endpoint('agent'))).toBeLessThan(104)
      expect((await stat(folder.dir)).mode & 0o777).toBe(0o700)
    } finally {
      await folder.remove()
    }
  },
)
