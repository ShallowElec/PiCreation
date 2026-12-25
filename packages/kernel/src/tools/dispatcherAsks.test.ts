import type { Actor } from '@picreation/core'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { keepAnswers } from '../questions'
import { replying } from '../fixtures/decided'
import type { Scope } from './dispatcher'
import type { Session } from '../session'
import type { AgentMode } from '../shared/agentMode'
import type { AgentQuestion } from '../shared/question'
import { checkQuestion } from './questions'
import { asked } from './asked'
import { dispatching, usd } from '../fixtures/dispatching'

let dir: string
let session: Session
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-tools-'))
})
afterEach(async () => {
  await session.close()
  await rm(dir, { recursive: true, force: true })
})

const setup = async (...given: Parameters<typeof dispatching> extends [string, ...infer Rest] ? Rest : never) => {
  const made = await dispatching(dir, ...given)
  session = made.session
  return made
}

describe('what the dispatcher asks the person of a call', () => {
  it('in 全部审核, asks about harmless changes of a task in one question, and about a deletion by itself', async () => {
    const { registry, dispatcher } = await setup()
    const codex = { actor: 'external:codex' as Actor, turn: 't1', signal: new AbortController().signal, progress: () => undefined }
    const call = (name: string, args: object) => dispatcher.call(name, args, codex, { audience: 'mcp', tier: 'run', mode: 'review' })
    registry.register({
      ...{ name: 'write', title: '修改文本', description: '', effect: 'edit', source: 'builtin', does: ['node.setParams'] },
      input: z.object({
        words: asked('文字', z.string()),
        word: z.string().meta({ writeOnly: true }).optional(),
        passphrase: z.string().optional(),
      }),
      run: () => Promise.resolve({ text: 'written' }),
    })
    await call('look', {})
    await call('write', { words: '夜景' })
    await call('remove', { items: ['p1'] })
    await call('write', { words: '长'.repeat(200), word: 'sesame', passphrase: 'mustard' })
    const questions = session
      .questions!.pending()
      .map(({ lines }) => lines.map((l) => [l.title, l.objects.map((o) => o.name), l.gives, l.irreversible]))
    expect(questions).toEqual([
      [
        ['修改文本', [], [{ title: '文字', value: '夜景' }], false],
        [
          '修改文本',
          [],
          [
            { title: '文字', value: `${'长'.repeat(120)}…（共 200 字）` },
            { title: 'word', value: '••••' },
            { title: 'passphrase', value: '••••' },
          ],
          false,
        ],
      ],
      [['删除图片', ['灯塔'], [{ title: 'items', value: '「灯塔」' }], true]],
    ])
  })

  it('writes neither a secret of a call nor its bare hash down, and asks about another secret as another call', async () => {
    const { registry, dispatcher } = await setup()
    registry.register({
      ...{ name: 'log_in', title: '登录', description: '', effect: 'edit', source: 'builtin', does: ['saveCredential'] },
      input: z.object({ site: z.string(), key: z.string().meta({ writeOnly: true }), password: z.string().optional() }),
      run: () => Promise.resolve({ text: 'done' }),
    })
    const codex = { actor: 'external:codex' as Actor, signal: new AbortController().signal, progress: () => undefined }
    for (const [site, key, password] of [
      ['a.test', 'sesame', 'poppy'],
      ['a.test', 'mustard', 'poppy'],
      ['b.test', 'sesame', 'poppy'],
    ])
      await dispatcher.call('log_in', { site, key, password }, codex, { audience: 'mcp', tier: 'run' })
    expect(session.questions!.pending()).toHaveLength(3)
    const kept = await readFile(join(dir, 'questions.json'), 'utf8')
    expect(kept).not.toMatch(/sesame|mustard|poppy/)
    expect(kept).not.toContain(createHash('sha256').update(JSON.stringify('sesame')).digest('hex'))
  })

  it('asks in the name of the external agent, so of several the person knows which', async () => {
    const { registry, dispatcher } = await setup()
    registry.register({
      name: 'burn',
      title: '烧掉',
      description: 'Burns.',
      effect: 'destructive',
      input: z.object({}),
      source: 'builtin',
      does: [],
      run: () => Promise.resolve({ text: 'gone' }),
    })
    const codex = { actor: 'external:codex' as Actor, name: 'Codex', signal: new AbortController().signal, progress: () => undefined }
    await dispatcher.call('burn', {}, codex, { audience: 'mcp', tier: 'run' })
    expect(session.questions!.pending()).toMatchObject([{ agent: 'Codex', lines: [{ title: '烧掉', irreversible: true }] }])
  })

  it('ends the call of an agent a person stops, and refuses its next with a sentence it can pass on', async () => {
    const { registry, dispatcher, live, ran } = await setup()
    registry.register({
      name: 'wait',
      title: '等待',
      description: 'Waits.',
      effect: 'read',
      input: z.object({}),
      source: 'builtin',
      does: [],
      run: (_args, ctx) => new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('aborted')))),
    })
    const codex = { actor: 'external:codex' as Actor, name: 'Codex', signal: new AbortController().signal, progress: () => undefined }
    const call = (name: string) => dispatcher.call(name, {}, codex, { audience: 'mcp', tier: 'run' })
    const waiting = call('wait')
    void live.stop('external:codex', { actor: 'user' })
    expect(await waiting).toMatchObject({ isError: true, text: expect.stringContaining('用户停止了你在这里的工作，等用户点「继续」') })
    ran.length = 0
    expect(await call('look')).toMatchObject({ isError: true, text: expect.stringContaining('用户停止了你在这里的工作，等用户点「继续」') })
    expect(ran).toEqual([])
    expect(session.activity!.list(1).entries[0]).toMatchObject({ outcome: 'refused', reason: '用户停止了这个 Agent' })
    void live.resume('external:codex', { actor: 'user' })
    expect(await call('look')).not.toHaveProperty('isError')
  })

  /** An external agent with a tool that needs a yes, and the tools that tell it what became of that. */
  async function codexAsking() {
    const { registry, dispatcher, live, ran } = await setup()
    registry.register({
      name: 'burn',
      title: '烧掉',
      description: 'Burns.',
      effect: 'destructive',
      input: z.object({}),
      source: 'builtin',
      does: [],
      run: async () => (ran.push('burn'), { text: 'gone' }),
    })
    registry.register(checkQuestion)
    const codex = { actor: 'external:codex' as Actor, name: 'Codex', signal: new AbortController().signal, progress: () => undefined }
    const call = async (name: string, args: object = {}) =>
      (await dispatcher.call(name, args, codex, { audience: 'mcp', tier: 'run' })).text.split('\n')[0]
    const answer = async (yes: boolean) => {
      const [{ id, account, lines }] = session.questions!.pending() as [AgentQuestion]
      await session.questions!.answer(id, replying(lines, yes), { account, admin: true })
    }
    return { call, answer, live, ran }
  }
  const WAITS = (q: string) => `Not done yet: it waits for the person to say yes (${q}: 烧掉).`

  it('asks about another call of a tool that spends on no card beside the no to the one before, whatever its agent may spend', async () => {
    const { registry, dispatcher } = await setup()
    registry.register({
      ...{ name: 'enlarge', title: '放大', description: '', effect: 'run', source: 'builtin', does: [] },
      input: z.object({ size: z.number() }),
      async run(_args, ctx) {
        await ctx.spend({ kind: 'spend', title: '放大', estimate: async () => [usd(1)], spend: async () => [usd(1)] })
        return { text: 'done' }
      },
    })
    const codex = { actor: 'external:codex' as Actor, turn: 't1', signal: new AbortController().signal, progress: () => undefined }
    const enlarge = (size: number, more: Partial<Scope> = {}) =>
      dispatcher.call('enlarge', { size }, codex, { audience: 'mcp', tier: 'run', ...more })
    await enlarge(9)
    const [{ id, account, lines }] = session.questions!.pending() as [AgentQuestion]
    await session.questions!.answer(id, replying(lines, false), { account, admin: true })
    expect((await enlarge(9)).text).toContain('The person said no to q1')
    expect(session.questions!.pending()).toEqual([])
    const allowance = { cap: usd(9), used: () => [] }
    expect((await enlarge(1, { allowance })).text).toContain('it waits for the person to say yes')
    const said = (size: string) => [expect.objectContaining({ value: size })]
    expect(session.questions!.pending()).toMatchObject([{ lines: [{ gives: said('1'), refused: { gives: said('9') } }] }])
  })

  it('takes back what a stopped agent asked, which 继续 does not bring back, and asks anew when it calls again', async () => {
    const { call, answer, live, ran } = await codexAsking()
    expect(await call('burn')).toBe(WAITS('q1'))
    await answer(true)
    await live.stop('external:codex', { actor: 'user' })
    await live.resume('external:codex', { actor: 'user' })
    expect(session.questions!.pending()).toEqual([])
    expect(await call('check_question', { question: 'q1' })).toContain('q1 is over')
    expect(await call('burn')).toBe(WAITS('q2'))
    expect(ran).toEqual([])
  })

  it('holds a no past 停止 and 继续, whichever the agent was told first', async () => {
    const { call, answer, live, ran } = await codexAsking()
    await call('burn')
    await answer(false)
    await live.stop('external:codex', { actor: 'user' })
    await live.resume('external:codex', { actor: 'user' })
    await call('burn')
    expect([session.questions!.pending(), ran]).toEqual([[], []])
  })

  it.each<[AgentMode, AgentMode, number]>([
    ['bypass', 'review', 1],
    ['bypass', 'auto', 1],
    ['auto', 'bypass', 0],
  ])('goes by the mode the person set while the call went on: from %s to %s', async (from, to, asks) => {
    const { registry, live, started, a, dispatcher } = await setup()
    registry.register({
      ...{ name: 'slow', title: '生成', description: '', effect: 'run', source: 'builtin', does: [] },
      input: z.object({}),
      async run(_args, ctx) {
        live.modeSet('agent:owner', { is: to })
        await ctx.spend({ kind: 'generate', nodes: [a] })
        return { text: 'started' }
      },
    })
    const caller = { actor: 'agent:a' as Actor, turn: 't1', signal: new AbortController().signal, progress: () => undefined }
    await dispatcher.call('slow', {}, caller, {
      audience: 'builtin',
      tier: 'run',
      mode: from,
      allowance: { cap: usd(0.1), used: () => [] },
    })
    expect([session.questions!.pending().length, started.length]).toEqual([asks, 1 - asks])
  })

  it('tells an agent that does not look what the person answered with its next call, once', async () => {
    const { call, answer } = await codexAsking()
    await call('burn')
    await answer(true)
    expect(await call('look')).toBe('The person said yes to q1 (烧掉): make that same call again now, it will go through once.')
    expect(await call('look')).toBe('p1 p2')
  })

  it.each([
    [true, 'unanswered', '已允许'],
    [false, 'declined', '不允许'],
  ])('has the activity of a call that waited say what the person answered (%s)', async (yes, outcome, reason) => {
    const { call, answer } = await codexAsking()
    await call('burn')
    const waiting = session.activity!.list(1).entries[0]!
    expect(waiting).toMatchObject({ outcome: 'unanswered', reason: '等待决定' })
    keepAnswers(session.questions!, session.activity!)
    await answer(yes)
    expect(session.activity!.list(1).entries[0]).toMatchObject({ id: waiting.id, outcome, reason })
  })
})
