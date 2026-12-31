import { activeCut, activeEpisode, emptyEpisode, filmEdit, readFilm } from '@picreation/kernel/shared/film'
import { addFindings } from '@picreation/kernel/shared/filmReview'
import type { Finding } from '@picreation/kernel/shared/finish'
import { followCut, storedCut } from '@picreation/kernel/shared/followCut'
import { NOTHING_OFFERED } from '@picreation/kernel/shared/image'
import { defaultPreferences } from '@picreation/kernel/shared/prefs'
import { emptyShot } from '@picreation/kernel/shared/shotTable'
import { emptyCut, type Cut } from '@picreation/kernel/shared/timeline'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { openProject } from '../fakeProject'
import { makePicture } from './assemble'
import { saveFilm } from './fakeFilm'
import type { StudioTab } from './productionJob'
import { useFilm } from './project'
import { StudioReview } from './StudioReview'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))
afterEach(() => vi.restoreAllMocks())

const original: Cut = {
  ...emptyCut('v'),
  clips: ['a', 'b', 'c'].map((id) => ({ ...makePicture(24, { kind: 'video', asset: `${id.repeat(64)}.mp4`, name: id, duration: 1 }), id })),
  captions: [{ id: 'line', start: 24, frames: 24, text: '海风停了。' }],
}
const marked = { start: 24, end: 48 }
const report: Finding[] = [
  { code: 'gap', frame: 23, text: '前一处' },
  { code: 'wardrobe', item: 'b', reference: 'a', frame: 24, text: '外套变化' },
  { code: 'caption', item: 'line', frame: 27, text: '字幕出界' },
  { code: 'gaze', item: 'b', frame: 30, text: '视线不符', ignored: true },
  { code: 'flicker', item: 'b', frame: 32, text: '画面闪烁' },
  { code: 'motion', item: 'c', frame: 48, text: '后一处' },
]

function open({ findings = report, cut = original, run = true } = {}) {
  const { store, nodes, others, saves } = openProject([saveFilm], undefined, {
    project: { dir: '/projects/coast', name: '海边' },
    principal: { id: 'alice', scopes: ['view', 'own', 'edit', ...(run ? ['run'] : [])] },
    backend: NOTHING_OFFERED,
    preferences: defaultPreferences('1'),
  })
  const linked = { ...cut, clips: cut.clips.map((clip) => ({ ...clip, shotId: clip.id })) }
  const episode = { ...emptyEpisode('ep', '第 1 集'), cuts: [storedCut(linked)], activeCut: cut.id }
  episode.story.script = '海风停了。'
  episode.story.shots = cut.clips.map(({ id }) => ({ ...emptyShot(id), id, imageIds: [] }))
  let index = 0
  const initial = addFindings(episode, linked, findings, () => `r${++index}`, 1)
  for (const review of initial.reviews) if (review.finding?.code === 'flicker') review.status = 'changed'
  const { film } = readFilm(nodes())
  others('film.save', filmEdit(film, { ...film, episodes: [initial] }, nodes(), 1))
  store.set({
    workspace: 'edit',
    agent: {
      providers: [
        { id: 'coast', name: '海风', auth: ['api_key'], loggedIn: 'api_key', billing: 'metered', models: ['eye'], latest: 'eye' },
      ],
      running: [],
      receipts: [],
    },
  })
  const vision = vi.spyOn(api, 'agentDirection').mockResolvedValue({ points: [], notices: [], evidence: [], findings: [] })
  const propose = vi.fn<StudioTab['propose']>()
  const task = vi.fn<StudioTab['task']>()
  const onSeek = vi.fn(),
    onInspect = vi.fn()
  function Page() {
    const editor = useFilm(store)
    const episode = activeEpisode(editor.film)
    const cut = followCut(editor.doc, episode, activeCut(episode), store.state.backend)
    return (
      <StudioReview
        store={store}
        editor={editor}
        episode={episode}
        cut={cut}
        frame={0}
        selectedIds={[]}
        media={[]}
        {...(cut.clips.length && { range: marked })}
        busy={false}
        readOnly={false}
        propose={propose}
        task={task}
        onSeek={onSeek}
        onInspect={onInspect}
        onRange={vi.fn()}
        onZoom={vi.fn()}
        onHandoff={vi.fn()}
        present={vi.fn()}
        ask={vi.fn()}
      />
    )
  }
  const page = mount(<Page />)
  const check = (label: string) => page.fire('click', label, {}, { type: 'checkbox', checked: true })
  const whole = () => page.fire('change', '创作范围', {}, { value: 'all' })
  return { page, check, whole, onSeek, onInspect, propose, task, vision, saves, reviews: () => readFilm(nodes()).film.episodes[0]!.reviews }
}

it('audits only marked frames locally and omits the range for a whole-film check without model or repair permission', async () => {
  const { page, whole, propose, task, vision } = open({ run: false })
  expect(page.text()).not.toMatch(/前一处|后一处/)
  expect(page.text()).toContain('迭代修复需要运行权限')
  await page.click('本地审片')
  await whole()
  expect(page.text()).toMatch(/前一处.*后一处/s)
  await page.click('本地审片')
  expect(propose.mock.calls).toEqual([[{ type: 'auditProgram', range: marked }], [{ type: 'auditProgram' }]])
  expect(task).not.toHaveBeenCalled()
  expect(vision).not.toHaveBeenCalled()
})

