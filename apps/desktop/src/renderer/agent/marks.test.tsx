import { changesOf } from '@picreation/kernel/testing'
import { emptyCut } from '@picreation/kernel/shared/timeline'
import type { Session } from '@picreation/kernel/shared/api'
import { IMAGE } from '@picreation/kernel/shared/image'
import type { AgentAtWork } from '@picreation/kernel/shared/live'
import { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { AgentMark } from './AgentMark'
import { FADE_MS, filmPiece, LINGER_MS } from './marks'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

const codex = (step: object, more: object = {}) =>
  ({
    id: 'external:codex',
    actor: 'external:codex',
    name: 'Codex',
    colour: 0,
    runs: 0,
    step: { id: '1', title: '移动', at: 'canvas', ...step },
    ...more,
  }) as AgentAtWork
const at = (id: string, more: object = {}) => ({ target: { id, name: id }, ...more })

function page(agents: AgentAtWork[] = []) {
  const session = { document: { nodes: {}, edges: {} }, runs: [], preferences: { keys: {} }, principal: { scopes: ['view'] }, agents }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const drawn: Record<string, number> = {}
  /** A card, which says each time it is drawn itself. */
  const Card = ({ id }: { id: string }) => {
    drawn[id] = (drawn[id] ?? 0) + 1
    return (
      <p>
        {id}
        <AgentMark store={store} place={id} />
      </p>
    )
  }
  const shown = mount(['a', 'b', filmPiece('s1')].map((id) => <Card key={id} id={id} />))
  return { ...shown, store, drawn, say: (...list: AgentAtWork[]) => act(() => store.set({ agents: list })) }
}

it('marks the one card an agent is at with its name and what it does, and moves with it without drawing a card again', () => {
  const { text, say, drawn } = page()
  say(codex(at('a', { more: 2 })))
  expect(text()).toBe('aCodex 移动3bfilm:s1')
  say(codex(at('b', { id: '2' })))
  expect(text()).toBe('abCodex 移动film:s1')
  expect(drawn).toEqual({ a: 1, b: 1, [filmPiece('s1')]: 1 })
})

it('keeps the mark a while after a call too quick to see, and once gone it does not come back', () => {
  const { text, say } = page()
  const over = () => say(codex(at('a', { over: true })))
  over()
  act(() => void vi.advanceTimersByTime(LINGER_MS - 1))
  expect(text()).toContain('Codex')
  act(() => void vi.advanceTimersByTime(1 + FADE_MS))
  expect(text()).not.toContain('Codex')
  over()
  expect(text()).not.toContain('Codex')
})

it('lets the mark of a finished picture go when the call it came from is all there is to tell again', () => {
  const { text, say } = page()
  const call = codex(at('a', { over: true }))
  say(call)
  say(codex(at('b', { id: 'run:b', title: '正在生成' })))
  expect(text()).toContain('正在生成')
  say(codex(at('a', { over: true })))
  act(() => void vi.advanceTimersByTime(LINGER_MS + FADE_MS))
  expect(text()).not.toContain('Codex')
})

it('shows no mark of a call that was over before the page was opened', () => {
  expect(page([codex(at('a', { over: true }))]).text()).not.toContain('Codex')
})

it('marks a shot by its own id, whichever episode its record is of', () => {
  const { text, say } = page()
  say(codex(at('shot/e1/s1')))
  expect(text()).toBe('abfilm:s1Codex 移动')
})

it('marks the caption the kernel changed inside a cut, not the entire cut', () => {
  const { id: _cut, ...fields } = emptyCut('cut-1')
  const id = 'cut/episode-1/cut-1'
  const before = { id, type: 'cut', position: { x: 0, y: 0 }, params: { ...fields, created: 0 } }
  const after = { ...before, params: { ...before.params, captions: [{ id: 's1', text: '下雨了。', start: 0, frames: 12 }] } }
  const entry = changesOf([{ table: 'nodes', id, before, after }], { nodes: { [id]: after }, edges: {} }, (text) => text)
  const { text, say } = page()
  say(codex({ at: 'film', target: entry.targets![0], title: '编辑字幕' }))
  expect(text()).toBe('abfilm:s1Codex 编辑字幕')
})

it('marks the shot too that a card is for, where the storyboard shows it', () => {
  const { text, say, store } = page()
  const params = { name: 'a', recipe: null, results: [], current: 0, size: 320, shotId: 's1' }
  act(() => store.set({ doc: { nodes: { a: { id: 'a', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} } }))
  say(codex(at('a')))
  expect(text()).toBe('aCodex 移动bfilm:s1Codex 移动')
})

it.each([
  ['waits for an answer', {}, { waiting: 'q' }, 'Codex 等你回答'],
  ['has a picture that waits for its turn', { id: 'run:a', title: '排队中' }, {}, 'Codex 排队中'],
  ["is another person's", {}, { person: '小林' }, '小林的 Codex 移动'],
])('says on the mark that the agent %s', (_, step, more, words) => {
  const { text, say } = page()
  say(codex(at('a', step), more))
  expect(text()).toContain(words)
})

it('shows the agent that came last where two are at one card, and the other once it has left', () => {
  const { text, say } = page()
  const claude = (id: string) => ({ ...codex(at(id)), id: 'external:c', actor: 'external:c', name: 'Claude Code' }) as AgentAtWork
  say(codex(at('a')))
  say(codex(at('a')), claude('a'))
  expect(text()).toBe('aClaude Code 移动bfilm:s1')
  say(codex(at('a')), claude('b'))
  expect(text()).toBe('aCodex 移动bClaude Code 移动film:s1')
})
