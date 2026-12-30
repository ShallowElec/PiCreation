import { useState, type ReactNode } from 'react'
import { AgentsFrame } from './agent/AtWork'
import { useAgentFollow } from './agent/follow'
import { ProgressClock } from './agent/Progress'
import { QuestionSheet } from './ask/QuestionSheet'
import { reconnect } from './bridge'
import { Canvas } from './canvas/Canvas'
import { Boundary } from './canvas/Mount'
import { AwaitedPicture } from './canvas/hooks/useAwaitedStart'
import { Navigation } from './canvas/navigation'
import { View } from './canvas/view'
import { useViewReport } from './canvas/viewReport'
import { AskPanel } from './chrome/AskPanel'
import { ConnectionNotice, PageFailed, ProjectClosed, SignedOut } from './chrome/ConnectionNotice'
import { Corners } from './chrome/Corners'
import { FileBrowser } from './chrome/FileBrowser'
import { Header } from './chrome/Header'
import { LeaveQuestion } from './chrome/LeaveQuestion'
import { LibraryPanel } from './chrome/LibraryPanel'
import { Part } from './chrome/Part'
import { Sidebar } from './chrome/Sidebar'
import { CollaborationProvider } from './collaboration/Collaboration'
import { ExportRecord } from './film/ExportDialog'
import { FilmWorkspace } from './film/FilmWorkspace'
import { SaveProblem } from './film/SaveProblem'
import { ProjectsHome } from './home/ProjectsHome'
import { Stage } from './places/Stage'
import { Tips } from './popover'
import { useStore, type Store } from './store'
import { StoryEditor } from './storyboard/StoryEditor'
import { OnServer } from './ui/labels'

/** A workspace beside the canvas, which reports what is open in it as the canvas reports its own view. */
function Beside({ store, view, children }: { store: Store; view: View; children: ReactNode }) {
  const selected = useStore(store, (s) => s.selected)
  useViewReport({ store, view, selected, free: () => null })
  return children
}

/** A precise edit can arrive while the page that will show it is still unmounted. */
function Follow({ store }: { store: Store }) {
  useAgentFollow(store)
  return null
}
function Pages({ store }: { store: Store }) {
  const [view] = useState(() => new View())
  const [navigation] = useState(() => new Navigation(view, () => store.settled()))
  const online = useStore(store, (s) => s.online)
  const paused = useStore(store, (s) => s.paused)
  const server = useStore(store, (s) => s.server !== undefined)
  const closed = useStore(store, (s) => s.closed)
  const signedOut = useStore(store, (s) => s.signedOut)
  const root = useStore(store, (s) => s.principal.root)
  const home = useStore(store, (s) => s.home)
  const away = useStore(store, (s) => s.place.place !== 'canvas')
  const workspace = useStore(store, (s) => s.workspace)
  if (signedOut) return <SignedOut server={server} why={signedOut} />
  if (closed !== null) return <ProjectClosed reason={closed} />
  return (
    <OnServer value={server}>
      <CollaborationProvider store={store}>
        <Follow store={store} />
        <AgentsFrame store={store}>
          {(!home || away) && <Header store={store} />}
          <Sidebar store={store} />
          <Stage store={store}>
            {home ? (
              <Part id="page projects">
                <Beside store={store} view={view}>
                  <ProjectsHome store={store} />
                </Beside>
              </Part>
            ) : (
              <>
                {workspace !== 'edit' && <LibraryPanel store={store} />}
                {workspace === 'canvas' ? (
                  <Part id="page canvas" key="canvas">
                    <Canvas store={store} view={view} navigation={navigation} />
                  </Part>
                ) : (
                  // 剧本 and 分镜 are one editor, which stays as one turns to the other; failed, it is drawn anew for it.
                  <Part id={`page ${workspace}`} key={workspace === 'edit' ? 'edit' : 'story'} at={workspace}>
                    <Beside store={store} view={view}>
                      {workspace === 'edit' ? <FilmWorkspace store={store} /> : <StoryEditor store={store} mode={workspace} view={view} />}
                    </Beside>
                  </Part>
                )}
              </>
            )}
          </Stage>
        </AgentsFrame>
        <AskPanel store={store} />
        <Corners store={store} view={view} navigation={navigation} />
        <QuestionSheet store={store} />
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

/** The whole page. An error that no part of it keeps to itself (`Part`) leaves the way to load it anew, never an empty window. */
export const App = ({ store }: { store: Store }) => (
  <Boundary id="page" failed={(error) => <PageFailed error={error} />}>
    <ProgressClock store={store}>
      <Pages store={store} />
    </ProgressClock>
  </Boundary>
)