it('allows a local omission check before assembly without offering to transmit nonexistent footage', async () => {
  const { page, propose } = open({ findings: [], cut: emptyCut('v') })
  expect(page.said()).not.toContain('小派看画面 · 联网')
  await page.click('本地审片')
  expect(propose).toHaveBeenCalledWith({ type: 'auditProgram' })
})

it('does not reuse marked-picture consent for a whole film and sends no script with a picture-only request', async () => {
  const { page, whole, vision, task, saves } = open()
  await page.click('小派看画面 · 联网')
  expect(page.text()).toContain('海风 · eye')
  await whole()
  await page.click('确认发送画面')
  expect(task).not.toHaveBeenCalled()
  await page.click('返回')
  await page.click('小派看画面 · 联网')
  expect(vision).not.toHaveBeenCalled()
  await page.click('确认发送画面')
  await task.mock.calls[0]![0](new AbortController().signal, vi.fn())
  expect(vision.mock.calls[0]?.[0]).toMatchObject({
    range: { start: 0, end: 72 },
    script: false,
    refs: [],
    confirmed: true,
    provider: 'coast',
    model: 'eye',
  })
  expect(saves).not.toHaveBeenCalled()
})

it('seeks and inspects evidence and plans only selected open findings, in frame order, without starting repairs', async () => {
  const { page, check, propose, onSeek, onInspect, saves, task } = open()
  await page.click('定位 00:00:01:03 字幕出界')
  await page.click('检视 00:00:01:03 字幕出界')
  expect(onSeek).toHaveBeenCalledWith(27)
  expect(onInspect).toHaveBeenCalledWith('line')
  await check('选择 00:00:01:03 字幕出界')
  expect(page.text()).not.toContain('允许按原参数重新生成')
  await page.click('查看修复计划')
  await check('选择 00:00:01:00 外套变化')
  await page.fire('change', '修复轮数上限', {}, { value: '3' })
  await page.click('查看修复计划')
  expect(propose.mock.calls).toEqual([
    [{ type: 'repairLoop', ids: ['r3'], rounds: 1 }],
    [{ type: 'repairLoop', ids: ['r2', 'r3'], rounds: 3 }],
  ])
  expect(saves).not.toHaveBeenCalled()
  expect(task).not.toHaveBeenCalled()
})

it('requires a valid total for explicit generation and drops that choice on a scope change', async () => {
  const { page, check, whole, propose } = open()
  await page.click('全选待修复')
  await check('允许重新生成')
  await page.type('币种', 'credits')
  await page.type('费用上限', '1000000001')
  await page.click('查看修复计划')
  expect(propose).not.toHaveBeenCalled()
  await page.type('费用上限', '0')
  await page.click('查看修复计划')
  await page.type('费用上限', '2.5')
  await page.click('查看修复计划')
  const generated = { type: 'repairLoop', ids: ['r2', 'r3'], rounds: 1, generate: true }
  expect(propose.mock.calls).toEqual([
    [{ ...generated, cap: { currency: 'credits', amount: 0 } }],
    [{ ...generated, cap: { currency: 'credits', amount: 2.5 } }],
  ])
  await whole()
  expect(page.said()).not.toContain('查看修复计划')
  await page.click('全选待修复')
  await page.click('查看修复计划')
  expect(propose).toHaveBeenLastCalledWith({ type: 'repairLoop', ids: ['r1', 'r2', 'r3', 'r6'], rounds: 1 })
})

it('lets the reviewer restore, dismiss, approve and reopen existing findings without running a new scan', async () => {
  const { page, reviews, propose } = open()
  await page.click('恢复 00:00:01:06 视线不符')
  expect(reviews()[3]?.finding?.ignored).toBe(false)
  await page.click('忽略 00:00:01:06 视线不符')
  await page.click('复核通过 00:00:01:08 画面闪烁')
  expect(reviews()[3]?.finding?.ignored).toBe(true)
  expect(reviews()[4]?.status).toBe('approved')
  await page.click('重新打开 00:00:01:08 画面闪烁')
  expect(reviews()[4]?.status).toBe('open')
  expect(propose).not.toHaveBeenCalled()
})

it('limits a large report to an explicit first group and clears hidden selections when filtering', async () => {
  const findings = Array.from({ length: 25 }, (_, frame): Finding => ({ code: 'gap', frame, text: `黑场 ${frame}` }))
  const { page, whole, propose } = open({ findings })
  await whole()
  await page.click('全选本页待修复')
  await page.click('下一页')
  expect(page.text()).toContain('黑场 24')
  expect(page.text()).toContain('24 项在其他页')
  await page.click('查看修复计划')
  expect(propose.mock.calls[0]?.[0]).toMatchObject({ ids: Array.from({ length: 24 }, (_, i) => `r${i + 1}`) })
  await page.fire('change', '问题状态', {}, { value: 'ignored' })
  expect(page.said()).not.toContain('查看修复计划')
})
