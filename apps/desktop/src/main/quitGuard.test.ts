import type { ColabHeld } from '@picreation/kernel/shared/calls/colab'
import type { MachineInfo } from '@picreation/kernel/shared/calls/machines'
import type { Worded } from '@picreation/kernel/shared/reason'
import { expect, it, vi } from 'vitest'
import {
  asksToMove,
  busyDialog,
  colabDialog,
  exportDialog,
  generatingDialog,
  mayMove,
  mayQuit,
  quitDialog,
  QuitQuestion,
  releasingDialog,
  unreadDialog,
  type Ended,
  type QuitAnswer,
  type ServerLoad,
} from './quitGuard'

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

/** What a call given up after its time ends with. */
const LATE = new DOMException('The operation was aborted due to timeout', 'TimeoutError')

/**
 * Quitting with `machines`, the person answering `answer`, and `confirmed` when asked again about the servers in use
 * (`load`), or first about the project, `unsaved` for that reason, the cut `exporting`, or
 * the tasks `generating`; what was asked, shut down
 * and said. The kernel has `answered` before. With `gpu`, one task of Google Colab holds `held` and, if `pending`, another left one held,
 * `late` only once the person was asked something; `release` gives one back, which the person waits for unless `confirmed`
 * is given, and `unread` is why none can be told of. `may` asks: `mayMove` before the window goes to a server instead.
 */
