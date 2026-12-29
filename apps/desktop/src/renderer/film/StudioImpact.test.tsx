import { refOf } from '@picreation/kernel/shared/creationMedia'
import { activeCut, activeEpisode, emptyEpisode, filmEdit, filmPlace, readFilm } from '@picreation/kernel/shared/film'
import { followCut, storedCut } from '@picreation/kernel/shared/followCut'
import { defaultRecipe, IMAGE, NOTHING_OFFERED } from '@picreation/kernel/shared/image'
import { defaultPreferences } from '@picreation/kernel/shared/prefs'
import type { ReworkRoot } from '@picreation/kernel/shared/rework'
import { emptyShot } from '@picreation/kernel/shared/shotTable'
import { emptyCut, type Cut } from '@picreation/kernel/shared/timeline'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { openProject } from '../fakeProject'
import { makePicture } from './assemble'
import { Production } from './Production'
import { useFilm } from './project'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
afterEach(() => vi.restoreAllMocks())

const first = `${'a'.repeat(64)}.png`
const latest = `${'b'.repeat(64)}.png`
const quote = '林：起航。\n林：回家。'
const script = `潮声。\n${quote}`
const sailing = { ...makePicture(24, { kind: 'image', asset: first, name: '清晨' }), id: 'sail', shotId: 'boat', frames: 48 }
const cut: Cut = {
  ...emptyCut('live', '正片'),
  clips: [
    { ...makePicture(24), id: 'begin', frames: 24 },
    { ...sailing, follows: true },
  ],
  captions: [{ id: 'manual', text: '手写字幕', start: 0, frames: 24 }],
}

async function open({ selected = 'sail', readOnly = false, stale = false, duplicate = false } = {}) {
  const shot = {
    ...emptyShot('A3'),
    id: 'boat',
    action: '船离岸',
    source: quote,
    sound: quote,
    imageIds: [],
    anchor: { start: script.indexOf(quote), end: script.length },
  }
  const episode = {
    ...emptyEpisode('shore', '海边'),
    story: { title: '', script, shots: [shot] },
    cuts: [storedCut(cut), storedCut({ ...emptyCut('pinned', '旧版'), clips: [sailing] })],
    activeCut: cut.id,
  }
  const { film } = readFilm({})
  const { put } = filmEdit(film, { ...film, episodes: [episode] }, {}, 1)
  const nodes = Object.fromEntries(put.map(({ id, params }) => [id, { id, type: filmPlace(id)!.type, params, position: { x: 0, y: 0 } }]))
  const recipe = defaultRecipe({ model: '', tier: '', width: 512, height: 512, count: 1 }, NOTHING_OFFERED)
  const image = {
    id: 'art',
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: {
      name: '晨光',
      shotId: shot.id,
      recipe: null,
      current: 1,
      size: 256,
      results: [first, latest].map((asset) => ({
        asset,
        width: 512,
        height: 512,
        ...(stale && { made: { recipe, followed: '改写前的内容', inputs: [] } }),
      })),
    },
  }
  const { store, saves } = openProject(
    [],
    { nodes: { ...nodes, art: image, ...(duplicate && { copy: { ...image, id: 'copy' } }) }, edges: {} },
    {
      project: { name: '航线', dir: '/projects/sea' },
      principal: { id: 'alice', scopes: ['view', 'own', 'edit', 'run'] },
      backend: NOTHING_OFFERED,
      preferences: defaultPreferences('1'),
    },
  )
  store.set({
    workspace: 'edit',
    opened: { episode: episode.id, cuts: { shore: cut.id } },
    agentDraft: '私人草稿',
    agent: {
      providers: [{ id: 'sea', name: '海风', auth: ['api_key'], loggedIn: 'api_key', billing: 'metered', models: ['a'], latest: 'a' }],
      running: [],
      receipts: [],
    },
  })
  const produce = vi.spyOn(api, 'produceFilm').mockResolvedValue({ points: [], notices: [] })
  const prompt = vi.spyOn(api, 'agentPrompt').mockResolvedValue({ turn: 'turn' })
  const seek = vi.fn(),
    inspect = vi.fn()
  function Page() {
    const editor = useFilm(store)
    const active = activeEpisode(editor.film)
    return (
      <Production
        store={store}
        editor={editor}
        episode={active}
        cut={followCut(editor.doc, active, activeCut(active), store.state.backend)}
        frame={0}
        selectedIds={[selected]}
        readOnly={readOnly}
        tab="导演"
        playing={false}
        onSeek={seek}
        onInspect={inspect}
        onClose={vi.fn()}
        onPause={vi.fn()}
        onVersion={vi.fn()}
        onRange={vi.fn()}
        onZoom={vi.fn()}
        onHandoff={vi.fn()}
        onTab={vi.fn()}
      />
    )
  }
  const page = mount(<Page />)
  await page.fire('toggle', 'studio-impact', {}, { open: true })
  const choose = (root: ReworkRoot) => page.fire('change', '改动来源', {}, { value: JSON.stringify(root) })
  const check = (name: string) => page.fire('click', name, {}, { type: 'checkbox', checked: true })
  return { page, store, produce, prompt, saves, seek, inspect, check, choose }
}

