import '@picreation/starry/tokens.css'
import './shell.css'
import './canvas2d.css'
import './collaboration/collaboration.css'
import './ui/ui.css'
import './chrome/settings/plugins.css'
import './home/home.css'
import './activity/activity.css'
import { chineseIssues } from '@picreation/plugin-api/issues'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { wordsOf } from '../shared/failure'
import { App } from './App'
import { bindPage } from './actions/commands'
import { hearDrafts } from './actions/image'
import { hearAdded } from './actions/text'
import { hearExports, importedReport } from './actions/projects'
import { keepDrafts } from './canvas/hooks/useDraft'
import { hearFaults } from './faults'
import { followExports, hearHandoffs } from './film/exports'
import { resumeEdits } from './film/project'
import { StartFailed } from './chrome/ConnectionNotice'
import { saveBeforeLeaving } from './leave'
import { motionOff, setMotion } from './motion'
import { keepPluginModules } from './plugins/load'
import { startAsked } from './pages'
import { shell } from './shell'
import { browserStorage } from './state/persistence'
import { connect } from './store'

// The page shows faults its own checks find, such as a recipe file that does not fit, in Chinese like the kernel's.
chineseIssues()

const element = document.getElementById('root')
if (!element) throw new Error('index.html has no #root element')
const root = createRoot(element)
const imported = importedReport()
try {
  const store = await connect({ imported: imported !== null })
  // The sample board opens to be looked at: what its pictures lack waits until one of them is run.
  store.set({ quietSample: imported?.sample === true })
  startAsked(store)
  // Page commands and log messages need an owner before any edits resume.
  bindPage(store)
  hearFaults()
  saveBeforeLeaving(store)
  resumeEdits(store)
  keepDrafts(store)
  followExports(store, browserStorage('localStorage'))
  hearHandoffs()
  hearExports()
  hearDrafts(store)
  hearAdded(store)
  let updating = ''
  // Motion preferences reach every animation through one module; CSS reads whether anything moves from the page. The
  // shell hears the update preferences only when they change, since telling it starts a check.
  const applyPreferences = () => {
    const { motion, still, updateChannel, autoUpdate } = store.state.preferences
    setMotion({ motion, still })
    document.documentElement.dataset['motion'] = motionOff() ? 'off' : 'on'
    if (`${updateChannel}/${autoUpdate}` === updating) return
    updating = `${updateChannel}/${autoUpdate}`
    void shell?.configureUpdates({ updateChannel, autoUpdate })
  }
  applyPreferences()
  store.subscribe(applyPreferences)
  store.subscribe(() => keepPluginModules(store.state.plugins.plugins))
  root.render(
    <StrictMode>
      <App store={store} />
    </StrictMode>,
  )
} catch (error) {
  // Nothing to show without the kernel, or with something wrong before the first page; it says why instead of staying blank.
  root.render(<StartFailed why={wordsOf(error)} />)
  throw error
}
