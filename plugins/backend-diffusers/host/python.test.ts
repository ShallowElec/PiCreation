import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

/**
 * The server's own unit tests (python/test) need only the standard library, no PyTorch or GPU, and run here so that
 * the repository's unit tests and the plugin check run them; the repository has no Python test runner of its own.
 */
const TESTS = fileURLToPath(new URL('../python/test', import.meta.url))

it('passes the server’s Python unit tests', () => {
  const python = process.platform === 'win32' ? 'python' : 'python3'
  const run = spawnSync(python, ['-I', '-B', '-m', 'unittest', 'discover', '-s', TESTS], { encoding: 'utf8' })
  expect(run.error).toBeUndefined()
  expect(run.status, run.stderr).toBe(0)
})
