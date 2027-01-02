import { cutChanges } from '@picreation/kernel/shared/cutChanges'
import type { EditReview } from '@picreation/kernel/shared/editReview'
import { activeCut, emptyEpisode, filmEdit, filmPlace, readFilm } from '@picreation/kernel/shared/film'
import { followCut, storedCut } from '@picreation/kernel/shared/followCut'
import { defaultPreferences } from '@picreation/kernel/shared/prefs'
import type { ReviewNote, ReviewRecord } from '@picreation/kernel/shared/reviewArchive'
import { emptyShot } from '@picreation/kernel/shared/shotTable'
import { emptyCut, type Cut } from '@picreation/kernel/shared/timeline'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { openProject } from '../fakeProject'
import { changeFilm, finishPicture, saveFilm } from './fakeFilm'
import { register } from '../unsaved'
import { makePicture } from './assemble'
import { FilmWorkspace } from './FilmWorkspace'

const resetWindow = vi.hoisted(() => {
  const reset = () => vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  reset()
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('Element', class {})
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return reset
})
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
afterEach(() => vi.restoreAllMocks())

const before: Cut = {
  ...emptyCut('cut', '初剪'),
  clips: ['港口', '灯塔'].map((name, i) => ({
    ...makePicture(24, { name, asset: `${String(i).repeat(64)}.png`, kind: 'image' }),
    id: `clip-${i}`,
    frames: 24,
  })),
}
const after = {
  ...before,
  clips: [
    { ...before.clips[0]!, volume: 0.4 },
    { ...before.clips[1]!, frames: 36 },
  ],
}
const groups = cutChanges(before, after)
const record: ReviewRecord = {
  id: 'record',
  turn: 'old',
  at: 1,
  decision: '我想多听听船声',
  visit: {
    id: 'visit',
    episodeId: 'ep',
    cutId: 'cut',
    name: '初剪',
    title: '调整开场',
    rev: 0,
    reason: '让出旁白',
    state: 'applied',
    groups,
    applied: [groups[0]!.id],
  },
}
const left: ReviewNote = { id: 'one', at: 1, frame: 0, text: '保留船声' }
const right: ReviewNote = { id: 'two', at: 2, frame: 24, box: [0.25, 0.25, 0.75, 0.75], text: '这里太亮' }
const pending: EditReview = {
  events: [
    {
      id: 'edge',
      kind: 'cut',
      label: '切入灯塔',
      item: 'clip-1',
      related: ['clip-0'],
      start: 23,
      end: 25,
      frame: 24,
      frames: [23, 24],
      pending: true,
    },
  ],
  findings: [],
  ranges: [{ start: 23, end: 48 }],
  notices: [],
  reused: 1,
  checked: 0,
  pending: 1,
}

async function open(notes: ReviewNote[] = [], own = true, cut: Cut = before) {
  resetWindow()
  const { film } = readFilm({})
  const episode = {
    ...emptyEpisode('ep', '海边'),
    activeCut: before.id,
    cuts: [storedCut(cut), storedCut({ ...before, id: 'alt', name: '另一版' })],
  }
  episode.story.shots = [{ ...emptyShot('1'), id: 'shot', imageIds: [] }]
  const { put } = filmEdit(film, { ...film, episodes: [episode] }, {}, 1)
  const nodes = Object.fromEntries(put.map(({ id, params }) => [id, { id, params, type: filmPlace(id)!.type, position: { x: 0, y: 0 } }]))
  const project = openProject(
    [saveFilm, finishPicture],
    { nodes, edges: {} },
    {
      project: { name: '潮汐', dir: '/projects/tide' },
      principal: { id: 'alice', name: '小林', scopes: ['view', 'edit', ...(own ? ['own'] : [])] },
      backend: { models: [], backends: [], runsOn: {} },
      preferences: defaultPreferences('1'),
    },
  )
  const { store } = project
  store.set({
    workspace: 'edit',
    home: false,
    agentDraft: '原对话草稿',
    agent: {
      providers: [
        { id: 'sea', name: '海风', auth: ['api_key'], loggedIn: 'api_key', billing: 'metered', models: ['eye', 'other'], latest: 'eye' },
      ],
      running: [],
      receipts: [],
    },
  })
  const target = { documentId: store.state.documentId, episodeId: 'ep', cutId: 'cut' }
  vi.spyOn(api, 'filmCache').mockResolvedValue({ bytes: 0, limit: 1024 ** 3, proxies: [], renders: [] })
  const prompt = vi.spyOn(api, 'agentPrompt')
  const send = vi
    .spyOn(api, 'agentReviewSend')
    .mockResolvedValue({ turn: 'new', history: { notes: [{ ...right, sent: true }], records: [record] } })
  vi.spyOn(api, 'agentReviewHistory').mockResolvedValue({ notes, records: [record] })
  const write = vi.spyOn(api, 'agentReviewNote').mockResolvedValue({ notes: [], records: [] })
  const preview = vi.spyOn(api, 'agentReviewPreview').mockResolvedValue({ before, after })
  const inspect = vi.spyOn(api, 'agentEditReview').mockResolvedValue(pending)
  const cancel = vi.spyOn(api, 'cancelFilm').mockResolvedValue(undefined)
  const page = mount(<FilmWorkspace store={store} />)
  await page.click('批注')
  const frame = () => page.tagged('div').find((d) => d['aria-label'] === '播放头')?.['aria-valuenow']
  return { ...project, page, frame, send, write, prompt, target, preview, inspect, cancel }
}

