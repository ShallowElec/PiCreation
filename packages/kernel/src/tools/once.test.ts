import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { z } from 'zod'
import { replying } from '../fixtures/decided'
import { dispatching, unused, usd } from '../fixtures/dispatching'
import { LEDGER, Ledger } from '../ledger'
import { PluginApiError } from '../pluginApi'
import { Waits } from './consent'
import { beforeSpend, once } from './once'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-once-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const open = (root = dir) => Ledger.open(join(root, LEDGER), (warning) => expect.fail(warning))
const context = (ledger: Ledger): Parameters<typeof once>[0] => ({
  session: { ledger },
  actor: 'external:a',
  account: 'alice',
  turn: 'task',
  mode: 'auto',
  signal: new AbortController().signal,
  stands: () => true,
})

it('starts one spend for two simultaneous calls and keeps a lost answer from charging again after a restart', async () => {
  const ctx = context(await open())
  let starts = 0
  const start = async () => {
    starts++
    return { result: 'private-response' }
  }
  const key = 'private-once-key'
  const args = { prompt: 'private-prompt', model: 'private-model', apiKey: 'private-secret' }
  const both = await Promise.all([
    once(ctx, key, 'runOn', args, start),
    once(ctx, key, 'runOn', { model: args.model, prompt: args.prompt, apiKey: args.apiKey }, start),
  ])
  expect(both).toEqual([{ result: 'private-response' }, { alreadyStarted: true }])
  const ledger = await open()
  expect(await once(context(ledger), key, 'runOn', args, start)).toEqual({ alreadyStarted: true })
  expect(starts).toBe(1)
  expect(ledger.turn('task')).toEqual({ entries: [], total: [] })
  expect(await readFile(join(dir, LEDGER), 'utf8')).not.toContain('private-')
})

it('records the implicit task and its key before sending even when the platform never answers', async () => {
  const ctx = { ...context(await open()), loose: true as const }
  let starts = 0
  const retry = async () => {
    starts++
  }
  const sent = once(ctx, 'photo', 'run', {}, async () => {
    const commit = await beforeSpend(ctx)!()
    commit()
    const ledger = await open()
    const prior = ledger.loose(ctx.actor)
    expect(prior?.turn).toBe(ctx.turn)
    await once({ ...context(ledger), turn: prior!.turn, loose: true }, 'photo', 'run', {}, retry)
    throw new Error('Lost connection')
  })
  await expect(sent).rejects.toThrow('Lost connection')
  await once(context(await open()), 'photo', 'run', {}, retry)
  expect(starts).toBe(0)
})

it('gives simultaneous retries the same unanswered question instead of reporting that a spend started', async () => {
  const ledger = await open()
  const ask = new Waits({ text: 'Waiting for q1.' })
  let calls = 0
  const pay = () =>
    once(context(ledger), 'photo', 'run', {}, async () => {
      calls++
      throw ask
    })
  const both = await Promise.allSettled([pay(), pay()])
  expect(both).toEqual([
    { status: 'rejected', reason: ask },
    { status: 'rejected', reason: ask },
  ])
  expect(calls).toBe(1)
})

it('has no spend on disk while the price question is saved or after a plugin turned the refusal into its own error', async () => {
  const ctx = context(await open())
  const args = ['plugin.paint']
  const start = async () => {
    ctx.deferred = () => ({ text: 'Waiting for q1.' })
    const afterCrash = context(await open())
    const retry = once(afterCrash, 'photo', 'runPluginCommand', args, () => Promise.reject(new Error('Waiting')))
    await expect(retry).rejects.toThrow('Waiting')
    throw new Error('Plugin refused')
  }
  await expect(once(ctx, 'photo', 'runPluginCommand', args, start)).rejects.toThrow('Plugin refused')
  let starts = 0
  await once(context(await open()), 'photo', 'runPluginCommand', args, async () => ++starts)
  expect(starts).toBe(1)
})