async function quit(
  machines: MachineInfo[] | Error,
  answer: QuitAnswer = 'cancel',
  shutdown?: Error,
  {
    load = { online: [], running: 0, queued: 0 },
    confirmed,
    unsaved = null,
    answered = true,
    exporting = null,
    generating = { runs: 0, billed: false },
    gpu,
    held = { id: 'job-1', releasing: true },
    pending = true,
    late = false,
    release = async () => {},
    unread,
    may = mayQuit,
  }: {
    load?: ServerLoad | Error
    confirmed?: boolean
    unsaved?: string | null | Error
    answered?: boolean
    exporting?: string | null | Error
    generating?: Ended | Error
    gpu?: QuitAnswer
    held?: ColabHeld
    pending?: boolean
    late?: boolean
    release?: () => Promise<void>
    unread?: Worded
    may?: typeof mayQuit
  } = {},
) {
  const asked: string[] = []
  const confirms: string[] = []
  const choices: string[][] = []
  const shut: string[] = []
  const freed: string[] = []
  const failed: string[] = []
  const logs: string[] = []
  const quits = await may({
    unsaved: async () => {
      if (unsaved instanceof Error) throw unsaved
      return unsaved
    },
    answered: () => answered,
    exporting: async () => {
      if (exporting instanceof Error) throw exporting
      return exporting
    },
    generating: async () => {
      if (generating instanceof Error) throw generating
      return generating
    },
    machines: async () => {
      if (machines instanceof Error) throw machines
      return machines
    },
    colab: async () => {
      if (machines instanceof Error) throw machines
      const there = gpu && (!late || asked.length > 0)
      return there ? { held: [held], pending: pending ? [{ id: 'job-2' }] : [] } : { held: [], pending: [], unread }
    },
    ask: async ({ message, detail = message }) => {
      asked.push(detail)
      return message === 'Google Colab 的 GPU 仍在占用' ? gpu! : answer
    },
    serverLoad: async () => {
      if (load instanceof Error) throw load
      return load
    },
    confirm: async ({ message, detail = message, signal, buttons = [] }) => {
      confirms.push(detail)
      choices.push(buttons)
      if (signal && (confirmed === undefined || buttons.length === 1)) {
        await new Promise((closed) => signal.addEventListener('abort', closed))
        return false
      }
      return confirmed ?? false
    },
    shutdown: async (id) => {
      if (shutdown) throw shutdown
      shut.push(id)
    },
    release: async (id) => {
      await release()
      freed.push(id)
    },
    failed: (message) => failed.push(message),
    log: (message) => logs.push(message),
  })
  return { quits, asked, confirms, choices, shut, freed, failed, logs }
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

const EXPORTING = '正在导出「终剪」，退出后会中断'
it.each<[string, string | Error, boolean, { quits: boolean; confirms: string[]; asked: number }]>([
  ['stays for an export, asking of nothing else', '终剪', false, { quits: false, confirms: [EXPORTING], asked: 0 }],
  ['quits during an export when the person says so', '终剪', true, { quits: true, confirms: [EXPORTING], asked: 2 }],
  ['quits when the kernel cannot say whether it exports', new Error('fetch failed'), false, { quits: true, confirms: [], asked: 2 }],
])('%s', async (_, exporting, confirmed, done) => {
  const { quits, confirms, asked } = await quit([BILLING], 'quit', undefined, { exporting, confirmed, gpu: 'quit' })
  expect({ quits, confirms, asked: asked.length }).toEqual(done)
})

it.each<[string, Ended | Error, boolean, { quits: boolean; confirms: string[]; asked: number }]>([
  [
    'stays for tasks that would be cut off, asking of nothing else',
    { runs: 2, billed: true },
    false,
    { quits: false, confirms: ['关闭后会中断，平台可能仍会计费'], asked: 0 },
  ],
  [
    'quits when the person says so, with no word of billing for tasks that cost nothing',
    { runs: 1, billed: false },
    true,
    { quits: true, confirms: ['关闭后会中断'], asked: 2 },
  ],
  [
    'quits without asking about tasks that a new start takes up',
    { runs: 0, billed: false },
    false,
    { quits: true, confirms: [], asked: 2 },
  ],
  ['quits when the kernel cannot say what it makes', new Error('fetch failed'), false, { quits: true, confirms: [], asked: 2 }],
])('%s', async (_, generating, confirmed, done) => {
  const { quits, confirms, asked } = await quit([BILLING], 'quit', undefined, { generating, confirmed, gpu: 'quit' })
  expect({ quits, confirms, asked: asked.length }).toEqual(done)
})

it('goes on generating on Enter and Escape', () => {
  expect(generatingDialog({ runs: 2, billed: true })).toMatchObject({
    message: '还有 2 个任务正在生成',
    buttons: ['继续生成', '关闭'],
    defaultId: 0,
    cancelId: 0,
  })
})

it.each([
  ['stays while the project is not saved, asking of nothing else', false, 0],
  ['quits though the project is not saved when the person says so', true, 2],
])('%s', async (_, confirmed, others) => {
  const { quits, confirms, asked } = await quit([BILLING], 'quit', undefined, {
    unsaved: '磁盘空间不足，腾出空间后重试',
    confirmed,
    gpu: 'quit',
  })
  const said = '项目：磁盘空间不足，腾出空间后重试'
  expect({ quits, confirms, asked: asked.length }).toEqual({ quits: confirmed, confirms: [said], asked: others })
})

it.each([
  ['stays', false],
  ['quits', true],
])(
  'asks whether changes may be lost when a kernel that answered before does not in time, and %s as the person says',
  async (_, confirmed) => {
    expect(await quit(LATE, 'cancel', undefined, { unsaved: LATE, exporting: LATE, confirmed })).toMatchObject({
      quits: confirmed,
      confirms: ['有修改可能没有保存'],
    })
  },
)

it.each<[string, Error, boolean]>([
  ['is being started again, where nobody listens', new Error('connect ECONNREFUSED 127.0.0.1:47620'), true],
  ['was started, but has not answered since', LATE, false],
])('asks nothing about the project of a kernel that %s', async (_, error, answered) => {
  expect(await quit(error, 'cancel', undefined, { unsaved: error, exporting: error, answered })).toMatchObject({
    quits: true,
    confirms: [],
    asked: [],
  })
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

it.each([false, true])('warns about a disconnected rental without offering to shut it down (quit: %s)', async (confirmed) => {
  const offline: MachineInfo = { ...BILLING, state: { state: 'disconnected' } }
  expect(await quit([offline], 'shutdown', undefined, { confirmed })).toMatchObject({
    quits: confirmed,
    confirms: [expect.stringContaining('A6000 租用 未连接，可能仍在计费')],
    asked: [],
    shut: [],
  })
})

it('names unreachable rentals but only shuts down the connected ones in a mixed list', async () => {
  const lost: MachineInfo = { ...BILLING, name: '机房', id: 'm-bbbbbbbbbb', state: { state: 'lost', retries: 1, retryAt: 100 } }
  const { quits, asked, shut } = await quit([BILLING, lost], 'shutdown')
  expect(asked).toEqual([expect.stringMatching(/A6000 租用.*\n机房 未连接，可能仍在计费/)])
  expect({ quits, shut }).toEqual({ quits: true, shut: [BILLING.id] })
})

it('logs each question before quitting and its answer, and that one closed by itself', async () => {
  const load = { online: ['小林'], running: 0, queued: 0 }
  const busy = await quit([SERVER], 'shutdown', undefined, { load, confirmed: false })
  expect(busy.logs).toEqual([
    'asks the kernel what quitting would end',
    'asks 仍有机器在计费: A6000 租用 仍开着并在计费，关闭应用后它不会自己关机',
    'answered shutdown',
    'asks 服务器上有人在用: 「A6000 租用」上 小林 在线 关机后，他们没做完的工作会中断',
    'answered 「取消」',
  ])
  const moved = await quit([], 'cancel', undefined, { gpu: 'shutdown', may: mayMove })
  expect(moved.logs).toEqual([
    'asks Google Colab 的 GPU 仍在占用',
    'answered shutdown',
    'asks 正在释放 GPU: 正在释放 GPU，完成后继续',
    'the question closed by itself',
  ])
})

it('stays open, saying why, when a machine could not be told to shut down', async () => {
  const { quits, failed } = await quit([BILLING], 'shutdown', new Error('fetch failed', { cause: new Error('ECONNREFUSED') }))
  expect(quits).toBe(false)
  expect(failed).toEqual(['远程机器关机失败：对方拒绝连接，服务可能没有运行\n\nfetch failed: ECONNREFUSED'])
})

it.each<[QuitAnswer, boolean, string[]]>([
  ['shutdown', true, ['job-1', 'job-2']],
  ['quit', true, []],
  ['cancel', false, []],
])('asks once about the GPUs of Google Colab, and on 「%s」 quits %s, giving back %j', async (gpu, quits, freed) => {
  expect(await quit([], 'cancel', undefined, { gpu })).toMatchObject({ quits, asked: ['Google Colab 的 GPU 仍在占用'], freed })
})

it('shuts no machine down when the person stays at the question about Google Colab after it', async () => {
  const { quits, asked, shut } = await quit([BILLING], 'shutdown', undefined, { gpu: 'cancel' })
  expect({ quits, asked: asked.length, shut }).toEqual({ quits: false, asked: 2, shut: [] })
})

it('asks about a GPU a task took while the person was asked about the machines', async () => {
  const { quits, asked } = await quit([BILLING], 'quit', undefined, { gpu: 'cancel', late: true })
  expect({ quits, asked: asked.length }).toEqual({ quits: false, asked: 2 })
})

it('stays open, saying why, when a GPU could not be given back, with the machines shut down as asked', async () => {
  const release = () => Promise.reject(new Error('连接中断'))
  const { quits, shut, failed } = await quit([BILLING], 'shutdown', undefined, { gpu: 'shutdown', release })
  expect({ quits, shut, failed }).toEqual({ quits: false, shut: [BILLING.id], failed: ['GPU 释放失败：连接中断'] })
})

it.each([
  ['quits on 仍然退出', true],
  ['stays on 取消', false],
])('says that the GPUs are being given back for as long as that takes, and %s', async (_, confirmed) => {
  const { quits, confirms } = await quit([], 'cancel', undefined, { gpu: 'shutdown', release: () => new Promise(() => {}), confirmed })
  expect({ quits, confirms }).toEqual({ quits: confirmed, confirms: ['正在释放 GPU，完成后退出'] })
})

it('asks again for a GPU that takes longer to give back than a request waits', async () => {
  const late = new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'UND_ERR_HEADERS_TIMEOUT' }) })
  const release = vi.fn(async () => {}).mockRejectedValueOnce(late)
  const { quits, freed, failed } = await quit([], 'cancel', undefined, { gpu: 'shutdown', release })
  expect({ quits, freed, failed }).toEqual({ quits: true, freed: ['job-2', 'job-1'], failed: [] })
})

