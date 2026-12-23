import type { Session } from '@picreation/kernel/shared/api'
import type { FilmSource } from '@picreation/kernel/shared/timeline'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { Header } from '../chrome/Header'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { useFilm } from './project'
import { ProjectTools } from './ProjectTools'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const sea: FilmSource = { asset: `${'a'.repeat(64)}.png`, kind: 'image', name: '海面' }
vi.mock(import('./Library'), async (original) => ({
  ...(await original()),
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
    history: {},
    runs: [],
    downloads: { downloads: [] },
    contributions: { entries: [] },
    preferences: { keys: {}, budget: null },
    llmSpent: [],
    spent: [],
    saved: { state: 'saved' },
    principal: { scopes: ['view', 'edit'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ workspace: 'board', focusShot: 's3' })
  return store
}

it('使用 in 设定与素材 has the canvas show the card it adds, once the page holds it', async () => {
  const store = atShot()
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'added' } })
  const page = mount(<Header store={store} />)
  await page.click('设定与素材')
  await page.click('使用')
  const waits = store.state.showNode
  await page.settle(() => store.set({ rev: 1 }))
  expect(waits).toBeNull()
  expect(store.state).toMatchObject({ workspace: 'canvas', showNode: 'added' })
})

it('选片 has the canvas show the card asked for', async () => {
  const store = atShot()
  const Head = () => <ProjectTools store={store} editor={useFilm(store)} story={{ title: '潮汐来信', script: '', shots: [] }} />
  const page = mount(<Head />)
  await page.click('选片')
  await page.click('查看画布图')
  expect(store.state).toMatchObject({ workspace: 'canvas', showNode: 'held' })
})
