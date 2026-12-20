import type { Preferences, Session } from '@picreation/kernel/shared/api'
import { defaultPreferences } from '@picreation/kernel/shared/prefs'
import { expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { Motion } from './Motion'
import { ANIMATION_IDS, SETTINGS } from './settingsIndex'

// The page's modules read the window at import; React checks it for a focused iframe on each commit.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, matchMedia: () => ({ matches: false }) })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock('@picreation/starry', () => ({
  StarField: class {
    destroy() {}
  },
}))

it('offers mutually exclusive canvas backgrounds and device-only storage', async () => {
  const preferences: Preferences = defaultPreferences('1.0.0')
  const store = new Store(
    { runs: [], app: { version: '1.0.0' }, preferences, principal: { account: 'test', id: 'test' } } as unknown as Session,
    { state: 'idle' },
  )
  const page = mount(<Motion store={store} />)
  expect(page.text()).toContain('画布背景')
  expect(page.text()).toContain('本机保存，按用户区分，不随项目分享。')
  expect(
    page
      .tagged('button')
      .filter((button) => button.role === 'radio')
      .slice(0, 3)
      .map((button) => button['aria-checked']),
  ).toEqual([true, false, false])
  await page.click('星空')
  expect(store.state.background.kind).toBe('sky')
  await page.click('纯色')
  expect(store.state.background.kind).toBe('solid')
  await page.type('背景亮度', '140')
  expect(page.styleOf('backdrop-preview')?.filter).toBe('brightness(140%)')
  await page.fire('pointerup', '背景亮度')
  expect(store.state.background.brightness).toBe(140)
})

it('with the speed off, greys every animation’s switch in place as 已停用, shown off and still reached by the keyboard, its tip saying why', () => {
  const preferences: Preferences = { ...defaultPreferences('1.0.0'), motion: 'off' }
  const store = new Store({ runs: [], app: { version: '1.0.0' }, preferences } as unknown as Session, { state: 'idle' })
  const page = mount(<Motion store={store} />)
  const labels = new Set(ANIMATION_IDS.map((id) => SETTINGS[`still.${id}`].label))
  const effects = page.tagged('button').filter((b) => labels.has(String(b['aria-label'])))
  expect(effects).toHaveLength(labels.size)
  for (const effect of effects) {
    expect(effect).toMatchObject({ 'aria-disabled': 'true', 'data-tip': '已停用：动画速度已关闭' })
    expect(effect).not.toHaveProperty('disabled')
    expect(effect['aria-checked']).not.toBe('true')
  }
})