it('keeps a boxed draft at its original programme frame across scrubbing and panel closes, and jumps back with the same box', async () => {
  const { store, page, write, frame, prompt, target, saves } = await open()
  await page.click('灯塔，24 帧')
  await page.click('框选画面')
  await page.key('Enter')
  expect(page.focused()).toBe('批注内容')
  expect(store.state.openAgent).toBeFalsy()
  await page.type('批注内容', '  这里太亮 ')
  await page.click('上一个切点')
  await page.click('关闭批注')
  await page.click('批注')
  expect(page.valueOf('批注内容')).toBe('  这里太亮 ')
  expect(frame()).toBe(0)
  write.mockResolvedValue({ notes: [right], records: [] })
  await page.click('添加批注')
  expect(write).toHaveBeenCalledExactlyOnceWith({ ...target, rev: 0, action: 'add', frame: 24, box: right.box, text: right.text })
  expect(page.valueOf('批注内容')).toBe('')
  await page.click('定位批注 00:00:01:00 这里太亮')
  expect(frame()).toBe(24)
  expect(page.styleOf('film-box-area')).toMatchObject({ left: '25%', top: '25%', width: '50%', height: '50%' })
  await page.click('关闭批注')
  expect(page.said()).not.toContain('清除画面选框')
  expect(saves).not.toHaveBeenCalled()
  expect(prompt).not.toHaveBeenCalled()
})

it('offers a box for a note to 小派 only', async () => {
  const { page } = await open()
  await page.click('框选画面')
  await page.click('给所有人')
  expect(page.said()).not.toContain('框选画面')
  expect(page.said()).not.toContain('框选画面区域')
  await page.type('批注内容', '太亮')
  await page.click('关闭批注')
  await page.click('框选画面')
  await page.click('批注')
  expect(page.valueOf('批注内容')).toBe('太亮')
  expect(page.said()).not.toContain('框选画面')
  expect(page.said()).not.toContain('框选画面区域')
})

it('shows readable timecodes and rounded box edges until the director asks for the exact outgoing words', async () => {
  const boxed: ReviewNote = { ...right, box: [0.5, 0.3800000186411375, 0.7799999940084835, 0.7700000079890582] }
  const { page, send } = await open([left, boxed])
  await page.click('全选待发送')
  await page.click('预览发送')
  expect(page.text()).toContain('00:00:00:00全画面保留船声')
  expect(page.text()).toContain('00:00:01:00框选 · 左50% 上38% 右78% 下77%这里太亮')
  expect(page.text()).not.toMatch(/documentId|read_cut|0\\.38000001/)
  await page.click('查看发送原文')
  const original = page.text()
  expect(original).toContain('0.3800000186411375')
  expect(send).not.toHaveBeenCalled()
  await page.click('收起发送原文')
  expect(page.text()).not.toContain('documentId')
  await page.click('发送给小派')
  expect(original).toContain(send.mock.lastCall![0].text)
})

it('shows what is to be sent to 小派 also while writing for everyone', async () => {
  const { page } = await open([left])
  await page.click('给所有人')
  await page.click('全选待发送')
  await page.click('预览发送')
  expect(page.said()).toContain('发送给小派')
})

