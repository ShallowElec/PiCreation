import type { ImportReport, Session } from '@picreation/kernel/shared/api'
import type { LibraryModel } from '@picreation/kernel/shared/models'
import { TEXT } from '@picreation/kernel/shared/text'
import { expect, it, vi } from 'vitest'
import { PromptWith } from './canvas/CardControls'
import { View } from './canvas/view'
import { Header } from './chrome/Header'
import { ImportNotice } from './chrome/ImportNotice'
import { Problem } from './chrome/settings/Machines'
import { ModelLine, ModelTile } from './chrome/settings/Models'
import { mount } from './fakeDom'
import { Store } from './store'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

/** A page on project 灯塔 holding text 海景, which says `一座灯塔`. */
const store = () =>
  new Store(
    {
      saved: { state: 'saved' },
      runs: [],
      asks: [],
      questions: [],
      backend: { models: [], backends: [] },
      downloads: { downloads: [] },
      history: {},
      llmSpent: [],
      spent: [],
      document: { nodes: { t: { id: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '海景', text: '一座灯塔' } } }, edges: {} },
      project: { name: '灯塔', dir: '/projects/lighthouse' },
      app: { projects: '/data/picreation/projects' },
      plugins: { plugins: [], problems: [] },
      contributions: { entries: [] },
      preferences: {},
      principal: { scopes: ['view', 'edit', 'own'] },
    } as unknown as Session,
    { state: 'idle' },
  )

const model = {
  id: 'm',
  name: 'FLUX.1 dev',
  kind: 'model',
  state: 'ready',
  source: 'imported',
  locations: ['/models/flux.safetensors'],
  machines: [{ machine: null, present: true }],
  size: 23.8e9,
  runsOn: [],
  capabilities: ['text-to-image'],
  favourite: false,
} as LibraryModel
const picked = {
  model,
  names: { backends: new Map(), families: new Map(), machines: new Map(), info: { backends: [] }, envs: [] },
  selected: false,
  onSelect: () => undefined,
  onEngines: () => undefined,
}

const report: ImportReport = {
  dir: '/projects/lighthouse',
  name: '灯塔',
  pictures: 0,
  models: [],
  plugins: [{ id: 'acme.glow', version: '1.0.0', installed: false }],
}

// Each of these is read out by words its tip repeats or adds to: given as its description, the tip's words are not
// read again as part of its name (shell.css).
it.each([
  ['a model’s name on its card', () => mount(<ModelTile {...picked} />), 'model-name'],
  ['a model’s name in the list', () => mount(<ModelLine {...picked} />), 'model-name'],
  [
    'a machine’s error its lines cut',
    async () => {
      const page = mount(<Problem why="连接被拒绝" />)
      await page.fire('pointerover', 'machine-problem', {}, { scrollHeight: 120, clientHeight: 80 })
      return page
    },
    'machine-problem',
  ],
  [
    'the text a prompt takes words from',
    () => mount(<PromptWith store={store()} from="t" mode="after" prompt="海边的灯塔" settings={[]} own={null} />),
    'prompt-snippet-name',
  ],
  [
    'why the project could not be saved',
    () => {
      const failing = store()
      failing.set({ saved: { state: 'failed', reason: '磁盘已满' } })
      return mount(<Header store={failing} />)
    },
    'save-why',
  ],
  [
    'a plugin an imported project lacks',
    () => mount(<ImportNotice store={store()} view={new View()} report={report} close={() => undefined} />),
    'import-need-name',
  ],
])('%s has its tip as its description, so it is read once', async (_, shown, name) => {
  const page = await shown()
  const tipped = ['span', 'p'].flatMap((tag) => page.tagged(tag)).find((a) => a.class?.split(' ').includes(name))
  expect(tipped?.['data-tip']).toBeTruthy()
  expect(tipped?.['aria-description']).toBe(tipped?.['data-tip'])
})
