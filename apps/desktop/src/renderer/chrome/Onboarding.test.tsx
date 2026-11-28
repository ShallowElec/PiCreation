import type { LibraryItem } from '@picreation/plugin-api'
import type { Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { Onboarding } from './Onboarding'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const model = (id: string, backend: string) => ({ id, name: id, backend, tiers: [], capabilities: ['text-to-image'] })
const engine: LibraryItem = { id: 'engine', kind: 'engine', name: '引擎', state: 'installed', active: true }

/** A first run on a backend with a library of `items`, beside a platform that lacks its key and a backend that has not started. */
function firstRun(items: LibraryItem[], local: string[]) {
  const session = {
    document: { nodes: {}, edges: {} },
    rev: 0,
    runs: [],
    backend: {
      id: 'local',
      ready: local.length > 0,
      library: { items },
      models: [...local.map((id) => model(id, 'local')), model('cloud-a', 'cloud'), model('slow-a', 'starting')],
      backends: [
        { id: 'local', ready: local.length > 0 },
        { id: 'cloud', ready: true, missing: 'API 密钥' },
        { id: 'starting', ready: false },
      ],
    },
    components: [],
    models: { models: [], found: [] },
    contributions: { entries: [] },
    principal: { scopes: ['view', 'manage'] },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

const none = () => undefined

it.each([
  ['the models that can run', ['sketch', 'paint'], '模型2 个可用'],
  ['none when only models without an engine or a key are offered', [], '模型未安装'],
])('the star map counts %s', (_, local, said) => {
  const page = mount(<Onboarding store={firstRun([engine], local)} onFirstPicture={none} onDone={none} />)
  expect(page.text()).toContain(said)
})

it.each([
  ['while one runs', { ...engine, state: 'downloading', active: false }, true],
  ['not while none runs', { ...engine, state: 'available', active: false, recommended: true }, false],
] as const)('the star map says downloads go on in the background only %s', (_, item, said) => {
  const page = mount(<Onboarding store={firstRun([item], [])} onFirstPicture={none} onDone={none} />)
  expect(page.text().includes('下载在后台进行')).toBe(said)
})
