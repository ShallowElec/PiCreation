import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startKernel, test } from '../../app'

// Run by the test in browser.e2e.ts that checks a test that times out leaves no kernel behind: it starts a kernel in
// the home that test gives it, marks that the kernel is up, and times out without stopping it.
test('starts a kernel and times out', async () => {
  const home = process.env['KERNEL_TIMEOUT_HOME']!
  await startKernel(home)
  writeFileSync(join(home, 'kernel-up'), '')
  test.setTimeout(1)
  await new Promise(() => {})
})