it.each([
  ['quits on 仍然退出', true],
  ['stays on 取消', false],
])('asks while there is no telling of GPUs of Google Colab, and %s', async (_, confirmed) => {
  const { quits, confirms } = await quit([], 'cancel', undefined, { unread: { message: '无法读取任务记录' }, confirmed })
  expect({ quits, confirms }).toEqual({ quits: confirmed, confirms: ['无法读取任务记录'] })
})

it.each<[QuitAnswer, boolean, string[], string[]]>([
  ['shutdown', true, ['job-1', 'job-2'], ['正在释放 GPU，完成后继续']],
  ['quit', true, [], []],
  ['cancel', false, [], []],
])('asks the same before the window goes to a server, and on 「%s」 goes %s, giving back %j', async (gpu, quits, freed, confirms) => {
  const asked = ['Google Colab 的 GPU 仍在占用']
  expect(await quit([], 'cancel', undefined, { gpu, may: mayMove })).toMatchObject({ quits, asked, freed, confirms })
})

it.each<[string, MachineInfo[] | Error, { gpu?: QuitAnswer; unread?: Worded }, boolean]>([
  ['here, to ask, while a GPU of Google Colab is left', [], { gpu: 'cancel' }, true],
  ['here, to ask, while there is no telling of one', [], { unread: { message: '无法读取任务记录' } }, true],
  ['there while none is left', [], {}, false],
  ['there when the kernel does not say', new Error('fetch failed'), {}, false],
])('an app left on a server starts %s', async (_, machines, left, here) => {
  expect(await quit(machines, 'cancel', undefined, { ...left, may: asksToMove })).toMatchObject({ quits: here, asked: [], confirms: [] })
})

