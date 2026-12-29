import { emptyCut, type Cut } from '@picreation/kernel/shared/timeline'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { CreateTranscript } from './CreateTranscript'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const original: Cut = {
  ...emptyCut('cut'),
  sounds: [
    {
      id: 'voice',
      track: 'dialogue',
      start: 24,
      frames: 96,
      source: { kind: 'audio', name: '旁白', asset: `${'a'.repeat(64)}.wav`, duration: 4 },
      inFrame: 0,
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
    },
  ],
  captions: [
    { id: 'title', lane: 1, text: '片头', start: 0, frames: 36 },
    { id: 'later', text: '回家', start: 96, frames: 12 },
    { id: 'line', text: '出发', start: ['voice', 12], frames: 12 },
    { id: 'other', text: '出发', start: ['voice', 24], frames: 12 },
  ],
}

function open(cut: Cut = original) {
  const props = { onSeek: vi.fn(), onInspect: vi.fn(), onImportCaptions: vi.fn(), propose: vi.fn() }
  const tab = (value: Cut) => <CreateTranscript {...props} cut={value} busy={false} readOnly={false} />
  const page = mount(tab(cut))
  const choose = (name: string) => page.fire('click', `选择字幕 ${name}`, {}, { type: 'checkbox', checked: true })
  return { ...props, page, choose, show: (value: Cut) => page.show(tab(value)) }
}

it('seeks and opens the exact played fragment for correction without offering titles as speech', async () => {
  const { page, onSeek, onInspect } = open()
  expect(page.text()).not.toContain('片头')
  await page.click('定位字幕 00:00:01:12 出发')
  await page.click('校对字幕 00:00:02:00 出发')
  expect(onSeek).toHaveBeenCalledWith(36)
  expect(onInspect).toHaveBeenCalledWith('other')
})

it('proposes the selected time spans in timeline order even across searches and omits a selected destination', async () => {
  const { page, propose, choose } = open()
  await choose('00:00:04:00 回家')
  await page.type('查找字幕', '出发')
  expect(page.text()).toContain('1 句不在搜索结果中')
  await page.fire('change', '移动到', {}, { value: 'line' })
  await page.click('预览移动')
  expect(propose).toHaveBeenLastCalledWith({ type: 'transcript', ids: ['later'], action: 'move', before: 'line' })
  await choose('00:00:01:12 出发')
  await page.click('预览移动')
  expect(propose).toHaveBeenLastCalledWith({ type: 'transcript', ids: ['line', 'later'], action: 'move' })
  await page.click('预览删除')
  expect(propose).toHaveBeenLastCalledWith({ type: 'transcript', ids: ['line', 'later'], action: 'delete' })
})

it('drops a pending deletion if the same words have moved on their linked sound', async () => {
  const { page, choose, propose, show } = open()
  await choose('00:00:01:12 出发')
  show({ ...original, sounds: [{ ...original.sounds[0]!, start: 0 }] })
  await page.click('预览删除')
  expect(propose).not.toHaveBeenCalled()
})

it('routes a title-only cut to its real audio inspector or subtitle import without launching a job', async () => {
  const { page, onInspect, onImportCaptions, propose } = open({ ...original, captions: [original.captions[0]!] })
  await page.click('前往转写与字幕')
  expect(onInspect).toHaveBeenCalledWith('voice')
  await page.click('导入 SRT / VTT 字幕')
  expect(onImportCaptions).toHaveBeenCalledOnce()
  expect(propose).not.toHaveBeenCalled()
})