it('traces the selected shot, including a pinned cut, but never seeks that other cut with the current clock', async () => {
  const { page, store, seek, inspect, produce, prompt } = await open({ readOnly: true })
  expect(page.text()).toContain('自动跟随')
  expect(page.text()).toContain('手动固定的版本')
  expect(page.said()).not.toContain('查看剪辑 旧版 · 船离岸')
  await page.click('定位 正片 · 船离岸')
  await page.click('查看剪辑 正片 · 船离岸')
  expect(seek).toHaveBeenCalledExactlyOnceWith(24)
  expect(inspect).toHaveBeenCalledExactlyOnceWith('sail')
  await page.click('本地核对影响')
  await page.click('查看剧本 林：起航。 林：回家。')
  expect(store.state).toMatchObject({ workspace: 'script', scriptJump: { shot: 'boat' } })
  await page.click('查看分镜 分镜 A3')
  expect(store.state).toMatchObject({ workspace: 'board', focusShot: 'boat' })
  await page.click('查看画布 晨光')
  expect(store.state).toMatchObject({ workspace: 'canvas', showNode: 'art' })
  expect(produce).not.toHaveBeenCalled()
  expect(prompt).not.toHaveBeenCalled()
})

it('previews only the chosen missing caption, and never sends a voice request on a local preview', async () => {
  const { page, produce, prompt, saves, choose, check } = await open()
  const root = { shot: 'boat', line: 1 }
  await choose(root)
  await check('更新字幕 00:00:02:00 回家。')
  await check('更新配音 00:00:02:00 林：回家。')
  await page.click('预览字幕更新')
  await page.click('返回')
  await page.click('本地核对配音')
  expect(produce.mock.calls.map(([input]) => input.operation)).toEqual([
    { type: 'rework', root, action: 'captions', ids: ['board:24:1'] },
    { type: 'rework', root, action: 'voice', ids: ['board:24:1'] },
  ])
  expect(prompt).not.toHaveBeenCalled()
  expect(saves).not.toHaveBeenCalled()
})

it('discards pending choices on switching to a script passage and links back to just those words', async () => {
  const { page, store, produce, choose, check } = await open()
  const text = '林：回家。'
  const passage = { start: script.indexOf(text), end: script.length }
  await check('更新字幕 00:00:02:00 回家。')
  await choose({ passage })
  await page.click('预览字幕更新')
  expect(produce).not.toHaveBeenCalled()
  await page.click('本地核对影响')
  expect(produce.mock.calls[0]![0].operation).toEqual({ type: 'rework', root: { passage }, action: 'inspect' })
  await page.click('返回')
  await page.click(`查看剧本 ${text}`)
  expect(store.state).toMatchObject({ workspace: 'script', scriptJump: { ...passage, text } })
})

