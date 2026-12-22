import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

/** The server's own tests (python/test) need only the standard library, and run here, as the repository has no Python test runner. */
const TESTS = fileURLToPath(new URL('../python/test', import.meta.url))

it('passes the server’s Python unit tests', () => {
  const python = process.platform === 'win32' ? 'python' : 'python3'
  const run = spawnSync(python, ['-I', '-B', '-m', 'unittest', 'discover', '-s', TESTS], { encoding: 'utf8' })
  expect(run.error).toBeUndefined()
  expect(run.status, run.stderr).toBe(0)
})