it('retries a plugin command after its price question crosses the plugin boundary and spends just once', async () => {
  const { dispatcher, registry, session } = await dispatching(dir)
  try {
    let starts = 0
    registry.register({
      name: 'dub',
      title: '生成配音',
      description: 'Runs a billed plugin command.',
      effect: 'run',
      input: z.object({}),
      source: 'builtin',
      does: [],
      async run(_, ctx) {
        await once(ctx, 'voice', 'runPluginCommand', ['studio.dub'], async () => {
          try {
            await ctx.spend({
              kind: 'spend',
              title: '生成配音',
              estimate: async () => [usd(0.5)],
              spend: async () => {
                starts++
                return [usd(0.5)]
              },
            })
          } catch (error) {
            if (!(error instanceof Waits)) throw error
            throw new PluginApiError('refused', error.message)
          }
        })
        return { text: 'Done.' }
      },
    })
    const caller = { actor: 'external:a' as const, turn: 'dub', signal: new AbortController().signal, progress: unused }
    const call = () => dispatcher.call('dub', {}, caller, { audience: 'mcp', tier: 'run' })
    const [first, retry] = await Promise.all([call(), call()])
    expect(first.text).toContain('q1')
    expect(retry.text).toBe(first.text)
    expect(starts).toBe(0)
    const [question] = session.questions!.pending()
    await session.questions!.answer(question!.id, replying(question!.lines, true), { account: 'owner', admin: true })
    await call()
    await call()
    expect(starts).toBe(1)
    expect(session.ledger.turn('dub').total).toEqual([usd(0.5)])
  } finally {
    await session.close()
  }
})

it('never releases a spend that already began when a second price needs an answer', async () => {
  const ctx = context(await open())
  const later = new Waits({ text: 'Waiting for another price.' })
  const paid = once(ctx, 'voice', 'runPluginCommand', [], async () => {
    const commit = await beforeSpend(ctx)!()
    commit()
    ctx.deferred = () => later.answer
    throw later
  })
  await expect(paid).rejects.toBe(later)
  const retry = await once(context(await open()), 'voice', 'runPluginCommand', [], unused)
  expect(retry).toEqual({ alreadyStarted: true })
})

it('lets an unanswered price question be retried after a restart but not spent twice after the yes', async () => {
  const question = new Waits({ text: 'Waiting for q1.' })
  await expect(once(context(await open()), 'photo', 'run', {}, () => Promise.reject(question))).rejects.toBe(question)
  const ctx = context(await open())
  let starts = 0
  const pay = async () => ++starts
  await once(ctx, 'photo', 'run', {}, pay)
  await once(ctx, 'photo', 'run', {}, pay)
  expect(starts).toBe(1)
})

it('does not consume the key if the mode no longer permits starting the spend', async () => {
  const ctx = context(await open())
  let starts = 0
  const start = async () => ++starts
  await expect(once({ ...ctx, stands: () => false }, 'photo', 'runOn', {}, start)).rejects.toMatchObject({ code: 'refused' })
  expect(starts).toBe(0)
  await once(context(await open()), 'photo', 'runOn', {}, start)
  expect(starts).toBe(1)
})

it('rejects reuse for a different action or arguments but not by another actor or in another task', async () => {
  const ctx = context(await open())
  let starts = 0
  const pay = async () => ++starts
  await once(ctx, 'same', 'run', [1], pay)
  const next = context(await open())
  await expect(once(next, 'same', 'run', [2], pay)).rejects.toMatchObject({ code: 'invalid' })
  await expect(once(next, 'same', 'other', [1], pay)).rejects.toMatchObject({ code: 'invalid' })
  await once({ ...next, actor: 'external:b' }, 'same', 'run', [1], pay)
  await once({ ...next, turn: 'next' }, 'same', 'run', [1], pay)
  expect(starts).toBe(3)
})

it('sends nothing when the reservation cannot be saved and accepts a retry when the project returns', async () => {
  const root = join(dir, 'missing')
  const ctx = context(await open(root))
  let starts = 0
  const pay = async () => ++starts
  const denied = () => expect(once(ctx, 'photo', 'runOn', {}, pay)).rejects.toMatchObject({ code: 'ENOENT' })
  await Promise.all([denied(), denied()])
  expect(starts).toBe(0)
  await mkdir(root)
  await once(ctx, 'photo', 'runOn', {}, pay)
  await once(context(await open(root)), 'photo', 'runOn', {}, pay)
  expect(starts).toBe(1)
})
