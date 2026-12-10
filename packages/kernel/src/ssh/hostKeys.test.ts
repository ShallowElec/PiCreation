import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { run } from './command'
import { HostKeyChanged, parseKnownHosts, pinHostKeys, pinnedHostKeys, repinHostKeys, scanHostKeys } from './hostKeys'

// ssh-keyscan as it answers an address nothing listens on, as each test says it does.
vi.mock(import('./command'), async (original) => ({ ...(await original()), run: vi.fn() }))

// Keys made with ssh-keygen; the fingerprints are what `ssh-keygen -lf` printed for them.
const ED = 'AAAAC3NzaC1lZDI1NTE5AAAAIC7LzNKjZhu5IdqpIxy/vhH07nB20ub+WPcO9k6NdxiJ'
const EC =
  'AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBFUJaavOnYNSBbS8ABwl9kZZAdb69dYXKiWCFqQgUeQX4tr3teeXgjCtYWEeqErFX0NllgxAXTF/0uLkch2xv1A='
const RSA =
  'AAAAB3NzaC1yc2EAAAADAQABAAAAgQDucmQkCc3TKwaNwBeQ4xcbVXX0FCUspE15IscujJwnWZ/Dy4zBdhbirzuV3WSgltNytIsIjE29SaiPcu2/J9G0AckrHXFhTGbAopzNUJw5/GJJrjnxgyiFC/hrJ9hsQKthmHHIAuBL+beKZXPApmITw9WkP2gW4Ldi0lD+yX5s4w=='
const ed = { type: 'ssh-ed25519', key: ED, fingerprint: 'SHA256:PdmFV9fcmWnBdQVsybinIkgHnlpJurJFHeo+yevdtNE' }
const ec = { type: 'ecdsa-sha2-nistp256', key: EC, fingerprint: 'SHA256:JLzR3tdj2mELIPSdN7pj246wbRfPoeotJRUlAF9c4KY' }
const rsa = { type: 'ssh-rsa', key: RSA, fingerprint: 'SHA256:A1t8uCIjwf/ng5fLDANetUWiFmI9rID1MFWRDoqGmBg' }

it.each([
  ['a plain host', `192.168.10.52 ssh-ed25519 ${ED}\n`, [ed]],
  ['a host on another port', `[192.168.10.52]:2222 ssh-ed25519 ${ED}\n`, [ed]],
  [
    'banner comments',
    `# 192.168.10.52:2222 SSH-2.0-SSHPiper\n[192.168.10.52]:2222 ssh-ed25519 ${ED}\n# 192.168.10.52:2222 SSH-2.0-SSHPiper\n`,
    [ed],
  ],
  ['several key types', `[h]:22977 ssh-rsa ${RSA}\n[h]:22977 ecdsa-sha2-nistp256 ${EC}\n[h]:22977 ssh-ed25519 ${ED}\n`, [rsa, ec, ed]],
  ['nothing but banners', '# h:22 SSH-2.0-OpenSSH_9.6\n\n', []],
])('reads the keys of keyscan output with %s', (_name, output, keys) => {
  expect(parseKnownHosts(output)).toEqual(keys)
})

it.each([
  ['timed out', 'write (192.0.2.1): Connection timed out'],
  ['refused', "connect (`192.0.2.1'): Connection refused"],
  ['no route', "connect (`192.0.2.1'): No route to host"],
  ['an unknown name', 'getaddrinfo 192.0.2.1: Name or service not known'],
])('a host that cannot be reached (%s) is one sentence naming it and its port, however often keyscan said why', async (_, line) => {
  vi.mocked(run).mockResolvedValue({ code: 1, stdout: '', stderr: `${line}\n`.repeat(6) })
  await expect(scanHostKeys('192.0.2.1', 2222)).rejects.toThrow(/^连不上 192\.0\.2\.1:2222：检查地址和端口$/)
})

let dir: string
let file: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'host-keys-'))
  file = join(dir, 'known_hosts')
})
afterEach(() => rm(dir, { recursive: true, force: true }))

it('pins the keys under the machine alias, which ssh looks them up by', async () => {
  await pinHostKeys(file, 'm-7k2fq9x3ab', [ed, rsa])

  expect(await readFile(file, 'utf8')).toBe(`m-7k2fq9x3ab ssh-ed25519 ${ED}\nm-7k2fq9x3ab ssh-rsa ${RSA}\n`)
})

it('takes the same keys again in another order', async () => {
  await pinHostKeys(file, 'm-1', [ed, rsa])

  await expect(pinHostKeys(file, 'm-1', [rsa, ed])).resolves.toBeUndefined()
})

it('refuses keys that differ from those pinned and keeps the pinned ones', async () => {
  await pinHostKeys(file, 'm-1', [ed])

  const refused = await pinHostKeys(file, 'm-1', [ec]).catch((error: unknown) => error)

  expect(refused).toBeInstanceOf(HostKeyChanged)
  expect(refused).toMatchObject({ pinned: [ed], offered: [ec] })
  expect(await pinnedHostKeys(file)).toEqual([ed])
})

it('replaces the pinned keys when repinned', async () => {
  await pinHostKeys(file, 'm-1', [ed])

  await repinHostKeys(file, 'm-1', [ec])

  expect(await pinnedHostKeys(file)).toEqual([ec])
})