it.each<[string, string, ColabHeld, typeof mayQuit]>([
  ['quitting ends', '正在生成的任务会中断', { id: 'job-1' }, mayQuit],
  ['giving its GPU back ends before a move', '释放后，正在生成的任务会中断', { id: 'job-1' }, mayMove],
  ['no longer runs', 'Google Colab 的 GPU 仍在占用', { id: 'job-1', releasing: true }, mayQuit],
])('of a task that %s, the question about the GPUs says 「%s」', async (_, said, held, may) => {
  expect((await quit([], 'cancel', undefined, { gpu: 'cancel', held, may })).asked).toEqual([said])
})

it.each<[string, typeof mayQuit, ColabHeld, string, string]>([
  ['quitting with a plan', mayQuit, { id: 'plan', waiting: true }, 'Google Colab 的 GPU 申请尚未完成', '取消申请并退出'],
  [
    'quitting during cancellation',
    mayQuit,
    { id: 'plan', waiting: true, releasing: true },
    'Google Colab 的 GPU 申请尚未完成',
    '取消申请并退出',
  ],
  ['moving during release', mayMove, { id: 'vm', reserved: true, releasing: true }, 'Google Colab 的 GPU 仍在占用', '释放并继续'],
  ['moving with a plan', mayMove, { id: 'plan', waiting: true }, 'Google Colab 的 GPU 申请尚未完成', '取消申请并继续'],
  ['quitting with an idle GPU', mayQuit, { id: 'vm', reserved: true }, 'Google Colab 的 GPU 仍在占用', '释放并退出'],
  ['moving while generating', mayMove, { id: 'vm', reserved: true, running: true }, '释放后，正在生成的任务会中断', '释放并继续'],
])('requires cleanup before %s, with no shortcut while it runs', async (_, may, held, warning, action) => {
  const { quits, choices, confirms, freed } = await quit([], 'cancel', undefined, {
    gpu: 'quit',
    pending: false,
    confirmed: true,
    held,
    may,
  })
  const stay = may === mayQuit ? '暂不退出' : '留在本机'
  expect({ quits, freed, warning: confirms[0] }).toEqual({ quits: true, freed: [held.id], warning })
  expect(choices).toEqual([[stay, action], [stay]])
})

