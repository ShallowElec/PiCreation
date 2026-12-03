import { existsSync } from 'node:fs'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { classify, ssh, type Connection } from './command'

// Lines OpenSSH 10.6 and the R0 spike's SSHPiper front printed.
it.each([
  [255, 'ssh: connect to host 127.0.0.1 port 1: Connection refused\r\n', 'temporary'],
  [255, 'ssh: connect to host 127.0.0.1 port 1: Connection refused\nscp: Connection closed\n', 'temporary'],
  [255, 'Connection timed out during banner exchange\nConnection to 10.255.255.1 port 22 timed out\n', 'temporary'],
  [255, 'ssh: connect to host 10.0.0.9 port 22: Operation timed out\n', 'temporary'],
  [255, 'kex_exchange_identification: read: Connection reset by peer\n', 'temporary'],
  [255, 'Connection closed by 198.18.4.58 port 22\n', 'temporary'],
  [255, 'ssh: Could not resolve hostname box.example: Name or service not known\n', 'temporary'],
  [255, 'Timeout, server 192.168.10.52 not responding.\n', 'temporary'],
  [255, 'root@192.168.10.52: Permission denied (publickey,password).\n', 'auth'],
  [255, 'Received disconnect from 10.0.0.9 port 22:2: Too many authentication failures\n', 'auth'],
  [
    255,
    'Host key for m-r0test has changed and you have requested strict checking.\nHost key verification failed.\nConnection closed by 192.168.10.52 port 2222\n',
    'hostKey',
  ],
  [255, 'No ED25519 host key is known for m-r0test and you have requested strict checking.\nHost key verification failed.\n', 'hostKey'],
  [255, '@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n', 'hostKey'],
  [255, 'channel 0: open failed: administratively prohibited\n', 'other'],
  // The remote command's own failure, whatever it printed.
  [1, 'curl: (7) Failed to connect to nodejs.org port 443: Connection refused\n', 'other'],
])('sorts a failure with exit code %i and "%s" as %s', (code, stderr, kind) => {
  expect(classify(code, stderr)).toBe(kind)
})

it.skipIf(process.platform === 'win32')(
  'keeps the agent, a shared master and host key updates off that a person’s ssh config turns on',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ssh-config-'))
    try {
      const real = (process.env.PATH ?? '').split(delimiter).find((path) => existsSync(join(path, 'ssh')))
      if (!real) throw new Error('ssh is not installed')
      await writeFile(
        join(dir, 'config'),
        'Host *\n  ForwardAgent yes\n  ForwardX11 yes\n  ControlMaster auto\n  ControlPath ~/.ssh/cm-%r@%h:%p\n  UpdateHostKeys yes\n  PermitLocalCommand yes\n',
      )
      // ssh with that config as the person's, printing the settings a run would use (`-G`) instead of connecting.
      await writeFile(join(dir, 'ssh'), `#!/bin/sh\nexec '${join(real, 'ssh')}' -F '${join(dir, 'config')}' -G "$@"\n`)
      await chmod(join(dir, 'ssh'), 0o755)
      vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH ?? ''}`)
      const connection: Connection = {
        target: { host: 'box.example', port: 22, user: 'root', alias: 'm-test000000', knownHosts: join(dir, 'known_hosts') },
        agent: join(dir, 'agent'),
        askpass: { helper: join(dir, 'askpass'), grant: () => ({ env: {}, revoke: () => undefined }) },
        ask: async () => null,
      }

      const settings = (await ssh(connection, ['true'])).split('\n')

      expect(settings).toEqual(
        expect.arrayContaining([
          'forwardagent no',
          'forwardx11 no',
          'controlmaster false',
          'updatehostkeys false',
          'permitlocalcommand no',
        ]),
      )
      expect(settings.filter((line) => line.startsWith('controlpath '))).toEqual([])
    } finally {
      vi.unstubAllEnvs()
      await rm(dir, { recursive: true, force: true })
    }
  },
)
