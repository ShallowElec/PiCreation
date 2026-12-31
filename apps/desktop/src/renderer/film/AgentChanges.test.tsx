import type { AgentTurn, Receipt } from '@picreation/kernel/shared/agent'
import { cutChanges } from '@picreation/kernel/shared/cutChanges'
import type { CutDesk, CutVisit } from '@picreation/kernel/shared/cutDesk'
import { emptyEpisode, filmEdit, filmPlace, readFilm } from '@picreation/kernel/shared/film'
import { followCut, storedCut } from '@picreation/kernel/shared/followCut'
import { defaultPreferences } from '@picreation/kernel/shared/prefs'
import { emptyShot } from '@picreation/kernel/shared/shotTable'
import { emptyCut, type Cut } from '@picreation/kernel/shared/timeline'
import { afterEach, expect, it, vi } from 'vitest'
import { api, client } from '../bridge'
import { mount } from '../fakeDom'
import { rename } from '../actions'
import { openProject, setParams } from '../fakeProject'
import { makePicture } from './assemble'
import { finishPicture } from './fakeFilm'
import { FilmWorkspace } from './FilmWorkspace'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
afterEach(() => vi.restoreAllMocks())

const before: Cut = {
  ...emptyCut('cut', '初剪'),
  clips: ['灯塔', '渡轮'].map((name, i) => ({
    ...makePicture(24, { name, asset: `${i.toString().repeat(64)}.png`, kind: 'image' }),
    id: `clip-${i}`,
    frames: 24,
  })),
}
const after: Cut = {
  ...before,
  clips: [
    { ...before.clips[0]!, volume: 0.5 },
    { ...before.clips[1]!, frames: 36 },
  ],
}
const groups = cutChanges(before, after)
const visit: CutVisit = {
  id: 'edit',
  episodeId: 'episode',
  cutId: 'cut',
  name: '初剪',
  title: '调整开场',
  reason: '让旁白留出停顿',
  rev: 0,
  state: 'pending',
  groups,
  applied: [],
}
const applied: CutVisit = { ...visit, state: 'applied', applied: groups.map((group) => group.id) }
const turn: AgentTurn = {
  client,
  turn: 'turn',
  label: '剪辑',
  status: '剪辑中',
  spent: [],
  model: { spent: { currency: 'USD', amount: 0 }, cap: { currency: 'USD', amount: 1 } },
}

async function editing(step: CutVisit, current = step.state === 'pending' ? before : after, ended = false) {
  const episode = { ...emptyEpisode('episode', '第一集'), cuts: [storedCut(current)], activeCut: current.id }
  episode.story.shots = current.clips.flatMap(({ shotId }) => (shotId ? { ...emptyShot(shotId), id: shotId, imageIds: [] } : []))
  const { film } = readFilm({})
  const { put } = filmEdit(film, { ...film, episodes: [episode] }, {}, 1)
  const nodes = Object.fromEntries(put.map(({ id, params }) => [id, { id, params, type: filmPlace(id)!.type, position: { x: 0, y: 0 } }]))
  const { store, saves, others } = openProject(
    [finishPicture, setParams],
    { nodes, edges: {} },
    {
      project: { name: '潮汐', dir: '/projects/tide' },
      principal: { id: 'alice', name: '小林', scopes: ['view', 'own', 'edit', 'run'] },
      backend: { models: [], backends: [], runsOn: {} },
      preferences: defaultPreferences('1'),
    },
  )
  const hint = { version: 1, pending: step.state === 'pending' }
  const desk: CutDesk = { documentId: store.state.documentId, version: hint.version, turn: turn.turn, visits: [step] }
  const receipt: Receipt = {
    client,
    turn: turn.turn,
    label: turn.label,
    at: 0,
    outcome: 'done',
    reply: '',
    entries: [],
    total: [],
    counts: { created: 0, changed: 1, generated: 0 },
    wrote: true,
    desk: hint,
  }
  store.set({
    workspace: 'edit',
    agentManual: turn.turn,
    agent: { providers: [], running: ended ? [] : [{ ...turn, desk: hint }], receipts: ended ? [receipt] : [] },
  })
  vi.spyOn(api, 'filmCache').mockResolvedValue({ bytes: 0, limit: 1024 ** 3, proxies: [], renders: [] })
  const load = vi.spyOn(api, 'agentCutDesk').mockResolvedValue(desk)
  const preview = vi.spyOn(api, 'agentCutPreview').mockResolvedValue({ before, after })
  const decide = vi.spyOn(api, 'agentCutDecide').mockResolvedValue({ rev: 1, applied: [] })
  const page = mount(<FilmWorkspace store={store} />)
  await page.settle()
  const head = () => Number(page.tagged('div').find((d) => d['aria-label'] === '播放头')?.['aria-valuenow'])
  const duration = () => Number(page.tagged('input').find((d) => d['aria-label'] === '预览播放头')?.max)
  return { page, store, saves, others, load, preview, decide, desk, head, duration }
}

