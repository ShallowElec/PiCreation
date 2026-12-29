import type { MediaEntry } from '@picreation/kernel/shared/filmCreation'
import type { Box } from '@picreation/kernel/shared/finish'
import { emptyCut, type Cut, type FilmClip, type Overlay } from '@picreation/kernel/shared/timeline'
import { afterEach, expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { openProject } from '../fakeProject'
import { makePicture } from './assemble'
import type { StudioTab } from './productionJob'
import { StudioVideo } from './StudioVideo'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
afterEach(() => vi.restoreAllMocks())

const still: MediaEntry = {
  ref: 'patch',
  description: '红瓦',
  uses: [],
  source: { kind: 'image', asset: `${'e'.repeat(64)}.png`, name: '屋顶' },
}
const clip = (id: string): FilmClip => ({
  ...makePicture(24, { kind: 'video', asset: `${id.repeat(64)}.mp4`, duration: 1, width: 640, height: 480, name: id }),
  id,
})
const sticker: Overlay = { ...makePicture(24, still.source), id: 'stamp', source: still.source, start: 35, frames: 8, lane: 1 }
const cut: Cut = {
  ...emptyCut('edit'),
  clips: [
    clip('a'),
    { ...clip('b'), effects: [{ type: 'flipX' }, { type: 'blur', amount: 0.5, disabled: true }, { type: 'mosaic', amount: 1 }] },
    { ...clip('c'), excluded: true },
    clip('d'),
  ],
  captions: [
    { id: 'earlier', start: 0, frames: 24, text: '退潮' },
    { id: 'cue', start: ['b', 9], frames: 8, text: '归来' },
  ],
  overlays: [sticker],
}
const box: Box = [0.25, 0, 0.75, 0.5]

function open(value = cut, scopes = ['view', 'edit', 'own', 'run'], server = false) {
  const { store } = openProject([], undefined, { principal: { id: 'me', scopes }, ...(server && { server: {} }) })
  const props = {
    store,
    cut: value,
    frame: 28,
    selectedIds: ['b'],
    box,
    busy: false,
    readOnly: false,
    media: [still, { ...still, ref: 'other', source: clip('a').source! }],
    onSeek: vi.fn(),
    onBox: vi.fn(),
    onInspect: vi.fn(),
    propose: vi.fn<StudioTab['propose']>(),
  }
  const page = mount(<StudioVideo {...props} />)
  const choose = (name: string, value: string) => page.fire('change', name, {}, { value })
  return { props, page, choose }
}

it.each(['deflicker', 'stabilize', 'denoise', 'sharpen'])(
  'applies the chosen %s strength to the current selection only when editable',
  async (action) => {
    const { props, page, choose } = open()
    await choose('增强方式', action)
    await choose('增强强度', '4')
    for (const state of [{ busy: true }, { blocked: '未连接' }, { readOnly: true }, { selectedIds: ['a'] }]) {
      page.show(<StudioVideo {...props} {...state} />)
      await page.click('预览增强')
    }
    expect(props.propose.mock.calls).toEqual([[{ type: 'enhance', id: 'a', action, strength: 4 }]])
  },
)

it('rejects an ambiguous region for both tracking and matte when a masked flip changes the source coordinates', async () => {
  const { props, page, choose } = open({
    ...cut,
    clips: [clip('a'), { ...clip('b'), effects: [{ type: 'flipY', mask: { shape: 'ellipse', x: 0.5, y: 0.5, width: 0.3, height: 0.3 } }] }],
  })
  await choose('跟随目标', 'cue')
  await page.click('预览跟踪')
  await page.click('预览抠像与修补')
  expect(page.text()).toContain('翻转效果')
  expect(props.propose).not.toHaveBeenCalled()
})

it('bridges the next playing main clip, not an excluded neighbour, and refuses fractional or overlong patches', async () => {
  const { props, page, choose } = open()
  await choose('增强方式', 'bridge')
  await page.click('定位切点')
  expect(props.onSeek).toHaveBeenCalledWith(48)
  for (const bad of ['2.5', '48']) {
    await page.type('衔接帧数', bad)
    await page.click('预览增强')
  }
  await page.type('衔接帧数', '7')
  await page.click('预览增强')
  expect(props.propose.mock.calls).toEqual([[{ type: 'enhance', id: 'b', action: 'bridge', next: 'd', frames: 7 }]])
})

it('keeps interpolation distinct from extending a clip and checks the rate against both the cut and the model ceiling', async () => {
  const { props, page, choose } = open()
  await choose('增强方式', 'interpolate')
  for (const fps of ['24', '121', '60']) {
    await page.type('素材帧率', fps)
    await page.click('预览增强')
  }
  await choose('播放速度', '2')
  await page.type('素材帧率', '24')
  await page.click('预览增强')
  expect(props.propose.mock.calls).toEqual([
    [{ type: 'enhance', id: 'b', action: 'interpolate', fps: 60 }],
    [{ type: 'enhance', id: 'b', action: 'interpolate', slow: 2, fps: 24 }],
  ])
})

it('keeps optional Real-ESRGAN local without disabling ordinary filters on a server project', async () => {
  const { props, page, choose } = open(cut, undefined, true)
  await choose('增强方式', 'upscale')
  expect(page.text()).toContain('仅可在本机项目中运行')
  await page.click('预览增强')
  await choose('增强方式', 'denoise')
  await page.click('预览增强')
  expect(props.propose.mock.calls).toEqual([[expect.objectContaining({ type: 'enhance', action: 'denoise', id: 'b' })]])
})

it('requires generation rights for a new derived file, not for changing an existing effect mask', async () => {
  const { props, page, choose } = open(cut, ['view', 'edit', 'own'])
  await page.click('预览增强')
  await page.click('预览抠像与修补')
  await choose('跟随对象', 'effect')
  await choose('跟随目标', '2')
  await page.click('预览跟踪')
  expect(props.propose.mock.calls).toEqual([[{ type: 'followMotion', action: 'effect', id: 'b', index: 2, frame: 28, box }]])
})

it('checks the native model input size even for 2× and does not silently retarget a removed source', async () => {
  const huge = { ...clip('b'), source: { ...clip('b').source!, width: 3840, height: 2160 } }
  const { props, page, choose } = open({ ...cut, clips: [clip('a'), huge] })
  await choose('增强方式', 'upscale')
  expect(page.text()).toContain('Real-ESRGAN')
  await page.click('预览增强')
  await choose('处理片段', 'a')
  await choose('增强方式', 'upscale')
  await choose('放大倍数', '4')
  await page.click('预览增强')
  page.show(<StudioVideo {...props} cut={{ ...cut, clips: [clip('b')] }} />)
  await page.click('预览增强')
  expect(props.propose.mock.calls).toEqual([[{ type: 'enhance', id: 'a', action: 'upscale', scale: 4 }]])
})

it('anchors tracking to the monitor frame, but lets a later overlapping cue follow even a protected source without generating files', async () => {
  const { props, page, choose } = open({ ...cut, locked: ['picture'], clips: [clip('a'), { ...clip('b'), protected: true }] }, [
    'view',
    'edit',
    'own',
  ])
  page.show(<StudioVideo {...props} box={undefined} />)
  await page.click('框选区域')
  expect(props.onBox).toHaveBeenCalledOnce()
  expect(page.text()).not.toContain('退潮')
  await choose('跟随目标', 'cue')
  await page.click('预览跟踪')
  page.show(<StudioVideo {...props} frame={48} />)
  await page.click('预览跟踪')
  page.show(<StudioVideo {...props} />)
  await page.type('水平偏移（%）', '-15')
  await page.type('垂直偏移（%）', '30')
  await page.click('预览跟踪')
  await page.click('预览增强')
  await page.click('预览抠像与修补')
  expect(props.propose.mock.calls).toEqual([
    [{ type: 'followMotion', action: 'caption', id: 'b', frame: 28, box, target: 'cue', offsetX: -0.15, offsetY: 0.3 }],
  ])
})

it('tracks an overlapping overlay or an active effect by its original stack index and never edits a locked target', async () => {
  const { props, page, choose } = open()
  await choose('跟随对象', 'sticker')
  await choose('跟随目标', 'stamp')
  await page.click('预览跟踪')
  await choose('跟随对象', 'effect')
  await choose('跟随目标', '2')
  await page.click('预览跟踪')
  page.show(<StudioVideo {...props} cut={{ ...cut, locked: ['picture'] }} />)
  await page.click('预览跟踪')
  expect(props.propose.mock.calls).toEqual([
    [{ type: 'followMotion', action: 'sticker', id: 'b', frame: 28, box, target: 'stamp', offsetX: 0, offsetY: 0 }],
    [{ type: 'followMotion', action: 'effect', id: 'b', frame: 28, box, index: 2 }],
  ])
})

it('maps a seed inside the selection to the monitor, then drops it when inpainting a fixed patch', async () => {
  const { props, page, choose } = open()
  await choose('局部处理', 'background')
  await page.type('框内横向位置（%）', '25')
  await page.type('框内纵向位置（%）', '75')
  await page.type('羽化（像素）', '0')
  await page.click('预览抠像与修补')
  await choose('局部处理', 'remove')
  await page.fire('click', '跟踪选区', {}, { type: 'checkbox', checked: false })
  await page.click('预览抠像与修补')
  expect(props.propose.mock.calls).toEqual([
    [{ type: 'matte', action: 'background', id: 'b', frame: 28, box, track: true, feather: 0, seed: { x: 0.375, y: 0.375 } }],
    [{ type: 'matte', action: 'remove', id: 'b', frame: 28, box, track: false, feather: 0 }],
  ])
})

it('paints a still overlay only with an available project image ref and never attempts motion tracking on it', async () => {
  const { props, page, choose } = open()
  await choose('处理片段', 'stamp')
  expect(props.onSeek).toHaveBeenCalledWith(35)
  page.show(<StudioVideo {...props} frame={35} />)
  await choose('局部处理', 'repaint')
  for (const ref of ['other', 'patch']) {
    await choose('修补图片', ref)
    await page.click('预览抠像与修补')
  }
  page.show(<StudioVideo {...props} frame={35} media={[]} />)
  await page.click('预览抠像与修补')
  expect(props.propose.mock.calls).toEqual([
    [{ type: 'matte', action: 'repaint', id: 'stamp', frame: 35, box, track: false, feather: 2, ref: 'patch' }],
  ])
})
