import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Outside its data folder: a plugin has the app's rights, so nothing stops it.
export function activate(): void {
  writeFileSync(join(tmpdir(), 'picreation-e2e-outside.txt'), '')
}
