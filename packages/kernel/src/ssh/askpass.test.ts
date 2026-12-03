import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startAskpass, type Askpass } from './askpass'
import { run, type Ran } from './command'
import { privateFolder, type PrivateFolder } from './folder'

/**
 * Windows runs only the executable, its default. macOS would need the built executable signed before it runs, and its
 * default is the script.
 */
const KINDS = (['script', 'executable'] as const).filter((kind) =>
  process.platform === 'win32' ? kind === 'executable' : process.platform !== 'darwin' || kind === 'script',
)

describe.each(KINDS)('the %s helper', (kind) => {
  let folder: PrivateFolder
  let askpass: Askpass
  // Building the executable copies all of Node.
  beforeAll(async () => {
    folder = await privateFolder()
    askpass = await startAskpass(folder, kind)
  }, 60_000)
  afterAll(async () => {
    await askpass.close()
    await folder.remove()
  })

  /**
   * Runs the helper as ssh does: the prompt as its one argument, the run's token in its environment. On Windows that
   * is CreateProcess with the prompt quoted the MSVCRT way, as Node quotes it here too, and no cmd.exe for an .exe.
   */
  const helper = (env: Record<string, string>, prompt = "root@192.168.10.52's password: "): Promise<Ran> =>
    run(askpass.helper, [prompt], { env: { ...process.env, ...env } })

  it('prints the answer to the prompt ssh gave it', async () => {
    const ask = vi.fn(async () => 'hunter2 with spaces')

    const ran = await helper(askpass.grant(ask).env)

    expect(ask).toHaveBeenCalledWith("root@192.168.10.52's password: ")
    expect(ran).toMatchObject({ code: 0, stdout: 'hunter2 with spaces\n' })
  })

  it('hands a server’s prompt on as it is, and neither cmd.exe nor Node runs anything in it', async () => {
    const pwned = join(folder.dir, 'pwned')
    const payload = join(folder.dir, 'payload.cjs')
    await writeFile(payload, `require('node:fs').writeFileSync(${JSON.stringify(pwned)}, '')`)
    const prompts = [`x" & echo pwned > ${pwned} & "`, `--require=${payload}`]
    const ask = vi.fn(async () => 'hunter2')

    const ran = await Promise.all(prompts.map((prompt) => helper(askpass.grant(ask).env, prompt)))

    for (const prompt of prompts) expect(ask).toHaveBeenCalledWith(prompt)
    expect(ran).toMatchObject([
      { code: 0, stdout: 'hunter2\n' },
      { code: 0, stdout: 'hunter2\n' },
    ])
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
})
