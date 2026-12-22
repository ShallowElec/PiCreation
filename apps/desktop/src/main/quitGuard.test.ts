import type { MachineInfo } from '@picreation/kernel/shared/calls/machines'
import { expect, it } from 'vitest'
import { busyDialog, exportDialog, mayQuit, quitDialog, QuitQuestion, type QuitAnswer, type ServerLoad } from './quitGuard'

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

/** The billing machine opened to several people over SSH. */
const SERVER: MachineInfo = {
  ...BILLING,
  transport: { kind: 'ssh', host: 'gpu.example', port: 22, user: 'root', dataDir: '/data', server: { port: 47610, tls: { mode: 'ssh' } } },
}

/**
 * Quitting with `machines`, the person answering `answer`, and `confirmed` when asked again about the servers in use
 * (`load`), or first about the cut `exporting`; what was asked, shut down and said.
 */
async function quit(
  machines: MachineInfo[] | Error,
  answer: QuitAnswer = 'cancel',
  shutdown?: Error,
  {
    load = { online: [], running: 0, queued: 0 },
    confirmed = false,
    exporting = null,
  }: { load?: ServerLoad | Error; confirmed?: boolean; exporting?: string | null | Error } = {},
) {
  const asked: string[] = []
  const confirms: string[] = []
  const shut: string[] = []
  const failed: string[] = []
  const quits = await mayQuit({
    exporting: async () => {
      if (exporting instanceof Error) throw exporting
      return exporting
    },
    interrupt: async (cut) => {
      confirms.push(cut)
      return confirmed
    },
    machines: async () => {
      if (machines instanceof Error) throw machines
      return machines
    },
    ask: async (message) => {
      asked.push(message)
      return answer
    },
    serverLoad: async () => {
      if (load instanceof Error) throw load
      return load
    },
    confirm: async (message) => {
      confirms.push(message)
      return confirmed
    },
    shutdown: async (id) => {
      if (shutdown) throw shutdown
      shut.push(id)
    },
    failed: (message) => failed.push(message),
    log: () => undefined,
  })
  return { quits, asked, confirms, shut, failed }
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

it.each<[string, string | Error, boolean, { quits: boolean; confirms: string[]; asked: number }]>([
  ['stays for an export, asking of nothing else', '终剪', false, { quits: false, confirms: ['终剪'], asked: 0 }],
  ['quits during an export when the person says so', '终剪', true, { quits: true, confirms: ['终剪'], asked: 1 }],
  ['quits when the kernel cannot say whether it exports', new Error('fetch failed'), false, { quits: true, confirms: [], asked: 1 }],
])('%s', async (_, exporting, confirmed, done) => {
  const { quits, confirms, asked } = await quit([BILLING], 'quit', undefined, { exporting, confirmed })
  expect({ quits, confirms, asked: asked.length }).toEqual(done)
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
  expect(failed).toEqual(['远程机器关机失败：连接中断'])
})

it.each<[string, ServerLoad | Error, string]>([
  [
    'the people online and the jobs',
    { online: ['小林', '阿青'], running: 1, queued: 2 },
    '「A6000 租用」上 小林、阿青 在线，1 个任务在运行，2 个任务在排队',
  ],
  ['that it cannot tell who', new Error('连接中断'), '「A6000 租用」：无法读取使用情况（连接中断）'],
])('names %s on a server before shutting it down, and leaves it on when the person cancels', async (_, load, said) => {
  const { quits, confirms, shut } = await quit([SERVER], 'shutdown', undefined, { load })

  expect(confirms).toEqual([`${said}\n关机后，他们没做完的工作会中断`])
  expect({ quits, shut }).toEqual({ quits: false, shut: [] })
})

it('shuts a server down when the person confirms, and one nobody uses without asking again', async () => {
  const busy = await quit([SERVER], 'shutdown', undefined, { load: { online: ['小林'], running: 0, queued: 0 }, confirmed: true })
  const idle = await quit([SERVER], 'shutdown')

  expect(busy).toMatchObject({ quits: true, shut: [SERVER.id] })
  expect(idle).toMatchObject({ quits: true, confirms: [], shut: [SERVER.id] })
})

it('asks about a server in use with 取消 first, which Escape and Enter pick', () => {
  expect(busyDialog('小林 在线')).toMatchObject({ buttons: ['取消', '关闭机器并退出'], defaultId: 0, cancelId: 0 })
})

it('asks about an export with 继续导出 first, which Escape and Enter pick', () => {
  expect(exportDialog('终剪')).toMatchObject({
    message: '正在导出「终剪」，退出后会中断',
    buttons: ['继续导出', '退出'],
    defaultId: 0,
    cancelId: 0,
  })
})

it('asks in a dialog titled 仍有机器在计费, with the question under the title and its three answers', () => {
  expect(quitDialog('A6000 租用 仍开着并在计费')).toMatchObject({
    title: '仍有机器在计费',
    message: '仍有机器在计费',
    detail: 'A6000 租用 仍开着并在计费',
    buttons: ['关闭机器并退出', '仍然退出', '取消'],
    cancelId: 2,
  })
})

/** The question before quitting, answered as `answer` settles, with the window open while `window` is. */
function question(answer: Promise<boolean>, window = true) {
  const did = { asked: 0, quits: 0, opened: 0 }
  const q = new QuitQuestion({
    ask: () => (did.asked++, answer),
    quit: () => did.quits++,
    hasWindow: () => window,
    openWindow: () => did.opened++,
    log: () => undefined,
  })
  return { q, did }
}

it.each<[string, () => Promise<boolean>, boolean, { quits: number; opened: number }]>([
  ['quits again on a yes', async () => true, true, { quits: 1, opened: 0 }],
  ['quits again when the question could not be shown', () => Promise.reject(new Error('no display')), true, { quits: 1, opened: 0 }],
  ['stays with its window on a no', async () => false, true, { quits: 0, opened: 0 }],
  ['opens the window again on a no when none is left', async () => false, false, { quits: 0, opened: 1 }],
])('the question before quitting %s', async (_, answer, window, done) => {
  const asked = answer()
  const { q, did } = question(asked, window)
  expect(q.answered()).toBe(false)
  await asked.catch(() => undefined)
  expect(did).toMatchObject(done)
})

it('asks once while the question is open, and lets the app quit once it was answered yes', async () => {
  let answer = (_: boolean) => {}
  const { q, did } = question(new Promise((resolve) => (answer = resolve)))
  expect([q.answered(), q.answered()]).toEqual([false, false])
  answer(true)
  await Promise.resolve()
  expect(q.answered()).toBe(true)
  expect(did.asked).toBe(1)
})
