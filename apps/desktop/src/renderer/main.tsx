import '@picreation/starry/tokens.css'
import './shell.css'
import './canvas2d.css'
import './collaboration/collaboration.css'
import './ui/ui.css'
import './home/home.css'
import { chineseIssues } from '@picreation/plugin-api/issues'
import { StrictMode, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { wordsOf } from '../shared/failure'
import { logFrom } from './actions/commands'
import { hearDrafts } from './actions/image'
import { hearAdded } from './actions/text'
import { hearExports, importedReport } from './actions/projects'
import { Canvas } from './canvas/Canvas'
import { AwaitedPicture } from './canvas/hooks/useAwaitedStart'
import { Navigation } from './canvas/navigation'
import { View } from './canvas/view'
import { useViewReport } from './canvas/viewReport'
import { keepDrafts } from './canvas/hooks/useDraft'
import { ExportRecord } from './film/ExportDialog'
import { followExports } from './film/exports'
import { FilmWorkspace } from './film/FilmWorkspace'
import { resumeEdits } from './film/project'
import { SaveProblem } from './film/SaveProblem'
import { reconnect } from './bridge'
import { ConnectionNotice, ProjectClosed, SignedOut, StartFailed } from './chrome/ConnectionNotice'
import { Corners } from './chrome/Corners'
import { LeaveQuestion } from './chrome/LeaveQuestion'
import { CollaborationProvider } from './collaboration/Collaboration'
import { FileBrowser } from './chrome/FileBrowser'
import { Header } from './chrome/Header'
import { ProjectsHome } from './home/ProjectsHome'
import { saveBeforeLeaving } from './leave'
import { motionOff, setMotion } from './motion'
import { Stage } from './places/Stage'
import { keepPluginModules } from './plugins/load'
import { Tips } from './popover'
import { shell } from './shell'
import { connect, useStore, type Store } from './store'
import { StoryEditor } from './storyboard/StoryEditor'
import { OnServer } from './ui/labels'

/** A workspace beside the canvas, which reports what is open in it as the canvas reports its own view. */
function Beside({ store, view, children }: { store: Store; view: View; children: ReactNode }) {
  const selected = useStore(store, (s) => s.selected)
  useViewReport({ store, view, selected, free: () => null })
  return children
}

function App({ store }: { store: Store }) {
  const [view] = useState(() => new View())
  const [navigation] = useState(() => new Navigation(view, () => store.settled()))
  const online = useStore(store, (s) => s.online)
  const paused = useStore(store, (s) => s.paused)
  const server = useStore(store, (s) => s.server !== undefined)
  const closed = useStore(store, (s) => s.closed)
  const signedOut = useStore(store, (s) => s.signedOut)
  const root = useStore(store, (s) => s.principal.root)
  const home = useStore(store, (s) => s.home)
  const workspace = useStore(store, (s) => s.workspace)
  if (signedOut) return <SignedOut server={server} why={signedOut} />
  if (closed !== null) return <ProjectClosed reason={closed} />
  return (
    <OnServer value={server}>
      <CollaborationProvider store={store}>
        <Stage store={store}>
          {home ? (
            <ProjectsHome store={store} />
          ) : (
            <>
              <Header store={store} />
              {workspace === 'canvas' ? (
                <Canvas store={store} view={view} navigation={navigation} />
              ) : (
                <Beside store={store} view={view}>
                  {workspace === 'edit' ? <FilmWorkspace store={store} /> : <StoryEditor store={store} mode={workspace} view={view} />}
                </Beside>
              )}
            </>
          )}
        </Stage>
        <Corners store={store} view={view} navigation={navigation} />
      </CollaborationProvider>
      {(home || workspace !== 'canvas') && <AwaitedPicture store={store} />}
      <ExportRecord store={store} />
      <SaveProblem store={store} />
      <LeaveQuestion />
      <FileBrowser root={root} />
      <ConnectionNotice online={online} paused={paused} reconnect={reconnect} />
      <Tips />
    </OnServer>
  )
}

// The page shows faults its own checks find, such as a recipe file that does not fit, in Chinese like the kernel's.
chineseIssues()

const root = document.getElementById('root')
if (!root) throw new Error('index.html has no #root element')
const imported = importedReport()
const store = await connect({ imported: imported !== null }).catch((error: unknown) => {
  // Nothing to show without the kernel; the page says why instead of staying blank.
  createRoot(root).render(<StartFailed why={wordsOf(error)} />)
  throw error
})
// The sample board opens to be looked at: what its pictures lack waits until one of them is run.
store.set({ quietSample: imported?.sample === true })
// The page's own lines go to the log only from a page that may write it, which its store tells, and what a failure
// leads to opens on it.
logFrom(store)
saveBeforeLeaving(store)
resumeEdits(store)
keepDrafts(store)
followExports(store, localStorage)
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
createRoot(root).render(
  <StrictMode>
    <App store={store} />
  </StrictMode>,
)
