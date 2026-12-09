import type { Preferences, Session } from '@picreation/kernel/shared/api'
import { defaultPreferences } from '@picreation/kernel/shared/prefs'
import { expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { Motion } from './Motion'
import { ANIMATION_IDS, SETTINGS } from './settingsIndex'

// The page's modules read the window at import; React checks it for a focused iframe on each commit.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

it('names the star field’s switch, on its row and when read out, for what it does: keep the stars always', () => {
  const preferences: Preferences = defaultPreferences('1.0.0')
  const store = new Store({ runs: [], app: { version: '1.0.0' }, preferences } as unknown as Session, { state: 'idle' })
  const page = mount(<Motion store={store} />)
  expect(page.text()).toContain('始终显示星空')
  expect(page.said()).toContain('始终显示星空')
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
