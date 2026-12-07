import { KINDS, type Contributes, type Kind } from '@picreation/plugin-api'
import type { Contribution, Session } from '@picreation/kernel/shared/api'
import { APP_COMMANDS, APP_KEYBINDINGS } from '@picreation/kernel/shared/appContributions'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { Keys } from './Keys'

// The page's modules read the window and location at import; React checks the window for a focused iframe on each commit.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

/** The index entries of the app's own commands and keys, as the kernel's index lists them. */
const entries = (Object.keys({ commands: 0, keybindings: 0 }) as Kind[]).flatMap((kind) =>
  (KINDS[kind].entries as (v: unknown) => { id: string; data: unknown }[])(
    ({ commands: [...APP_COMMANDS], keybindings: APP_KEYBINDINGS } as Contributes)[kind],
  ).map(({ id, data }) => ({ plugin: APP, version: '1.0.0', enabled: true, builtIn: true, kind, id, data }) as Contribution),
)

it('lists a gesture that does what a command does in that command’s row, beside its key', async () => {
  const session = {
    runs: [],
    contributions: { entries },
    plugins: { plugins: [] },
    preferences: { keys: {} },
    principal: { scopes: ['view', 'edit', 'run'] },
  }
  const page = mount(<Keys store={new Store(session as unknown as Session, { state: 'idle' })} />)
  await page.type('搜索快捷键', '双击卡片上的画面')
  expect(page.text()).toContain('聚焦所选图片')
  expect(page.text()).toContain('Enter')
})
