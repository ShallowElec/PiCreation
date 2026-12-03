import { describe, expect, it } from 'vitest'
import { nodeRelease, parseSshCommand, suggestDataDir } from './adding'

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
