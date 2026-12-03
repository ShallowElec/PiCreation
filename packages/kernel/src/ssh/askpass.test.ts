import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { startAskpass, type Askpass } from './askpass'
import { run } from './command'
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

/** Runs the helper as ssh does: the prompt as its one argument, the run's token in its environment. */
const helper = (env: Record<string, string>) =>
  run(askpass.helper, ["root@192.168.10.52's password: "], { env: { ...process.env, ...env } })

it('prints the answer to the prompt ssh gave it', async () => {
  const ask = vi.fn(async () => 'hunter2 with spaces')
  const grant = askpass.grant(ask)

  const ran = await helper(grant.env)

  expect(ask).toHaveBeenCalledWith("root@192.168.10.52's password: ")
  expect(ran).toMatchObject({ code: 0, stdout: 'hunter2 with spaces\n' })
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
