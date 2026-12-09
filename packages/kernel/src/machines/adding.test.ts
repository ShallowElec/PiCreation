import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Connection } from '../ssh/command'
import { MachineDrafts, nodeRelease, parseSshCommand, suggestDataDir } from './adding'
import type { SshHome } from './ssh'

/** Whether the app's key logs in to the machine being added; a refused one is what ssh says to a key it does not know. */
let logsIn = true
vi.mock(import('../ssh/command'), async (original) => {
  const actual = await original()
  const refused = new actual.SshError('auth', 255, 'Permission denied (publickey).')
  return { ...actual, ssh: () => (logsIn ? Promise.resolve('') : Promise.reject(refused)) }
})
vi.mock(import('../ssh/hostKeys'), async (original) => ({
  ...(await original()),
  scanHostKeys: () => Promise.resolve([{ type: 'ssh-ed25519', key: 'AAAAC3NzaC1lZDI1NTE5AAAAIExample', fingerprint: 'SHA256:example' }]),
}))

describe('parseSshCommand', () => {
  it.each([
    ['ssh -p 10309 root@connect.example.com', { host: 'connect.example.com', port: 10309, user: 'root' }],
    ['ssh root@connect.example.com -p 10309', { host: 'connect.example.com', port: 10309, user: 'root' }],
    ['  ssh -p10309   root@10.0.0.9 ', { host: '10.0.0.9', port: 10309, user: 'root' }],
    ['ssh ubuntu@box.example', { host: 'box.example', port: 22, user: 'ubuntu' }],
    ['ssh://root@connect.example.com:10309', { host: 'connect.example.com', port: 10309, user: 'root' }],
    ['ssh://root@[2001:db8::1]:2222', { host: '2001:db8::1', port: 2222, user: 'root' }],
    [
      'ssh -i ~/.ssh/id_rsa -p 22 root@box.example',
      { host: 'box.example', port: 22, user: 'root', note: '命令里的 -i 密钥文件不会用到：PiCreation 用自己的密钥登录' },
    ],
  ])('reads %s', (command, target) => {
    expect(parseSshCommand(command)).toEqual(target)
  })

  it.each([
    ['another program', 'mosh root@box.example'],
    ['no user', 'ssh box.example'],
    ['a port that is no port', 'ssh -p 70000 root@box.example'],
    ['an option it cannot honour', 'ssh -J jump@hop root@box.example'],
    ['a command to run', 'ssh root@box.example rm -rf /'],
    ['a host that is an option', 'ssh root@-oProxyCommand=sh'],
    ['a user that is a shell word', "ssh 'a;b'@box.example"],
  ])('refuses %s', (_, command) => {
    expect(() => parseSshCommand(command)).toThrow()
  })

  it.each([
    ['no host', 'ssh root@', '缺少主机地址，应该像 root@主机'],
    ['a host no address has', 'ssh root@gpu!box', '主机地址「gpu!box」无效，应为域名或 IP 地址'],
  ])('says for %s what the host should be', (_, command, message) => {
    expect(() => parseSshCommand(command)).toThrow(message)
  })
})

describe('nodeRelease', () => {
  const SUMS = [`${'a'.repeat(64)}  node-v26.13.1-linux-x64.tar.gz`, `${'b'.repeat(64)}  node-v26.13.1-linux-arm64.tar.gz`].join('\n')
  const net = {
    text: async () => SUMS,
    sources: async (url: string) => [url.replace('https://nodejs.org/dist/', 'https://npmmirror.com/mirrors/node/'), url],
  }

  it.each([
    ['x86_64', 'a', 'x64'],
    ['aarch64', 'b', 'arm64'],
  ])('fetches Node for %s with the sha256 nodejs.org lists', async (arch, digit, cpu) => {
    expect(await nodeRelease('26.13.1', arch, net)).toEqual({
      sha256: digit.repeat(64),
      urls: [
        `https://npmmirror.com/mirrors/node/v26.13.1/node-v26.13.1-linux-${cpu}.tar.gz`,
        `https://nodejs.org/dist/v26.13.1/node-v26.13.1-linux-${cpu}.tar.gz`,
      ],
    })
  })

  it('refuses a machine of an arch Node is not built for here', async () => {
    await expect(nodeRelease('26.13.1', 'riscv64', net)).rejects.toThrow('riscv64')
  })
})

describe('suggestDataDir', () => {
  const disk = (mount: string, free: number, writable = true, filesystem = '/dev/sda1') => ({
    filesystem,
    mount,
    size: free,
    free,
    writable,
  })

  it.each([
    [
      'the large disk of a rented box',
      [disk('/', 30, true, 'overlay'), disk('/workspace', 400), disk('/etc/hosts', 900)],
      '/root',
      '/workspace/picreation',
    ],
    ['the home folder on the one disk, which the probe finds writable there', [disk('/', 30)], '/home/me', '/home/me/picreation'],
    ['the home folder on its own disk', [disk('/', 30, false), disk('/home', 200)], '/home/me', '/home/me/picreation'],
    ['nothing when no disk takes writing', [disk('/', 30, false), disk('/dev/shm', 900, true, 'shm')], '', null],
  ])('suggests %s', (_, disks, home, dataDir) => {
    expect(suggestDataDir({ disks, home })).toBe(dataDir)
  })
})

describe('MachineDrafts', () => {
  it.each([
    ['keeps the keys pinned for a trusted draft handed over to a server once the draft’s time is up', true, true],
    ['forgets the keys pinned for a draft never trusted, which is not handed over', false, false],
  ])('%s', async (_, trusted, kept) => {
    const dir = await mkdtemp(join(tmpdir(), 'drafts-'))
    let now = 0
    const home = { knownHosts: (id: string) => join(dir, id), connection: async () => ({}) as Connection } as unknown as SshHome
    const drafts = new MachineDrafts({
      home,
      machines: { add: () => Promise.reject(new Error('no machine is added here')) },
      workerArgs: [],
      probeUrls: async () => [],
      node: () => Promise.reject(new Error('no Node is fetched here')),
      bundle: () => Promise.reject(new Error('no bundle is made here')),
      progress: () => undefined,
      enabled: () => true,
      now: () => now,
    })
    const target = { name: 'GPU', host: 'gpu.example', port: 22, user: 'root' }
    try {
      const { draft } = await drafts.scan(target)
      logsIn = trusted
      const trust = await drafts.trust(draft).then(
        () => 'trusted',
        (error: { code?: string }) => error.code,
      )
      expect(trust).toBe(trusted ? 'trusted' : 'refused')
      drafts.release(draft)

      now += 31 * 60_000
      await drafts.scan(target)

      expect(existsSync(home.knownHosts(draft))).toBe(kept)
    } finally {
      logsIn = true
      await rm(dir, { recursive: true, force: true })
    }
  })
})