it('sends only consented notes as text with their own frames and marks them only after a successful new turn', async () => {
  const { store, page, write, prompt, send, target } = await open([
    left,
    right,
    { ...right, id: 'stale', stale: true, text: '旧画面' },
    { ...left, id: 'hold', text: '暂不发送' },
  ])
  await page.fire('click', '选择批注 00:00:01:00 这里太亮', {}, { type: 'checkbox', checked: true })
  await page.fire('click', '选择批注 00:00:00:00 保留船声', {}, { type: 'checkbox', checked: true })
  await page.click('预览发送')
  expect(page.text()).toContain('海风 · eye')
  expect(page.text()).toContain('这里太亮')
  expect(send).not.toHaveBeenCalled()
  send.mockRejectedValueOnce(new Error('未连接'))
  await page.click('发送给小派')
  expect(page.said()).toContain('发送给小派')
  expect(store.state.agentPrompts).toHaveLength(0)
  await page.click('发送给小派')
  const { text } = send.mock.lastCall![0]
  expect(send).toHaveBeenLastCalledWith({
    ...target,
    rev: 0,
    text,
    ids: ['one', 'two'],
    provider: 'sea',
    model: 'eye',
    billing: 'metered',
    cap: { amount: 1, currency: 'USD' },
  })
  expect(JSON.parse(text.split('\n').at(-1)!)).toEqual({
    ...target,
    rev: 0,
    fps: 24,
    notes: [
      { frame: 0, text: left.text },
      { frame: 24, text: right.text, box: right.box },
    ],
  })
  expect(text).not.toMatch(/旧画面|暂不发送|我想多听听船声|原对话草稿|\.png|data:/)
  expect(write).not.toHaveBeenCalled()
  expect(prompt).not.toHaveBeenCalled()
  expect(page.text()).toContain('已发送')
  expect(store.state).toMatchObject({ openAgent: true, agentDraft: '原对话草稿', agentPrompts: [{ turn: 'new', text }] })
})

it.each(['provider', 'principal', 'cut', 'revision', 'closed'])(
  'withdraws a batched request when %s changes during the last check',
  async (change) => {
    const { page, store, send, prompt, write } = await open([left])
    await page.click('全选待发送')
    await page.click('预览发送')
    const saved = Promise.withResolvers<boolean>()
    register({ left: () => '正在保存', save: () => saved.promise })
    await page.click('发送给小派')
    expect(store.state.agentSending).not.toBeNull()
    if (change === 'closed') await page.click('关闭批注')
    if (change === 'cut') await page.fire('change', '剪辑版本', {}, { value: 'alt' })
    await page.settle(() => {
      const { principal, preferences } = store.state
      if (change === 'provider')
        store.set({ preferences: { ...preferences, agent: { ...preferences.agent, provider: 'sea', model: 'other' } } })
      if (change === 'principal') store.set({ principal: { ...principal, account: 'bob' } })
      if (change === 'revision') store.set({ rev: 1 })
    })
    await page.settle(() => saved.resolve(true))
    expect(send).not.toHaveBeenCalled()
    expect(prompt).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
  },
)

it('never puts an in-flight submission or returned private notes in the next account’s conversation', async () => {
  const { page, store, send } = await open([left])
  const reply = Promise.withResolvers<Awaited<ReturnType<typeof api.agentReviewSend>>>()
  send.mockReturnValueOnce(reply.promise)
  await page.click('全选待发送')
  await page.click('预览发送')
  await page.click('发送给小派')
  expect(send).toHaveBeenCalledOnce()
  await page.settle(() => store.set({ principal: { ...store.state.principal, account: 'bob' } }))
  await page.settle(() => reply.resolve({ turn: 'late', history: { notes: [right], records: [] } }))
  expect(page.text()).not.toContain('这里太亮')
  expect(store.state.agentPrompts).toHaveLength(0)
  expect(store.state.openAgent).toBe(false)
})

it('requires a new anchor for an unsent draft after the cut changes', async () => {
  const { page, store, write, target } = await open()
  await page.type('批注内容', left.text)
  await page.settle(() => store.set({ rev: 1 }))
  await page.click('添加批注')
  expect(write).not.toHaveBeenCalled()
  expect(page.valueOf('批注内容')).toBe(left.text)
  await page.click('下一个切点')
  await page.click('改到当前帧')
  await page.click('添加批注')
  expect(write).toHaveBeenCalledExactlyOnceWith({ ...target, rev: 1, action: 'add', frame: 24, text: left.text })
})

it('lets editors remove stale private notes without exposing local scans or agent submission', async () => {
  const { page, write, target } = await open([left, { ...right, stale: true }], false)
  expect(page.text()).toContain('原位置失效')
  expect(page.said()).not.toContain('工程检查')
  expect(page.said()).not.toContain('预览发送')
  await page.click('删除批注 00:00:01:00 这里太亮')
  expect(write).not.toHaveBeenCalled()
  await page.click('确认删除')
  expect(write).toHaveBeenCalledExactlyOnceWith({ ...target, rev: 0, action: 'remove', ids: ['two'] })
})