it('opens the exact timeline mark without replacing a manual inspector, and restores just its group against the latest revision', async () => {
  const { page, store, saves, preview, decide, load, desk, head } = await editing(applied)
  expect(page.said()).toContain('关闭检视器')
  expect(page.said()).not.toContain('关闭小派改动')
  const mark = page.said().find((name) => name.startsWith('定位改动 00:01:00 · 渡轮'))!
  await page.click(mark)
  expect([store.state.focusClip, head()]).toEqual(['clip-1', 24])
  expect(page.text()).toContain(visit.reason)
  expect(page.text()).toContain('00:00:01:00 – 00:00:02:11')
  expect(page.text()).toContain('音量 100% → 50%')
  await page.settle(() => store.set({ agentManual: null }))
  await page.click('检视 渡轮')
  expect(store.state.agentManual).toBe(turn.turn)
  expect(page.said()).toContain('关闭检视器')
  await page.click('小派改动')
  await page.type('补充要求', '  其他地方继续  ')
  await page.type('决定理由', '  这一拍要跟着鼓点  ')
  await page.settle(() => store.set({ rev: 4 }))
  await page.click('还原第 2 组')
  await page.click('还原第 1 组')
  expect(decide).toHaveBeenCalledExactlyOnceWith({
    documentId: desk.documentId,
    turn: turn.turn,
    version: 1,
    visit: visit.id,
    rev: 4,
    action: 'restore',
    groups: [groups[1]!.id],
    instruction: '其他地方继续',
    decision: '这一拍要跟着鼓点',
  })
  expect(preview).not.toHaveBeenCalled()
  expect(saves).not.toHaveBeenCalled()
  load.mockResolvedValue({ ...desk, version: 2, visits: [{ ...applied, applied: [groups[0]!.id] }] })
  await page.settle(() => store.set({ agent: { ...store.state.agent!, running: [{ ...turn, desk: { version: 2, pending: false } }] } }))
  expect(page.said()).not.toContain(mark)
  expect(page.said()).not.toContain('还原第 2 组')
  expect(page.said()).toContain('还原第 1 组')
})

it('auditions the checked subset and an individual change on an independent clock, retaining exclusions across a panel close', async () => {
  const { page, saves, decide, preview, duration, head } = await editing(visit)
  await page.click('小派改动')
  await page.click('预览所选')
  expect(duration()).toBe(60)
  await page.fire('click', '接受第 2 组', {}, { type: 'checkbox', checked: false })
  expect(duration()).toBe(48)
  await page.click('预览改后 渡轮 00:00:01:00 – 00:00:02:11')
  expect([duration(), page.valueOf('预览播放头')]).toEqual([60, '24'])
  await page.click('对比原版')
  expect(duration()).toBe(48)
  await page.type('预览播放头', '29')
  expect(head()).toBe(0)
  expect(preview).toHaveBeenCalledOnce()
  expect(decide).not.toHaveBeenCalled()
  expect(saves).not.toHaveBeenCalled()
  await page.type('决定理由', '保留渡轮原来的停顿')
  await page.click('关闭小派改动')
  await page.click('小派改动')
  expect(page.valueOf('决定理由')).toBe('保留渡轮原来的停顿')
  await page.click('接受所选并继续')
  expect(decide).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ action: 'accept', groups: [groups[0]!.id], decision: '保留渡轮原来的停顿' }),
  )
  expect(decide.mock.calls[0]![0]).not.toHaveProperty('instruction')
})

it('keeps a correction editable as the agent works elsewhere and only submits it for the refreshed visit', async () => {
  const { page, load, desk, store, decide } = await editing(applied)
  const next = Promise.withResolvers<CutDesk>()
  load.mockReturnValueOnce(next.promise)
  await page.click('小派改动')
  await page.type('补充要求', '继续')
  await page.settle(() => store.set({ agent: { ...store.state.agent!, running: [{ ...turn, desk: { version: 2, pending: false } }] } }))
  await page.type('补充要求', '继续处理字幕')
  await page.click('还原第 1 组')
  expect(decide).not.toHaveBeenCalled()
  await page.settle(() => next.resolve({ ...desk, version: 2, visits: [applied, { ...applied, id: 'next', title: '调整字幕' }] }))
  await page.click('还原第 1 组')
  expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ visit: applied.id, version: 2, instruction: '继续处理字幕' }))
})

