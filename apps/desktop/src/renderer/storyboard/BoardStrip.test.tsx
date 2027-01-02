import { pictureClip } from '@picreation/kernel/shared/assemble'
import { filmEdit, readFilm } from '@picreation/kernel/shared/film'
import { shotRuns, storedCut } from '@picreation/kernel/shared/followCut'
import { NOTHING_OFFERED } from '@picreation/kernel/shared/image'
import { shotLength } from '@picreation/kernel/shared/shotLength'
import { cardOfShot } from '@picreation/kernel/shared/shots'
import { storyShot } from '@picreation/kernel/shared/shotTable'
import { emptyCut } from '@picreation/kernel/shared/timeline'
import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { openProject } from '../fakeProject'
import { finishPicture, saveFilm } from '../film/fakeFilm'
import { boardRows } from './boardRows'
import { BoardStrip } from './BoardStrip'
import { shotRefStatus } from './shotPresentation'
import { StoryEditor } from './StoryEditor'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const asset = `${'a'.repeat(64)}.png`
const grip = '调整镜头 3B 时长'
const down = { pointerId: 1, button: 0, clientX: 100 }
const right = { pointerId: 1, clientX: 125 }

/** The cut shortened 3B to three seconds, split the second shot, and left the last one out. */
function projectOf(session?: object) {
  const project = openProject([saveFilm, finishPicture], undefined, session)
  const { store, others } = project
  const shots = [
    storyShot('pier', { action: '渡轮离岸', number: '3B', duration: '5s' }),
    storyShot('rain', { action: '雨停了' }),
    storyShot('light', { action: '灯亮起', duration: '0.5s' }),
  ]
  const trim = (seconds: number) => {
    const { nodes } = store.state.doc
    const { film } = readFilm(nodes)
    const cut = emptyCut('cut-1')
    const clips = ['pier', 'rain', 'rain'].map((shotId, i) => ({
      ...pictureClip(`k${i}`, cut.fps),
      shotId,
      frames: (i ? 1 : seconds) * cut.fps,
    }))
    const episode = { ...film.episodes[0]!, story: { title: '', script: '', shots }, cuts: [storedCut({ ...cut, clips })] }
    others('film.save', filmEdit(film, { ...film, episodes: [episode] }, nodes, 1))
  }
  const board = () => {
    const { doc } = store.state
    const { rows } = boardRows({
      plan: readFilm(doc.nodes).film.episodes[0]!.story,
      filter: 'all',
      detailShotId: 'pier',
      linked: (id) => cardOfShot(doc, id),
      refOf: (shot) => shotRefStatus(shot, new Set()),
      lengthOf: (shot) => ({ ...shotLength(doc, shot, NOTHING_OFFERED), ...shotRuns(doc, shot, NOTHING_OFFERED) }),
    })
    return { rows, doc }
  }
  trim(3)
  others('picture.finish', { asset, shotId: 'pier' })
  return { ...project, board, trim }
}

function open(editable = true) {
  const { board, trim, others } = projectOf()
  const props = { ...board(), selected: 'pier', editable, onSelect: vi.fn(), onSetLength: vi.fn() }
  const page = mount(<BoardStrip {...props} />)
  const edge = (label = grip) => page.tagged('span').find((node) => node['aria-label'] === label)!
  return { page, props, edge, trim, board, others }
}

it('shows the card and actual running time, and brings the chosen shot into view without taking the keys', async () => {
  const { page, props } = open()
  expect(page.tagged('img').map((img) => img.src)).toEqual([expect.stringMatching(`^thumbs/\\d+/${asset}`)])
  expect(page.text()).toContain('3B')
  expect(page.text()).toContain('3s')
  await page.click('切换到镜头 2')
  expect(props.onSelect).toHaveBeenCalledExactlyOnceWith('rain')
  page.show(<BoardStrip {...props} selected="rain" />)
  expect(page.scrolled().map(({ attrs }) => attrs['aria-label'])).toContain('切换到镜头 2')
  expect(page.tagged('button').map((node) => node['aria-pressed'])).toEqual([false, true, false])
  expect(page.focused()).toBeUndefined()
})

