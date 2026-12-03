import type { MachineInfo } from '@picreation/kernel/shared/calls/machines'
import { expect, it } from 'vitest'
import { mayQuit, type QuitAnswer } from './quitGuard'

const BILLING: MachineInfo = {
  id: 'm-aaaaaaaaaa',
  name: 'A6000 租用',
  transport: { kind: 'direct', url: 'http://127.0.0.1:9' },
  billed: true,
  rate: { amount: 2.6, currency: 'CNY' },
  session: { startedAt: 0, runSeconds: 0, standingSeconds: 60 },
  state: { state: 'connected' },
  engines: [],
  models: 0,
}

/** Quitting with `machines`, the person answering `answer`; what was asked, shut down and said. */
async function quit(machines: MachineInfo[] | Error, answer: QuitAnswer = 'cancel', shutdown?: Error) {
  const asked: string[] = []
  const shut: string[] = []
  const failed: string[] = []
  const quits = await mayQuit({
    machines: async () => {
      if (machines instanceof Error) throw machines
      return machines
    },
    ask: async (message) => {
      asked.push(message)
      return answer
    },
    shutdown: async (id) => {
      if (shutdown) throw shutdown
      shut.push(id)
    },
    failed: (message) => failed.push(message),
    log: () => undefined,
  })
  return { quits, asked, shut, failed }
}

it.each<[string, MachineInfo[] | Error]>([
  ['no machine', []],
  ['a machine with idle shutdown on', [{ ...BILLING, idleShutdown: true }]],
  ['a machine not billed', [{ ...BILLING, billed: false }]],
  ['a billed machine with no session', [{ ...BILLING, session: undefined } as MachineInfo]],
  ['a kernel that could not list the machines', new Error('fetch failed')],
])('quits without asking with %s', async (_, machines) => {
  expect(await quit(machines)).toMatchObject({ quits: true, asked: [] })
})

it('asks once about every machine that would go on billing, naming them', async () => {
  const other = { ...BILLING, id: 'm-bbbbbbbbbb', name: '家里的 3090' }
  const { asked } = await quit([BILLING, other])
  expect(asked).toEqual(['A6000 租用、家里的 3090 仍开着并在计费，关闭应用后它不会自己关机'])
})

it.each<[QuitAnswer, boolean, string[]]>([
  ['shutdown', true, [BILLING.id]],
  ['quit', true, []],
  ['cancel', false, []],
])('on 「%s」 quits %s, shutting down %j', async (answer, quits, shut) => {
  expect(await quit([BILLING], answer)).toMatchObject({ quits, shut })
})

it('stays open, saying why, when a machine could not be told to shut down', async () => {
  const { quits, failed } = await quit([BILLING], 'shutdown', new Error('连接中断'))
  expect(quits).toBe(false)
  expect(failed).toEqual(['没能让远程机器关机：连接中断'])
})
