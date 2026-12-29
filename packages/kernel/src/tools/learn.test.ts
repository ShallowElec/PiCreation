import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { AgentLearning } from '../agentLearning'
import { decided } from '../fixtures/decided'
import { dispatching, unused } from '../fixtures/dispatching'
import { agent } from '../mcp/testing'
import type { AgentQuestion } from '../shared/question'
import type { Scope } from './dispatcher'
import { learn } from './learn'
import { readSkill } from './readSkill'
import type { CallerContext } from './registry'

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-learn-tools-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const { session, registry, dispatcher } = await dispatching(join(dir, 'project'))
  onTestFinished(() => session.close())
  registry.register(learn)
  registry.register(readSkill({ pages: async () => [], file: unused }))
  const store = new AgentLearning(join(dir, 'data'))
  const page = { client: 'tab' }
  const learning: NonNullable<CallerContext['learning']> = {
    state: await store.change(session, page, 0, { op: 'enable', enabled: true }, 'user'),
    async save(item, id) {
      const change = { op: 'save' as const, item, ...(id && { id }) }
      learning.state = await store.change(session, page, learning.state.revision, change, 'agent')
      return learning.state
    },
  }
  const caller: CallerContext = {
    ...page,
    actor: 'agent:builtin',
    turn: 't1',
    signal: new AbortController().signal,
    progress: unused,
    learning,
  }
  const call = (name: string, args: unknown, scope: Partial<Scope> = {}) =>
    dispatcher.call(name, args, caller, { audience: 'builtin', tier: 'edit', ...scope })
  return { session, caller, learning, call, store, page }
}

const skill = { kind: 'skill', name: '雨景', description: '画细雨时', text: '先润湿画纸' } as const

it('saves and revises a private skill under the current approval mode without exposing it in activity or review', async () => {
  const { session, call, learning } = await setup()
  const saved = await call('learn', { item: skill })
  expect(saved.isError).not.toBe(true)
  const { id } = learning.state.entries[0]!
  const item = { ...skill, text: '先画远景\n再画雨丝' }
  const questions: AgentQuestion[] = []
  const updated = await decided(session, () => call('learn', { item, id }, { mode: 'review' }), true, questions)
  expect(updated.isError).not.toBe(true)
  expect(questions[0]?.lines[0]?.gives).toEqual([
    { title: '学习内容', value: '••••' },
    { title: '原条目', value: '••••' },
  ])
  expect(learning.state.entries).toEqual([expect.objectContaining({ ...item, id })])
  expect((await call('read_skill', { name: 'private:雨景' })).text).toContain(item.text)
  expect((await call('learn', { item, [skill.text]: true })).isError).toBe(true)
  const visible = JSON.stringify([saved, updated, questions, session.activity!.list(20).entries])
  expect(visible).not.toMatch(/雨景|细雨|画纸|远景|雨丝/)
  expect(visible).not.toContain(id)
})

it('rejects writes without an enabled built-in edit context or when the person maintains the entry', async () => {
  const { session, call, caller, learning, store, page } = await setup()
  const item = { kind: 'memory', text: '偏好竖幅' } as const
  for (const scope of [{ tier: 'read' }, { audience: 'mcp' }, { principal: agent(['view', 'edit']) }] as const)
    expect((await call('learn', { item }, scope)).isError).toBe(true)
  learning.state = await store.change(session, page, learning.state.revision, { op: 'save', item }, 'user')
  const id = learning.state.entries[0]!.id
  expect((await call('learn', { id, item: { ...item, text: '横幅' } }, { mode: 'review' })).isError).toBe(true)
  expect(session.questions!.pending()).toEqual([])
  learning.state = { ...learning.state, enabled: false }
  expect((await call('learn', { item: skill })).isError).toBe(true)
  delete caller.learning
  expect((await call('learn', { item: skill })).isError).toBe(true)
  expect((await store.read(session, page)).entries).toEqual([expect.objectContaining({ ...item, source: 'user' })])
})