it.each<[QuitAnswer, boolean, string[]]>([
  ['cancel', false, []],
  ['quit', true, ['plan']],
  ['shutdown', true, ['plan', 'job-2']],
])('keeps recovery choice 「%s」 separate from cancelling a scheduled plan', async (gpu, quits, freed) => {
  const held: ColabHeld = { id: 'plan', waiting: true }
  expect(await quit([], 'cancel', undefined, { gpu, held, confirmed: true, may: mayMove })).toMatchObject({ quits, freed })
})

it('leaves the plan and the machines alone when the person decides to stay', async () => {
  const held: ColabHeld = { id: 'plan', waiting: true }
  const result = await quit([BILLING], 'shutdown', undefined, { gpu: 'quit', pending: false, confirmed: false, held })
  expect(result).toMatchObject({ quits: false, freed: [], shut: [] })
})

it('stays on this machine if cancelling a plan fails', async () => {
  const release = () => Promise.reject(new Error('连接中断'))
  const held: ColabHeld = { id: 'plan', waiting: true }
  const result = await quit([], 'cancel', undefined, { gpu: 'quit', pending: false, confirmed: true, held, may: mayMove, release })
  expect(result).toMatchObject({ quits: false, failed: ['取消 GPU 申请失败：连接中断'] })
})

it('does not hide a possible scheduled plan on a kernel that timed out', async () => {
  expect(await quit(LATE, 'cancel', undefined, { may: mayMove })).toMatchObject({
    quits: false,
    failed: ['无法确认 Google Colab 是否还有申请，请稍后再试'],
  })
})

it('lets the window go to a server without asking while no task of Google Colab holds a GPU', async () => {
  expect(await quit([], 'cancel', undefined, { may: mayMove })).toMatchObject({ quits: true, asked: [], confirms: [] })
})

it.each([
  [['释放并退出', '仍然退出', '取消'], colabDialog('退出', false)],
  [['释放并继续', '仍然继续', '取消'], colabDialog('继续', false)],
])('asks about a GPU of Google Colab with %j, of which Enter picks the first and Escape the last', (buttons, dialog) => {
  expect(dialog).toMatchObject({ buttons, defaultId: 0, cancelId: 2 })
})

it.each<[string, ServerLoad | Error, string]>([
  [
    'the people online and the jobs',
    { online: ['小林', '阿青'], running: 1, queued: 2 },
    '「A6000 租用」上 小林、阿青 在线，1 个任务在运行，2 个任务在排队',
  ],
  ['that it cannot tell who', new Error('连接中断'), '无法读取「A6000 租用」的使用情况：连接中断'],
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

it.each([
  ['a server in use', busyDialog('小林 在线'), '关闭机器并退出'],
  ['GPUs there is no telling of', unreadDialog({ message: '无法读取任务记录' }, '继续'), '仍然继续'],
  ['GPUs being given back', releasingDialog('退出'), '仍然退出'],
])('asks about %s with 取消 first, which Escape and Enter pick', (_, dialog, other) => {
  expect(dialog).toMatchObject({ buttons: ['取消', other], defaultId: 0, cancelId: 0 })
})

it('asks about an export with 继续导出 first, which Escape and Enter pick', () => {
  expect(exportDialog('终剪')).toMatchObject({
    message: EXPORTING,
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

it('asks before a restart into an update for that once, and not beside a question still open', async () => {
  let answer = (_: boolean) => {}
  const { q, did } = question(new Promise((resolve) => (answer = resolve)))
  const asking = q.ask()
  expect([await q.ask(), q.answered()]).toEqual([false, false])
  expect(did.asked).toBe(1)
  answer(true)
  expect(await asking).toBe(true)
  expect(q.answered()).toBe(false)
  expect(did.asked).toBe(2)
})
