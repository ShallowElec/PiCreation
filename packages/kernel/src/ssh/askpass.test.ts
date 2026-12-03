import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { startAskpass, type Askpass } from './askpass'
import { run, type Ran } from './command'
import { privateFolder, type PrivateFolder } from './folder'

let folder: PrivateFolder
let askpass: Askpass
beforeEach(async () => {
  folder = await privateFolder()
  askpass = await startAskpass(folder)
})
afterEach(async () => {
  await askpass.close()
  await folder.remove()
})

/**
 * Runs the helper as ssh does: the prompt as its one argument, the run's token in its environment. On Windows ssh's
 * CreateProcess runs the batch file as `cmd.exe /c "<command line>"`, the prompt quoted the MSVCRT way, with `\"`.
 */
function helper(env: Record<string, string>, prompt = "root@192.168.10.52's password: "): Promise<Ran> {
  if (process.platform !== 'win32') return run(askpass.helper, [prompt], { env: { ...process.env, ...env } })
  const line = `"${askpass.helper}" "${prompt.replaceAll('"', '\\"')}"`
  return new Promise((resolve) => {
    const options = { env: { ...process.env, ...env }, windowsVerbatimArguments: true }
    execFile(process.env['ComSpec'] ?? 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], options, (error, stdout, stderr) =>
      resolve({ code: typeof error?.code === 'number' ? error.code : error ? 1 : 0, stdout, stderr }),
    )
  })
}

it.skipIf(process.platform === 'win32')('prints the answer to the prompt ssh gave it', async () => {
  const ask = vi.fn(async () => 'hunter2 with spaces')
  const grant = askpass.grant(ask)

  const ran = await helper(grant.env)

  expect(ask).toHaveBeenCalledWith("root@192.168.10.52's password: ")
  expect(ran).toMatchObject({ code: 0, stdout: 'hunter2 with spaces\n' })
})

it.runIf(process.platform === 'win32')('asks without the server’s prompt on Windows, so cmd.exe never runs a command in it', async () => {
  const pwned = join(folder.dir, 'pwned')
  const ask = vi.fn(async () => 'hunter2')

  const ran = await helper(askpass.grant(ask).env, `x" & echo pwned > ${pwned} & "`)

  expect(ask).toHaveBeenCalledWith(null)
  expect(ran).toMatchObject({ code: 0, stdout: 'hunter2\n' })
  expect(existsSync(pwned)).toBe(false)
})

it.each([
  ['the person declines', () => askpass.grant(async () => null).env],
  ['the question fails', () => askpass.grant(() => Promise.reject(new Error('the page went away'))).env],
  [
    'its ssh run has ended',
    () => {
      const grant = askpass.grant(async () => 'secret')
      grant.revoke()
      return grant.env
    },
  ],
  ['it has no token', () => ({})],
])('exits with 1, a cancel to ssh, when %s', async (_name, env) => {
  expect(await helper(env())).toMatchObject({ code: 1, stdout: '' })
})
