import '@picreation/starry/tokens.css'
import './shell.css'
import './canvas2d.css'
import './ui/ui.css'
import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Canvas } from './canvas/Canvas'
import { Navigation } from './canvas/navigation'
import { View } from './canvas/view'
import { ConnectionNotice, ProjectClosed } from './chrome/ConnectionNotice'
import { Corners } from './chrome/Corners'
import { FileBrowser } from './chrome/FileBrowser'
import { motionOff, setMotion } from './motion'
import { Stage } from './places/Stage'
import { keepPluginModules } from './plugins/load'
import { shell } from './shell'
import { connect, useStore, type Store } from './store'
import { OnServer } from './ui/labels'

function App({ store }: { store: Store }) {
  const [view] = useState(() => new View())
  const [navigation] = useState(() => new Navigation(view))
  const online = useStore(store, (s) => s.online)
  const paused = useStore(store, (s) => s.paused)
  const server = useStore(store, (s) => s.server !== undefined)
  const closed = useStore(store, (s) => s.closed)
  if (closed !== null) return <ProjectClosed reason={closed} />
  return (
    <OnServer value={server}>
      <Stage store={store} view={view}>
        <Canvas store={store} view={view} navigation={navigation} />
      </Stage>
      <Corners store={store} view={view} navigation={navigation} />
      <FileBrowser />
      <ConnectionNotice online={online} paused={paused} />
    </OnServer>
  )
}

const root = document.getElementById('root')
if (!root) throw new Error('index.html has no #root element')
const store = await connect().catch((error: unknown) => {
  // Nothing to show without the kernel; the page says why instead of staying blank.
  root.textContent = error instanceof Error ? error.message : String(error)
  throw error
})
let updating = ''
// Motion preferences reach every animation through one module; CSS reads whether anything moves from the page. The
// shell hears the update preferences only when they change, since telling it starts a check.
const applyPreferences = () => {
  const { motion, still, updateChannel, autoUpdate, canvas2d } = store.state.preferences
  setMotion({ motion, still })
  document.documentElement.dataset['motion'] = motionOff() ? 'off' : 'on'
  // The 2D canvas's tokens and ground (canvas2d.css) apply only under this mark, so the old canvas looks as it did.
  document.documentElement.toggleAttribute('data-canvas2d', canvas2d)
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
