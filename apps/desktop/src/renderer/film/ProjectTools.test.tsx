import type { Session } from '@picreation/kernel/shared/api'
import type { FilmSource } from '@picreation/kernel/shared/timeline'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import type { FilmEditor } from './project'
import { ProjectTools, SaveProblem } from './ProjectTools'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const sea: FilmSource = { asset: `${'a'.repeat(64)}.png`, kind: 'image', name: '海面' }
vi.mock('./Library', () => ({
  Library: ({ onUse }: { onUse(source: FilmSource): void }) => <button onClick={() => onUse(sea)}>使用</button>,
}))
vi.mock('./ShotPanel', () => ({
  ShotPanel: ({ onCanvas }: { onCanvas(id: string): void }) => <button onClick={() => onCanvas('held')}>查看画布图</button>,
}))

/** The store of a page open at shot s3 of 分镜. */
function atShot() {
  const session = {
    project: { name: '潮汐来信', dir: '/projects/tide' },
    document: { nodes: {}, edges: {} },
    rev: 0,
    runs: [],
    principal: { scopes: ['view', 'edit'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ workspace: 'board', focusShot: 's3' })
  return store
}

it('使用 has the canvas show the card it adds, once the page holds it, and not the shot the page was at', async () => {
  const store = atShot()
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'added' } })
  const page = mount(<ProjectTools store={store} />)
  await page.click('设定与素材')
  await page.click('使用')
  const waits = store.state.showNode
  await page.settle(() => store.set({ rev: 1 }))
  expect(waits).toBeNull()
  expect(store.state).toMatchObject({ workspace: 'canvas', showNode: 'added', focusShot: null })
})

it('选片 has the canvas show the card asked for, and not the shot the page was at', async () => {
  const store = atShot()
  const page = mount(<ProjectTools store={store} story={{ title: '潮汐来信', script: '', shots: [] }} />)
  await page.click('选片')
  await page.click('查看画布图')
  expect(store.state).toMatchObject({ workspace: 'canvas', showNode: 'held', focusShot: null })
})

/** What the page shows of an editor whose edits are held up at `fields` of the script; `answer` hears what is chosen. */
function heldUp(...fields: string[]) {
  const asked = fields.map((field) => {
    const values = { base: '', mine: `我写的${field}`, theirs: `别人的${field}` }
    return { id: 'story/episode-1', clash: { path: [field], field, ...values } }
  })
  const answer = vi.fn()
  const editor = { error: '两边都改了', status: 'conflict', nodes: {}, asked, answer } as unknown as FilmEditor
  return { asked, answer, page: mount(<SaveProblem editor={editor} />) }
}

it('shows what each has where both changed the same, and takes the one that is clicked', async () => {
  const { asked, answer, page } = heldUp('title', 'script')
  expect(page.text()).toContain('场景名称我的我写的title对方的别人的title')
  await page.click('我的我写的script')
  await page.click('对方的别人的title')
  expect(answer.mock.calls).toEqual([
    ['mine', [asked[1]]],
    ['theirs', [asked[0]]],
  ])
})

it.each([
  ['全部用我的', 'mine'],
  ['全部用对方的', 'theirs'],
])('%s answers all at once, and is there only where there are several', async (all, whose) => {
  const { asked, answer, page } = heldUp('title', 'script')
  await page.click(all)
  expect(answer.mock.calls).toEqual([[whose, asked]])
  expect(heldUp('title').page.said()).toEqual(['我的我写的title', '对方的别人的title'])
})