it('scopes the voice handoff to the selected cue and keeps it behind the studio consent screen', async () => {
  const { page, prompt, store, check } = await open()
  await check('更新配音 00:00:02:00 林：回家。')
  await page.click('核对配音请求 · 1 项')
  expect(page.text()).toContain('海风 · a')
  expect(prompt).not.toHaveBeenCalled()
  await page.click('确认发送')
  const sent = prompt.mock.calls[0]![0]
  expect(sent).toMatch(/prepare_cut_voice.*propose_plan.*获批.*generate/s)
  expect(sent).not.toMatch(/起航|回家|私人草稿|手写字幕|\.png/)
  expect(JSON.parse(sent.split('\n').at(-1)!)).toMatchObject({
    root: { shot: 'boat' },
    prepare_cut_voice: { episodeId: 'shore', cutId: 'live', rev: 0, lines: [{ cue: 'board:24:1' }] },
  })
  expect(store.state.agentDraft).toBe('私人草稿')
})

it('identifies a card, version and linked picture by public references and asks for a unique handle, never local node ids', async () => {
  const { page, prompt, choose, check } = await open({ stale: true })
  const ref = refOf(latest)
  await choose({ card: 'art', ref })
  await check('请小派核对 晨光')
  await check('请小派核对 晨光 · 第 2 版')
  await check('请小派核对 正片 · 船离岸')
  await page.click('核对跟进请求 · 3 项')
  await page.click('确认发送')
  const sent = prompt.mock.calls[0]![0]
  expect(sent).toMatch(/read_cut.*picture.*pN.*不唯一就停止/s)
  expect(sent).not.toMatch(/"art|改写前的内容|\.png/)
  expect(JSON.parse(sent.split('\n').at(-1)!)).toMatchObject({
    root: { shotId: 'boat', ref },
    targets: [
      { kind: 'card', shotId: 'boat', ref },
      { kind: 'version', shotId: 'boat', ref },
      { kind: 'clip', item: 'sail', ref },
    ],
  })
})

it('keeps an ambiguous card reference local when two pictures of one shot show the same file', async () => {
  const { page, prompt, choose, check } = await open({ stale: true, duplicate: true })
  await choose({ card: 'art', ref: refOf(latest) })
  await check('请小派核对 晨光')
  expect(page.text()).toContain('无法唯一定位画布版本')
  expect(page.said()).not.toContain('核对跟进请求 · 1 项')
  expect(prompt).not.toHaveBeenCalled()
})

it('requires a fresh choice after revision changes and never replaces the pinned copy of the shot', async () => {
  const { page, store, choose, produce, saves } = await open()
  const root = { card: 'art', ref: refOf(latest) }
  await choose(root)
  const pick = () => page.fire('change', '替换 00:00:01:00 · 船离岸', {}, { value: refOf(first) })
  await pick()
  expect(page.text()).toContain('用已有版本替换 · 已选 1/1')
  await page.settle(() => store.set({ rev: 1 }))
  expect(page.text()).toContain('用已有版本替换 · 已选 0/1')
  await page.click('预览局部替换')
  expect(produce).not.toHaveBeenCalled()
  await pick()
  await page.click('预览局部替换')
  expect(page.text()).not.toContain('项目已变更')
  expect(produce.mock.calls[0]![0]).toMatchObject({
    rev: 1,
    operation: { type: 'rework', action: 'replace', root, picks: [{ id: 'sail', ref: refOf(first) }] },
  })
  expect(saves).not.toHaveBeenCalled()
})

it('keeps independent captions out of local updates and submits just the requested check, without its private wording', async () => {
  const { page, prompt, produce, check } = await open({ selected: 'manual' })
  expect(page.text()).toContain('保留改写或译文')
  expect(page.said()).not.toContain('预览字幕更新')
  await check('请小派核对 正片 · 手写字幕')
  await page.click('核对跟进请求 · 1 项')
  expect(prompt).not.toHaveBeenCalled()
  await page.click('确认发送')
  const sent = prompt.mock.calls[0]![0]
  expect(sent).not.toMatch(/手写字幕|prepare_cut_voice/)
  expect(JSON.parse(sent.split('\n').at(-1)!)).toMatchObject({
    root: { item: 'manual' },
    targets: [{ kind: 'caption', cutId: 'live', item: 'manual' }],
  })
  expect(produce).not.toHaveBeenCalled()
})
