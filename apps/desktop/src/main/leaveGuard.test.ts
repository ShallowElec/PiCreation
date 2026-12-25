import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mayLeave, SAVE_MS, savedToReload, type LeaveDeps } from './leaveGuard'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

const OFFLINE = ['剧本、剪辑「粗剪」：未连接']

/**
 * A window whose page answers each time it is to save with the next of `left`, never with undefined, and a person who picks
 * the next of `picks`; `machines` is what they answer about machines left on. What happened, in order.
 */
async function leave({ left, picks = [], machines }: { left: unknown[]; picks?: boolean[]; machines?: boolean }) {
  const did: string[] = []
  const d: LeaveDeps = {
    save: () => {
      const said = left.shift()
      did.push('saves')
      return said === undefined ? new Promise(() => {}) : Promise.resolve(said)
    },
    confirm: ({ message, detail, buttons, defaultId, cancelId }) => {
      did.push([message, detail, buttons![1]].filter((said) => said !== undefined).join(' '))
      expect([buttons![0], defaultId, cancelId]).toEqual(['取消', 0, 0])
      return Promise.resolve(picks.shift()!)
    },
    log: () => undefined,
  }
  const others = async () => {
    did.push('machines')
    return machines!
  }
  const going = mayLeave(d, '退出', machines === undefined ? undefined : others)
  await vi.advanceTimersByTimeAsync(2 * SAVE_MS)
  return { goes: await going, did }
}

const ASKED = `还有未保存的改动 ${OFFLINE[0]} 仍然退出`
const UNKNOWN = '有修改可能没有保存 仍然退出'

it.each<[string, Parameters<typeof leave>[0], boolean, string[]]>([
  ['goes at once when everything was saved', { left: [[]] }, true, ['saves']],
  ['stays on 取消 with what could not be saved', { left: [OFFLINE], picks: [false] }, false, ['saves', ASKED]],
  ['goes on 仍然退出 without it', { left: [OFFLINE], picks: [true] }, true, ['saves', ASKED]],
  ['stays on 取消 when the page never answers', { left: [undefined], picks: [false] }, false, ['saves', UNKNOWN]],
  ['goes on 仍然退出 although it could not save', { left: [{ failed: 'Error: no store' }], picks: [true] }, true, ['saves', UNKNOWN]],
  [
    'asks about machines after what is not saved, and saves again',
    { left: [[], []], machines: true },
    true,
    ['saves', 'machines', 'saves'],
  ],
  ['asks nothing about machines when it stays', { left: [OFFLINE], picks: [false], machines: true }, false, ['saves', ASKED]],
  ['stays when the machines keep it', { left: [[]], machines: false }, false, ['saves', 'machines']],
  [
    'waits for the page no more once the person gave up what it could not save',
    { left: [OFFLINE, undefined], picks: [true], machines: true },
    true,
    ['saves', ASKED, 'machines'],
  ],
  [
    'asks about what was typed while the machines were asked about',
    { left: [[], OFFLINE], picks: [false], machines: true },
    false,
    ['saves', 'machines', 'saves', ASKED],
  ],
])('a page that is to go %s', async (_, given, goes, did) => {
  expect(await leave(given)).toEqual({ goes, did })
})

it.each<[string, unknown, boolean[], string[]]>([
  ['once it saved, asking nothing', [], [], ['saves', 'stays', 'stays', 'loads', 'goes']],
  ['once the person gave up what it named', OFFLINE, [true], ['saves', 'stays', 'stays', OFFLINE[0]!, 'loads', 'goes']],
  [
    'not on 取消, and saves again the next time',
    OFFLINE,
    [false, false],
    ['saves', 'stays', 'stays', OFFLINE[0]!, 'saves', 'stays', OFFLINE[0]!],
  ],
])('a page that has something to save is loaded anew %s', async (_, left, picks, expected) => {
  const did: string[] = []
  const save = async () => (did.push('saves'), left)
  const confirm = async ({ detail }: Electron.MessageBoxOptions) => (did.push(detail!), picks.shift()!)
  const tries = () => void did.push(reload.mayGo() ? 'goes' : 'stays')
  const reload = savedToReload({ save, confirm, log: () => undefined }, () => did.push('loads'))
  // The second time while it still saves.
  tries()
  tries()
  await vi.runAllTimersAsync()
  tries()
  await vi.runAllTimersAsync()
  expect(did).toEqual(expected)
})

it('logs what it asks before it does, of the page and of the person, without the folders of a path, and each answer', async () => {
  const logs: string[] = []
  const save = async () => (logs.push('(saves)'), ["剧本：无法保存 open '/home/lin/海边/project.json'", '剪辑：未连接'])
  const confirm = async () => (logs.push('(asked)'), true)
  await mayLeave({ save, confirm, log: (message) => logs.push(message) }, '退出')
  expect(logs).toEqual([
    'asks the page to save',
    '(saves)',
    'the page saved what it could, with 2 left',
    "asks 还有未保存的改动: 剧本：无法保存 open 'project.json' 剪辑：未连接",
    '(asked)',
    'answered 「仍然退出」',
  ])
})

it('logs why a page failed to save, without the folders of a path', async () => {
  const logs: string[] = []
  const save = async () => ({ failed: "Error: open '/home/lin/海边/project.json'\n  at save" })
  await mayLeave({ save, confirm: async () => true, log: (message) => logs.push(message) }, '退出')
  expect(logs[1]).toBe("the page failed to save: Error: open 'project.json'   at save")
})

it('shows no more than a few short lines of what a server’s page says', async () => {
  const { did } = await leave({ left: [[{ not: 'text' }, 'x'.repeat(5000), ...Array.from({ length: 50 }, () => 'y')]], picks: [false] })
  expect(did[1]).toBe(`还有未保存的改动 ${['x'.repeat(200), 'y', 'y', 'y', 'y'].join('\n')} 仍然退出`)
})