it('moves keyboard focus with the shot and keeps the duration keys separate from navigation', async () => {
  const { page, props } = open()
  await page.fire('keydown', '切换到镜头 3B', { key: 'ArrowRight' })
  expect(props.onSelect).toHaveBeenCalledExactlyOnceWith('rain')
  page.show(<BoardStrip {...props} selected="rain" />)
  expect(page.focused()).toBe('切换到镜头 2')
  await page.key('ArrowLeft')
  expect(props.onSelect).toHaveBeenLastCalledWith('pier')
  page.show(<BoardStrip {...props} />)
  await page.fire('keydown', grip, { key: 'ArrowLeft' })
  expect(props.onSetLength).toHaveBeenCalledExactlyOnceWith('pier', '2.5s')
  expect(props.onSelect).toHaveBeenCalledTimes(2)
})

it('previews half seconds and submits just the release position once, even after another pointer intervenes', async () => {
  const { page, props, edge } = open()
  await page.fire('pointerdown', grip, down)
  await page.fire('pointermove', grip, right)
  expect(edge()['aria-valuetext']).toBe('3.5s')
  await page.fire('pointermove', grip, { pointerId: 1, clientX: -400 })
  expect(edge()['aria-valuetext']).toBe('0.5s')
  await page.fire('pointerup', grip, { pointerId: 2, clientX: 0 })
  expect(props.onSetLength).not.toHaveBeenCalled()
  await page.fire('pointerup', grip, right)
  await page.fire('lostpointercapture', grip, right)
  await page.fire('pointerup', grip, right)
  expect(props.onSetLength).toHaveBeenCalledExactlyOnceWith('pier', '3.5s')
})

it.each(['pointercancel', 'lostpointercapture', 'focusout', 'window blur', 'Escape', 'back at the start'])(
  'discards a preview without writing a length on %s',
  async (why) => {
    const { page, props, edge } = open()
    await page.fire('pointerdown', grip, down)
    await page.fire('pointermove', grip, right)
    expect(edge()['aria-valuetext']).toBe('3.5s')
    if (why === 'Escape') await page.key('Escape')
    else if (why === 'window blur') await page.settle(() => window.dispatchEvent(new Event('blur')))
    else if (why === 'back at the start') await page.fire('pointerup', grip, down)
    else await page.fire(why, grip, right)
    expect(edge()['aria-valuetext']).toBe('3s')
    await page.fire('pointerup', grip, right)
    expect(props.onSetLength).not.toHaveBeenCalled()
  },
)

it('keeps a drag live while another shot gets its picture', async () => {
  const { page, props, others, board } = open()
  await page.fire('pointerdown', grip, down)
  await page.fire('pointermove', grip, right)
  others('picture.finish', { shotId: 'rain', asset: `${'b'.repeat(64)}.png` })
  page.show(<BoardStrip {...props} {...board()} />)
  await page.fire('pointerup', grip, right)
  expect(props.onSetLength).toHaveBeenCalledExactlyOnceWith('pier', '3.5s')
})

it.each(['another episode', 'a new selection', 'lost edit access', 'a new cut'])(
  'does not apply an old gesture after %s, even when the original shot comes back',
  async (why) => {
    const { page, props, trim, board } = open()
    await page.fire('pointerdown', grip, down)
    await page.fire('pointermove', grip, right)
    if (why === 'another episode') page.show(<BoardStrip {...props} rows={props.rows.slice(1)} selected="rain" />)
    if (why === 'a new selection') page.show(<BoardStrip {...props} selected="light" />)
    if (why === 'lost edit access') page.show(<BoardStrip {...props} editable={false} />)
    if (why === 'a new cut') {
      trim(6)
      page.show(<BoardStrip {...props} {...board()} />)
    }
    page.show(<BoardStrip {...props} />)
    await page.fire('pointerup', grip, right)
    expect(props.onSetLength).not.toHaveBeenCalled()
  },
)