it('previews a director edit as a whole even when its single group combines several timeline changes', async () => {
  const coupled = { id: 'coupled', label: '开场', linked: '节奏和画面需一起处理。', marks: groups.flatMap((group) => group.marks) }
  const { page, duration, decide } = await editing({ ...visit, groups: [coupled] })
  await page.click('小派改动')
  expect(page.text()).toContain(coupled.linked)
  await page.click('预览所选')
  expect(duration()).toBe(60)
  await page.click('对比原版')
  expect(duration()).toBe(48)
  await page.click('预览改后 灯塔 00:00:00:00 – 00:00:00:23')
  expect(duration()).toBe(60)
  await page.click('接受所选并继续')
  expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: 'accept', groups: [coupled.id] }))
})

it('takes a proposal that waited while a picture the cut does not play finished', async () => {
  const { page, store, decide } = await editing(visit)
  await page.settle(() => store.set({ agentVisit: { turn: turn.turn, visit: visit.id } }))
  await page.settle(() => store.set({ rev: 1 }))
  expect(page.text()).not.toContain('项目已更新')
  await page.click('接受所选并继续')
  expect(decide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: 'accept', rev: 1 }))
})

it('previews a waiting proposal on the picture its shot came to show, and names the shot', async () => {
  const clips = before.clips.map(({ source: _, ...clip }, i) => ({ ...clip, shotId: `shot-${i}`, follows: true as const }))
  const empty: Cut = { ...before, clips }
  const louder: Cut = { ...empty, clips: [{ ...clips[0]!, volume: 0.5 }, clips[1]!] }
  const { page, store, others, preview, decide } = await editing({ ...visit, groups: cutChanges(empty, louder) }, empty)
  preview.mockResolvedValue({ before: empty, after: louder })
  await page.settle(() => store.set({ agentVisit: { turn: turn.turn, visit: visit.id } }))
  await page.click('预览所选')
  const asset = `${'e'.repeat(64)}.png`
  expect(JSON.stringify(page.tagged('img'))).not.toContain(asset)
  others('picture.finish', { asset, shotId: 'shot-0' })
  await page.settle()
  expect(page.text()).toContain('镜头 1 的画面已更新')
  expect(JSON.stringify(page.tagged('img'))).toContain(asset)
  await page.click('接受所选并继续')
  expect(decide).toHaveBeenCalledOnce()
})

const later = `${'e'.repeat(64)}.png`
/** A waiting step that puts a file in the place of the first shot's picture: made of that where `own`. */
async function replacing(
  own: boolean | string,
  meanwhile?: (others: Awaited<ReturnType<typeof editing>>['others']) => void,
  id = before.clips[0]!.id,
) {
  const [first, second] = before.clips.map(({ source: _, ...clip }, i) => ({ ...clip, shotId: `shot-${i}`, follows: true as const }))
  const empty: Cut = { ...before, clips: [first!, second!] }
  const { follows: _follows, ...placed } = first!
  const next: Cut = {
    ...empty,
    clips: [{ ...placed, id, source: { asset: `${'9'.repeat(64)}.png`, kind: 'image', name: '候选' } }, second!],
  }
  const step = {
    ...visit,
    groups: cutChanges(empty, next),
    pictures: { [first!.id]: '' },
    ...(own && { made: [first!.id] }),
    ...(own === 'paid' && { paid: true }),
  }
  const opened = await editing(step, empty)
  meanwhile?.(opened.others)
  await opened.page.settle(() => opened.store.set({ agentVisit: { turn: turn.turn, visit: visit.id } }))
  return opened
}

it.each([
  ['of its picture', true, '镜头 1 的画面已更新，请跳过这一步，让小派重新运行'],
  ['of its picture, with one paid for,', 'paid', '镜头 1 的画面已更新，修复未应用。已生成的候选保留在画布上，可直接选用'],
  ['by itself', false, '按镜头 1 之前的画面制作，应用后会替换新画面'],
])('says what a waiting step does that puts a file made %s in the place of a new one', async (_, own, said) => {
  const { page, others, decide } = await replacing(own)
  expect(page.text()).not.toContain(said)
  others('picture.finish', { asset: `${'e'.repeat(64)}.png`, shotId: 'shot-0' })
  await page.settle()
  expect(page.text()).toContain(said)
  await page.click('接受所选并继续')
  expect(decide).toHaveBeenCalledTimes(own ? 0 : 1)
})

it.each([
  ['in the clip itself', before.clips[0]!.id],
  ['with a clip laid over it', 'over'],
])('says that a waiting step replaces, %s, a picture which came before the page showed that step', async (_, id) => {
  const { page, decide } = await replacing(false, (others) => others('picture.finish', { asset: later, shotId: 'shot-0' }), id)
  expect(page.text()).toContain('按镜头 1 之前的画面制作，应用后会替换新画面')
  await page.click('接受所选并继续')
  expect(decide.mock.lastCall![0].pictures).toEqual({ [before.clips[0]!.id]: later })
})

