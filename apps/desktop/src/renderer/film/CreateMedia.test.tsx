import type { MediaEntry } from '@picreation/kernel/shared/filmCreation'
import { emptyEpisode } from '@picreation/kernel/shared/film'
import { emptyCut, type Cut } from '@picreation/kernel/shared/timeline'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import type { CreateTab } from './creationJob'
import { CreateMedia } from './CreateMedia'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const cut: Cut = { ...emptyCut('active'), captions: [{ id: 'cue', start: 0, frames: 144, text: '潮汐' }] }
const range = { start: 20, end: 68 }
const video: MediaEntry = {
  ref: 'pier',
  description: '码头',
  source: { name: '栈桥', kind: 'video', duration: 4, asset: `${'a'.repeat(64)}.mp4` },
  uses: [
    { episodeId: 'elsewhere', cutId: 'active', frame: 30, item: 'other', text: '栈桥', second: 3.5 },
    { episodeId: 'here', cutId: 'active', frame: 4, item: 'clip', text: '码头', second: 1 },
    { episodeId: 'here', cutId: 'active', frame: 60, item: 'line', text: '船尾的白浪', second: 3.5 },
  ],
}
const sound: MediaEntry = {
  ref: 'sound',
  description: '海浪声',
  source: { name: '潮声', kind: 'audio', asset: `${'b'.repeat(64)}.wav`, duration: 10 },
  uses: [],
}
const still = (n: number): MediaEntry => ({
  ref: `img-${n}`,
  description: '外景',
  source: { name: `清晨${n}`, kind: 'image', asset: `${String(n).padStart(64, 'c')}.png` },
  uses: [],
})

function open(media = [video, sound, still(1)]) {
  const props = {
    media,
    cut,
    range,
    frame: 120,
    episode: emptyEpisode('here', '本集'),
    busy: false,
    readOnly: false,
    onSeek: vi.fn(),
    propose: vi.fn<CreateTab['propose']>(),
    assist: vi.fn<CreateTab['assist']>(),
  }
  const page = mount(<CreateMedia {...props} />)
  const check = (name: string) => page.fire('click', `画面样本 ${name}`, {}, { type: 'checkbox', checked: true })
  return { props, page, check }
}

it('finds local dialogue evidence and distinguishes programme seeking from a source-bounded silent insert with no model', async () => {
  const { props, page } = open()
  page.show(<CreateMedia {...props} blocked="请登录" />)
  await page.type('搜索项目素材', '白浪')
  expect(page.text()).toContain('船尾的白浪')
  expect(page.text()).toContain('源位置 3.5s')
  expect(page.text()).not.toContain('潮声')
  await page.click('定位本版 栈桥')
  expect(props.onSeek).toHaveBeenCalledWith(60)
  await page.click('选用素材 栈桥')
  await page.click('预览静音补画面')
  expect(props.propose).toHaveBeenCalledWith({ type: 'broll', range, placements: [{ ref: 'pier', start: 20, frames: 12, inFrame: 84 }] })
  expect(props.assist).not.toHaveBeenCalled()
})

it('shows only consented search results, retains their evidence and timing, and clears old matches when the phrase changes', async () => {
  const { props, page, check } = open()
  await page.type('搜索项目素材', '  海鸥  ')
  await page.click('小派查找画面')
  await page.click('全部素材')
  await check('栈桥')
  expect(props.assist).not.toHaveBeenCalled()
  await page.click('小派查找画面')
  const [task, accept] = props.assist.mock.calls[0]!
  expect(task).toEqual({ type: 'vision', query: '海鸥', refs: ['pier'] })
  await page.settle(() => accept({ type: 'vision', matches: [{ ref: 'pier', reason: '右上角有海鸥', second: 1.25 }] }))
  expect(page.text()).toContain('右上角有海鸥')
  expect(page.text()).not.toContain('清晨1')
  expect(props.propose).not.toHaveBeenCalled()
  await page.click('选用素材 栈桥')
  await page.click('预览静音补画面')
  expect(props.propose).toHaveBeenCalledWith({ type: 'broll', range, placements: [{ ref: 'pier', start: 20, frames: 48, inFrame: 30 }] })
  await page.type('搜索项目素材', '潮声')
  expect(page.text()).not.toContain('右上角有海鸥')
  expect(page.said()).not.toContain('选用素材 潮声')
  expect(props.assist).toHaveBeenCalledOnce()
})

it('bounds visual sampling to twelve explicit image or video choices and drops removed project assets', async () => {
  const { props, page, check } = open([sound, ...Array.from({ length: 13 }, (_, n) => still(n))])
  await page.type('搜索项目素材', '外景')
  await page.click('全部素材')
  for (let n = 0; n < 12; n++) await check(`清晨${n}`)
  const fields = page.tagged('input')
  expect(fields.some((field) => field['aria-label'] === '画面样本 潮声')).toBe(false)
  expect(fields.find((field) => field['aria-label'] === '画面样本 清晨12')).toHaveProperty('disabled')
  page.show(<CreateMedia {...props} media={[sound, still(1), still(12)]} />)
  await page.click('小派查找画面')
  expect(props.assist.mock.calls[0]?.[0]).toEqual({ type: 'vision', query: '外景', refs: ['img-1'] })
})

it('separates local reference analysis from style changes and uses the playhead when marks are not selected', async () => {
  const { props, page } = open()
  await page.click('选用素材 栈桥')
  await page.click('本地分析参考')
  await page.fire('change', '套用风格', {}, { value: 'look' })
  await page.click('预览套用风格')
  await page.click('选用素材 清晨1')
  await page.fire('change', '创作范围', {}, { value: 'all' })
  await page.click('预览静音补画面')
  expect(props.propose.mock.calls).toEqual([
    [{ type: 'reference', range, ref: 'pier', style: 'analyze' }],
    [{ type: 'reference', range, ref: 'pier', style: 'look' }],
    [{ type: 'broll', placements: [{ ref: 'img-1', start: 120, frames: 24, inFrame: 0 }] }],
  ])
  expect(props.assist).not.toHaveBeenCalled()
})
