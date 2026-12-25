import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Ledger, type LedgerEntry } from './ledger'

const yuan = (amount: number) => ({ amount, currency: 'CNY' })
const usd = (amount: number) => ({ amount, currency: 'USD' })
const entry = (more: Partial<LedgerEntry>): LedgerEntry => ({
  at: 1,
  actor: 'agent:a',
  turn: 't',
  kind: 'run',
  title: '生成「灯塔」',
  cost: [],
  estimated: false,
  ...more,
})

let dir: string
let file: string
let warned: string[]
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-ledger-'))
  file = join(dir, 'agent', 'ledger.jsonl')
  warned = []
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const open = () => Ledger.open(file, (message) => warned.push(message))

describe('Ledger', () => {
  it('reads back the entries it added, in order, after it is opened again', async () => {
    const ledger = await open()
    const added = [
      entry({ cost: [yuan(0.4)] }),
      entry({ kind: 'llm', title: '对话', cost: [usd(0.01)], estimated: true, billing: 'metered' }),
    ]
    for (const e of added) void ledger.add(e)
    await ledger.saved()
    expect((await open()).turn('t').entries).toEqual(added)
  })

  it('recovers each external agent’s task slots and finished tasks even when the writes arrived out of order', async () => {
    const ledger = await open()
    const tool = entry({ kind: 'tool', actor: 'external:a' })
    await Promise.all([
      ledger.add({ ...tool, task: 'start', turn: 'second', taskSlot: 3 }),
      ledger.add({ ...tool, task: 'start', turn: 'first', taskSlot: 1 }),
      ledger.add({ ...tool, task: 'finish', turn: 'first' }),
      ledger.add({ ...tool, task: 'start', actor: 'external:b', turn: 'other', taskSlot: 1 }),
    ])
    const reopened = await open()
    expect([...reopened.tasks('external:a')]).toEqual([
      ['first', { slot: 1, finished: true }],
      ['second', { slot: 3, finished: false }],
    ])
    expect([...reopened.tasks('external:b')]).toEqual([['other', { slot: 1, finished: false }]])
  })

  it('keeps the last call made outside a named task apart from calls in a task and by other agents', async () => {
    const ledger = await open()
    const tool = entry({ kind: 'tool', actor: 'external:a', task: 'loose' })
    await ledger.add({ ...tool, at: 10, turn: 'old' })
    await ledger.add({ ...tool, at: 20, turn: 'latest' })
    await ledger.add({ ...tool, at: 30, actor: 'external:b' })
    await ledger.add({ ...tool, at: 40, task: 'start', turn: 'named', taskSlot: 1 })
    expect((await open()).loose('external:a')).toEqual({ turn: 'latest', last: 20 })
  })

  it('totals a turn per currency, leaving out the other turns', async () => {
    const ledger = await open()
    void ledger.add(entry({ cost: [yuan(0.4)] }))
    void ledger.add(entry({ kind: 'llm', cost: [usd(0.01)] }))
    void ledger.add(entry({ kind: 'llm', cost: [usd(0.02)] }))
    void ledger.add(entry({ turn: 'other', cost: [yuan(1)] }))
    expect(ledger.turn('t').total).toEqual([yuan(0.4), usd(0.03)])
    await ledger.saved()
  })

  it.each([
    ['what calls to language models and tools cost outside runs', (l: Ledger) => l.outsideRuns(), [usd(0.03)]],
    ['what one actor spent', (l: Ledger) => l.spent('agent:a'), [yuan(0.4), usd(0.03)]],
    ['what one person spent outside runs', (l: Ledger) => l.outsideRuns('b'), [usd(0.02)]],
  ])('sums %s', async (_, read, expected) => {
    const ledger = await open()
    void ledger.add(entry({ cost: [yuan(0.4)] }))
    void ledger.add(entry({ kind: 'llm', cost: [usd(0.01)] }))
    void ledger.add(entry({ kind: 'tool', cost: [usd(0.02)], account: 'b' }))
    void ledger.add(entry({ actor: 'external:b', cost: [yuan(2)] }))
    expect(read(ledger)).toEqual(expected)
    await ledger.saved()
  })

  it('does not make the folder of a project that is gone again, and says the entry was not written', async () => {
    const ledger = await Ledger.open(join(dir, 'projects', 'a', 'agent', 'ledger.jsonl'), (message) => warned.push(message))
    await expect(ledger.add(entry({}))).rejects.toThrow('ENOENT')
    expect(await readdir(dir)).toEqual([])
  })

  it('drops the torn last line a crash left, so the next entry is read back whole', async () => {
    await mkdir(join(dir, 'agent'))
    await writeFile(file, `${JSON.stringify(entry({ cost: [yuan(1)] }))}\n{"at":2,"act`)
    const ledger = await open()
    await ledger.add(entry({ cost: [yuan(2)] }))
    expect((await open()).turn('t').total).toEqual([yuan(3)])
    expect(warned).toEqual([])
  })

  it('skips a line that is no entry, saying so', async () => {
    await mkdir(join(dir, 'agent'))
    await writeFile(file, `{"kind":"run"}\n${JSON.stringify(entry({ cost: [yuan(1)] }))}\n`)
    expect((await open()).turn('t').total).toEqual([yuan(1)])
    expect(warned).toEqual([expect.stringContaining('line 1')])
  })

  it('makes no folder in the project until an entry is added', async () => {
    await open()
    expect(await readdir(dir)).toEqual([])
  })
})