it('sends with a decision only the pictures that were told of, not one that comes while other edits are being saved', async () => {
  const { page, store, others, decide, saves } = await replacing(false)
  others('picture.finish', { asset: 'other.png' })
  const { promise, resolve } = Promise.withResolvers<void>()
  const save = saves.getMockImplementation()!
  saves.mockImplementationOnce((request) => promise.then(() => save(request)))
  await page.settle(() => rename(store, 'card-other.png', '封面'))
  await page.click('接受所选并继续')
  others('picture.finish', { asset: `${'e'.repeat(64)}.png`, shotId: 'shot-0' })
  await page.settle(resolve)
  expect(decide.mock.lastCall![0].pictures).toBeUndefined()
})

it('says why a waiting trim does not hold for a video that lasts another time', async () => {
  const clips = before.clips.map(({ source: _, ...clip }, i) => ({ ...clip, shotId: `shot-${i}`, follows: true as const }))
  const { page, store, others, preview } = await editing(visit, { ...before, clips })
  await page.settle(() => store.set({ agentVisit: { turn: turn.turn, visit: visit.id } }))
  const take = (digit: string, duration: number) =>
    others('picture.finish', { asset: `${digit.repeat(64)}.mp4`, shotId: 'shot-0', duration })
  take('c', 5)
  const [episode] = readFilm(store.state.doc.nodes).film.episodes
  const now = followCut(store.state.doc, episode!, episode!.cuts[0]!, store.state.backend)
  preview.mockResolvedValue({ before: now, after: { ...now, clips: [{ ...now.clips[0]!, frames: 12 }, now.clips[1]!] } })
  await page.click('预览所选')
  expect(page.text()).not.toContain('时长不同')
  take('d', 9)
  await page.settle()
  expect(page.text()).toContain('镜头 1 的新画面时长不同')
})

it('takes no proposal of a cut that has changed since', async () => {
  const { page, store, decide } = await editing(visit)
  await page.settle(() => store.set({ agentVisit: { turn: turn.turn, visit: visit.id } }))
  const id = 'cut/episode/cut'
  const { doc } = store.state
  const changed = { ...doc.nodes[id]!, params: { ...doc.nodes[id]!.params, muted: ['dialogue'] } }
  await page.settle(() => store.set({ rev: 1, doc: { ...doc, nodes: { ...doc.nodes, [id]: changed } } }))
  expect(page.text()).toContain('项目已更新')
  await page.click('接受所选并继续')
  expect(decide).not.toHaveBeenCalled()
})

it('declines a deleted, stale proposal with instructions without seeking or writing the cut on screen', async () => {
  const { page, store, decide, saves } = await editing({ ...visit, cutId: 'gone' })
  await page.settle(() => store.set({ rev: 7, agentVisit: { turn: turn.turn, visit: visit.id } }))
  expect(page.text()).toContain('原剪辑已删除')
  expect(page.said()).not.toContain('定位 灯塔')
  await page.click('接受所选并继续')
  expect(decide).not.toHaveBeenCalled()
  await page.type('补充要求', '按新版本重新看')
  await page.click('全部跳过')
  expect(decide).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ action: 'accept', groups: [], rev: 7, instruction: '按新版本重新看' }),
  )
  expect(saves).not.toHaveBeenCalled()
})

it('never offers a partial decision on a coupled project edit, and stopping keeps all previously applied work', async () => {
  const { page, decide, saves } = await editing({ ...visit, atomic: '同时写入分镜。' })
  const stop = vi.spyOn(api, 'agentAbort').mockResolvedValue(undefined)
  await page.click('小派改动')
  expect(page.text()).toContain('同时写入分镜。')
  expect(page.tagged('input').some((field) => field['aria-label']?.startsWith('接受第'))).toBe(false)
  expect(page.said()).toContain('全部接受并继续')
  await page.click('停止本轮')
  expect(stop).toHaveBeenCalledExactlyOnceWith(turn.turn)
  expect(decide).not.toHaveBeenCalled()
  expect(saves).not.toHaveBeenCalled()
})

it('shows protected items and reports a later edit conflict without sending a prompt or reverting the other group after completion', async () => {
  const current: Cut = { ...after, clips: [{ ...after.clips[0]!, protected: true }, after.clips[1]!] }
  const { page, decide } = await editing(applied, current, true)
  decide.mockRejectedValueOnce(new Error('渡轮已被再次编辑'))
  await page.click('小派改动')
  expect(page.text()).toContain('镜头已保护')
  await page.click('还原第 1 组')
  await page.click('还原第 2 组')
  expect(page.text()).toContain('渡轮已被再次编辑')
  expect(decide).toHaveBeenCalledOnce()
  expect(decide.mock.calls[0]![0].groups).toEqual([groups[1]!.id])
  expect(decide.mock.calls[0]![0]).not.toHaveProperty('instruction')
  expect(page.tagged('textarea').some((field) => field['aria-label'] === '补充要求')).toBe(false)
})