it('plays only the adopted subset on demand, then opens a new note on the current item without applying the rejected edit', async () => {
  const { page, target, preview, frame, saves, write } = await open()
  await page.click('只看改动')
  expect(page.text()).toContain('我的理由：我想多听听船声')
  expect(page.text()).toContain('小派：让出旁白')
  expect(preview).not.toHaveBeenCalled()
  await page.click('回放改动')
  const end = () => Number(page.tagged('input').find((i) => i['aria-label'] === '预览播放头')?.max)
  expect(end()).toBe(48)
  await page.click('下一处')
  expect(end()).toBe(60)
  await page.click('对比原版')
  expect(end()).toBe(48)
  expect(preview).toHaveBeenCalledExactlyOnceWith(target, record.id)
  expect(frame()).toBe(0)
  await page.click('再改一次')
  expect(frame()).toBe(24)
  expect(page.valueOf('批注内容')).toContain('灯塔')
  expect(page.valueOf('批注内容')).not.toContain(record.decision)
  expect(write).not.toHaveBeenCalled()
  expect(saves).not.toHaveBeenCalled()
})

it('reads coverage without rendering, then checks changed spans locally and seeks the actual event and finding', async () => {
  const { page, inspect, prompt, frame, target } = await open()
  expect(inspect).not.toHaveBeenCalled()
  await page.click('工程检查')
  expect(inspect).toHaveBeenCalledExactlyOnceWith({ ...target, rev: 0 })
  await page.click('定位切点 · 待查 00:00:01:00 切入灯塔')
  expect(frame()).toBe(24)
  inspect.mockResolvedValue({ ...pending, findings: [{ code: 'motion', frame: 23, text: '画面跳动' }], ranges: [], checked: 1, pending: 0 })
  await page.click('复查改动')
  expect(inspect).toHaveBeenLastCalledWith({ ...target, rev: 0, job: expect.any(String) })
  expect(page.text()).toContain('复用 1 段')
  await page.click(page.said().find((name) => name.includes('画面跳动'))!)
  expect(frame()).toBe(23)
  expect(prompt).not.toHaveBeenCalled()
})

it('compares the visible inspection with the picture the kernel read, including after undo and a failed rescan', async () => {
  const { source: _, ...shown } = before.clips[1]!
  const { page, inspect, store, others, undoTheirs } = await open([], true, {
    ...before,
    clips: [before.clips[0]!, { ...shown, shotId: 'shot', follows: true }],
  })
  await page.click('工程检查')
  const scan = Promise.withResolvers<EditReview>()
  inspect.mockReturnValueOnce(scan.promise)
  await page.click('复查改动')
  others('picture.finish', { asset: `${'e'.repeat(64)}.png`, shotId: 'shot' })
  const { doc, backend, rev } = store.state
  const episode = readFilm(doc.nodes).film.episodes[0]!
  const cut = followCut(doc, episode, activeCut(episode), backend)
  await page.settle(() => scan.resolve({ ...pending, pending: 0, checked: 1, workedOn: { rev, cut } }))
  expect(page.text()).not.toContain('的画面已更新')
  undoTheirs()
  expect(page.text()).toContain('镜头 1 的画面已更新')
  inspect.mockRejectedValueOnce(new Error('检查失败'))
  await page.click('复查改动')
  expect(page.text()).toContain('检查失败')
  expect(page.text()).toContain('镜头 1 的画面已更新')
})

it('does not mark an inspection stale when an excluded shot gets a picture', async () => {
  const { source: _, ...shown } = before.clips[1]!
  const { page, others } = await open([], true, {
    ...before,
    clips: [before.clips[0]!, { ...shown, shotId: 'shot', follows: true, excluded: true }],
  })
  await page.click('工程检查')
  others('picture.finish', { asset: `${'e'.repeat(64)}.png`, shotId: 'shot' })
  expect(page.text()).not.toContain('的画面已更新')
})

it.each(['停止复查', 'a change of the film'])(
  'cancels a running scan on %s, not as pictures finish, and ignores its late findings',
  async (stop) => {
    const { source: _, ...shown } = before.clips[1]!
    const at = await open([], true, { ...before, clips: [before.clips[0]!, { ...shown, shotId: 'shot', follows: true }] })
    const { page, inspect, cancel } = at
    await page.click('工程检查')
    const scan = Promise.withResolvers<EditReview>()
    inspect.mockReturnValueOnce(scan.promise)
    await page.click('复查改动')
    const job = inspect.mock.lastCall![0].job
    at.others('picture.finish', { asset: `${'e'.repeat(64)}.png`, shotId: 'shot' })
    expect(cancel).not.toHaveBeenCalled()
    expect(page.text()).toContain('镜头 1 的画面已更新')
    if (stop === '停止复查') await page.click(stop)
    else changeFilm(at)
    expect(cancel).toHaveBeenCalledExactlyOnceWith(job)
    await page.settle(() => scan.resolve({ ...pending, notices: ['过期结论'] }))
    expect(page.text()).not.toContain('过期结论')
    expect(inspect.mock.lastCall![0]).toMatchObject({ rev: stop === '停止复查' ? 1 : 2 })
  },
)