it.each([
  { why: 'several clips', editable: true, label: '调整镜头 2 时长', reason: '剪辑中有 2 个片段，请在剪辑中调整' },
  { why: 'view access only', editable: false, label: grip, reason: '仅查看：无法调整镜头时长' },
])('explains and blocks pointer and keyboard edits with $why', async ({ editable, label, reason }) => {
  const { page, props, edge } = open(editable)
  expect(edge(label)['aria-description']).toBe(reason)
  await page.fire('pointerdown', label, down)
  await page.fire('pointerup', label, right)
  await page.fire('keydown', label, { key: 'ArrowUp' })
  expect(props.onSetLength).not.toHaveBeenCalled()
})

it('does not pin a short automatic shot to a new duration when already at the minimum', async () => {
  const { page, props } = open()
  await page.fire('keydown', '调整镜头 3 时长', { key: 'ArrowDown' })
  expect(props.onSetLength).not.toHaveBeenCalled()
  await page.fire('keydown', '调整镜头 3 时长', { key: 'ArrowUp' })
  expect(props.onSetLength).toHaveBeenCalledExactlyOnceWith('light', '1s')
})

/** Use the actual storyboard writer and project history, including the cut where it has already been edited. */
async function single(focusShot: string) {
  vi.useFakeTimers()
  const project = projectOf({
    principal: { id: 'owner', kind: 'owner', scopes: ['view', 'edit'] },
    project: { name: '渡轮', dir: '/projects/ferry' },
    backend: { ...NOTHING_OFFERED, runsOn: {} },
    settings: { model: '', tier: '', width: 1344, height: 768, count: 1, samplerDefaults: {}, vramReserveBytes: 0 },
    preferences: { keys: {}, remoteMachines: false, budget: null },
    plugins: { plugins: [] },
    contributions: { entries: [] },
    models: { models: [], folders: [] },
    envs: [],
    llmSpent: [],
    spent: [],
  })
  const { store } = project
  store.set({ workspace: 'board', focusShot })
  const page = mount(<StoryEditor store={store} mode="board" />)
  await page.click('单镜')
  const seconds = () => project.board().rows.find(({ shot }) => shot.id === focusShot)!.length.seconds
  return { ...project, page, seconds }
}

it.each([
  { where: 'in a cut', id: 'pier', label: grip, start: 3 },
  { where: 'only on the storyboard', id: 'light', label: '调整镜头 3 时长', start: 0.5 },
])('undoes two queued trims $where separately from one another and from typing', async ({ id, label, start }) => {
  const { page, seconds, disconnect, connect, pass, undoTheirs, saves } = await single(id)
  const words = page.valueOf('画面')
  await page.type('画面', `${words}。`)
  await page.type('画面', `${words}。夜`)
  expect(saves).not.toHaveBeenCalled()
  disconnect()
  for (let i = 0; i < 2; i++) {
    await page.fire('pointerdown', label, down)
    await page.fire('pointerup', label, right)
  }
  connect()
  await pass()
  expect(seconds()).toBe(start + 1)
  undoTheirs('user')
  expect(seconds()).toBe(start + 0.5)
  undoTheirs('user')
  expect(seconds()).toBe(start)
  expect(page.valueOf('画面')).toBe(`${words}。夜`)
  undoTheirs('user')
  expect(page.valueOf('画面')).toBe(words)
})

it('keeps the second drag live when the project acknowledges the first one under the pointer', async () => {
  const { page, seconds, hold, pass, undoTheirs } = await single('pier')
  const acknowledge = hold()
  await page.fire('pointerdown', grip, down)
  await page.fire('pointerup', grip, right)
  await page.fire('pointerdown', grip, down)
  await page.fire('pointermove', grip, right)
  await acknowledge()
  expect(seconds()).toBe(3.5)
  await page.fire('pointerup', grip, right)
  await pass()
  expect(seconds()).toBe(4)
  undoTheirs('user')
  expect(seconds()).toBe(3.5)
})
