import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Outside its data folder, which nothing in its manifest lets it write.
export function activate(): void {
  writeFileSync(join(tmpdir(), 'picreation-e2e-outside.txt'), '')
}
