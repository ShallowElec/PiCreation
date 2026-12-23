import { expect, expectTypeOf, it } from 'vitest'
import type { KernelReport, ShellMessage } from './cli'

/** What survives the shell's IPC channel, which is JSON: no Buffer, Map, Date or other class instance. */
type Json = string | number | boolean | null | Json[] | { [key: string]: Json | undefined }

// Keyed by type, so that a new kind of message cannot be added without an example here.
const REPORTS: { [T in KernelReport['type']]: Extract<KernelReport, { type: T }> } = {
  ready: { type: 'ready', port: 47620 },
  failed: {
    type: 'failed',
    message: '「studio-mac」可能正在使用这个数据文件夹',
    detail: "EACCES: permission denied, open '/srv/p/.lock'",
    held: { pid: 104, sure: false, host: 'studio-mac' },
    remedy: '删除 /srv/p/.lock',
  },
  proxy: { type: 'proxy', proxy: 'http://127.0.0.1:7890' },
  keychain: { type: 'keychain', id: 3, op: 'decrypt', data: Buffer.from('sealed').toString('base64') },
  busy: { type: 'busy', runs: 2, turns: 1, films: 0, exports: ['/srv/p'] },
  shares: { type: 'shares', ids: ['k3J9xQ2bLm0p'] },
  ask: { type: 'ask', id: 5, ask: { op: 'patch', account: '0123456789abcdef', patch: { lastProject: '/srv/p' } } },
  answer: { type: 'answer', id: 6, error: { code: 'refused', message: '这个项目正在打开：稍后再试' } },
}
const ANSWERS: { [T in ShellMessage['type']]: Extract<ShellMessage, { type: T }>[] } = {
  shutdown: [{ type: 'shutdown' }, { type: 'shutdown', closed: '阿明 删除了这个项目' }],
  keychain: [
    { type: 'keychain', id: 3, data: 'plain text' },
    { type: 'keychain', id: 4, error: 'the keychain is locked' },
  ],
  answer: [
    { type: 'answer', id: 5, value: { navigate: '/p/0123456789abcdef/' } },
    { type: 'answer', id: 6, error: { code: 'not-found', message: '没有这个项目' } },
  ],
  person: [{ type: 'person', account: '0123456789abcdef', person: { recentProjects: ['/srv/p'] } }],
  rename: [{ type: 'rename', id: 7, name: '海报' }],
  'server-closing': [{ type: 'server-closing', at: 1_765_000_000_000, reason: 'cap' }],
  cancelAccount: [{ type: 'cancelAccount', account: '0123456789abcdef' }],
  revokeAccount: [
    { type: 'revokeAccount', account: '0123456789abcdef' },
    { type: 'revokeAccount', account: '0123456789abcdef', closed: '你已不能访问这个项目' },
  ],
  'worker-event': [{ type: 'worker-event', channel: 'gpu', data: '{"name":"RTX 4090"}' }],
  'worker-started': [{ type: 'worker-started' }],
}

// eslint-disable-next-line vitest/expect-expect -- the assertions are on types, which `pnpm typecheck` checks
it('every message between the shell and the kernel is plain JSON', () => {
  expectTypeOf<KernelReport>().toExtend<Json>()
  expectTypeOf<ShellMessage>().toExtend<Json>()
})

it.each([...Object.values(REPORTS), ...Object.values(ANSWERS).flat()])('a $type message arrives over JSON as it was sent', (message) => {
  expect(JSON.parse(JSON.stringify(message))).toEqual(message)
})
