import type { Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import type { Cut } from '@picreation/kernel/shared/timeline'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { ImportCaptions } from './ImportCaptions'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const cut: Cut = {
  id: 'cut',
  name: '初剪',
  fps: 24,
  width: 1920,
  height: 1080,
  clips: [
    { id: 'picture', name: '防波堤', inFrame: 0, frames: 120, speed: 1, fit: 'cover', transition: 'cut', transitionFrames: 0, volume: 1 },
  ],
  sounds: [],
  captions: [],
  locked: [],
  muted: [],
  solo: [],
  sync: [],
}

function render(current = cut) {
  const onChange = vi.fn()
  const store = new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' })
  return { store, onChange, page: mount(<ImportCaptions store={store} cut={current} onChange={onChange} />) }
}

it('checks pasted subtitle content before importing it and preserves multiline text', async () => {
  const { onChange, page } = render()
  await page.type('字幕内容', '1\n00:00:01,500 --> 00:00:03,000\n潮水正在\n退去。')
  await page.click('检查字幕')
  expect(page.text()).toContain('SRT · 1 条')
  expect(onChange).not.toHaveBeenCalled()
  await page.click('确认导入')
  expect(onChange).toHaveBeenCalledWith(
    expect.objectContaining({ captions: [expect.objectContaining({ start: 36, frames: 36, text: '潮水正在\n退去。', review: true })] }),
  )
})

it('says how many cues it leaves out', async () => {
  const { page } = render()
  await page.type('字幕内容', '1\n00:00:00,000 --> 00:00:01,000\n潮声\n\n2\n00:00:01,000 --> 00:00:02,000\n')
  await page.click('检查字幕')
  expect(page.text()).toContain('SRT · 1 条 · 跳过 1 条')
})

it('requires an explicit replace confirmation when captions already exist and lets the user cancel before changing them', async () => {
  const existing: Cut = { ...cut, captions: [{ id: 'old', start: 0, frames: 24, text: '旧字幕' }] }
  const { onChange, page } = render(existing)
  await page.type('字幕内容', '1\n00:00:00,000 --> 00:00:01,000\n新字幕')
  await page.click('检查字幕')
  expect(page.text()).toContain('已有 1 条字幕')
  await page.click('替换')
  expect(onChange).not.toHaveBeenCalled()
  await page.click('取消')
  expect(onChange).not.toHaveBeenCalled()
  await page.click('检查字幕')
  await page.click('替换')
  await page.click('确认替换')
  expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ captions: [expect.objectContaining({ text: '新字幕' })] }))
})

it('shows locked and timing errors without modifying the cut', async () => {
  const locked = render({ ...cut, locked: ['captions'] })
  expect(locked.page.text()).toContain('字幕轨已锁定')
  expect(locked.page.tagged('textarea')[0]).toEqual(expect.objectContaining({ disabled: '' }))

  const outOfRange = render()
  await outOfRange.page.type('字幕内容', '1\n00:00:05,000 --> 00:00:06,000\n太晚')
  await outOfRange.page.click('检查字幕')
  expect(outOfRange.page.text()).toContain('超出画面时长')
  expect(outOfRange.onChange).not.toHaveBeenCalled()
})

it('invalidates a prepared preview when the cut changes before confirmation', async () => {
  const { store, onChange, page } = render()
  await page.type('字幕内容', '1\n00:00:00,000 --> 00:00:01,000\n潮声')
  await page.click('检查字幕')
  page.show(
    <ImportCaptions
      store={store}
      cut={{ ...cut, fps: 30, clips: [{ ...cut.clips[0]!, frames: 48 }], locked: ['captions'] }}
      onChange={onChange}
    />,
  )
  await page.settle()

  expect(page.text()).toContain('字幕预览已失效')
  expect(page.said()).not.toContain('确认导入')
  expect(onChange).not.toHaveBeenCalled()
})
