/**
 * The library: one zoom level above the open project, where every project is an island in the same world and under the
 * same camera as the pictures were. Asked for, the canvas trades the project's camera for the library's, which shows the
 * same thing, and its pictures for their island's miniature, then flies out; flying into an island opens its project,
 * whose page then loads framed as the flight ended.
 */
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ProjectDocument } from '@picreation/core'
import { libraryThumbUrl, thumbUrl, type ProjectSummary } from '@picreation/kernel/shared/api'
import { miniatureOf } from '@picreation/kernel/shared/miniature'
import { steppedWidth, THUMB_WIDTHS } from '@picreation/kernel/shared/thumbs'
import * as act from '../../actions'
import { api } from '../../bridge'
import { openSharing } from '../../chrome/ExportCard'
import * as icon from '../../icons'
import { isEnter } from '../../keys'
import { holds, useStore, type Store } from '../../store'
import { Chip } from '../../ui/labels'
import { framing, toScreen, toWorld, type Camera, type Point, type Rect } from '../camera'
import type { View } from '../view'
import { islandsOf, newIsland, onIsland, overview, spareIsland, toLibraryCamera, toProjectCamera, type Island, type Placed } from './layout'
import { howManyIn, ProjectBar, projectBarSpot, Shared } from './ProjectBar'

const NOWHERE: Rect = { x: 0, y: 0, w: 0, h: 0 }
/** How long the flights out of a project and into an island take, before the motion preferences. */
const OUT_MS = 640
const IN_MS = 560

/** The library camera at the end of a flight into `island`: the camera the page of its project starts with. */
const landing = (island: Placed, bounds: Rect, view: View): Camera =>
  toLibraryCamera(framing(bounds.w > 0 && bounds.h > 0 ? bounds : null, view.viewport), island)

export interface LibraryState {
  /** The world shows the library, under its own camera, instead of the project. */
  shown: boolean
  islands: Island[]
  /** The folder of the island selected. */
  selected: string | null
  select(dir: string | null): void
  /** Flies into `island` and opens its project; the open project's island leads back to where the project was left. */
  open(island: Island): void
  /** Flies into a new island at `at`, in the library, and makes a new project. */
  create(at: Point): void
  /** Flies into a new island at `at`, in the library, and imports project file `file` as its project. */
  bring(file: File, at: Point): void
  /** The island of the project being made. */
  ghost: Placed | null
  /** Where the next project goes, which the library offers as a 新建项目 tile; null while it shows no islands. */
  spare: Rect | null
  /**
   * Drops a project from those opened last, one whose folder is gone or one outside the projects folder, with a toast
   * that offers 撤销.
   */
  forget(p: ProjectSummary): void
  /** Moves a project to the trash, with a toast that offers 撤销. */
  trash(p: ProjectSummary): void
  /** The folder of the island whose name is being edited. */
  renaming: string | null
  /** Starts editing the name of the island of `dir`, or stops without a change. */
  rename(dir: string | null): void
  /** Stops editing a name, renaming the project to `name` when it is a new one. */
  named(name: string): void
  /** Opens the card that shares the open project on a server, unfolded from `from`, the button pressed. */
  share(from: Element | null): void
  /** The page may change the open project, which cleaning up its files does. */
  editable: boolean
  /** The page may make a project, which is its person's own, whatever it may do to the open one. */
  creates: boolean
  /** The camera of the project behind the library: the star field follows it, so it never jumps when they trade. */
  projectCamera(): Camera
}

/**
 * The library's state for the canvas. It follows `store.state.library`: asked for, it calls `prepare`, which closes
 * what the project has open and may refuse, then flies out; no longer asked for, it flies back to where the project
 * was left. A flight the user takes over leaves the camera with them, in the library.
 */
export function useLibrary(store: Store, view: View, doc: ProjectDocument, prepare: () => boolean): LibraryState {
  // Read when the library is asked for, as the canvas is then.
  const ready = useRef(prepare)
  useLayoutEffect(() => {
    ready.current = prepare
  })
  const wanted = useStore(store, (s) => s.library)
  const project = useStore(store, (s) => s.project)
  const editable = useStore(store, (s) => holds(s, 'edit'))
  const creates = useStore(store, (s) => holds(s, 'own'))
  /** The project's camera when the library was entered; null while the project shows. */
  const [back, setBack] = useState<Camera | null>(null)
  const [summaries, setSummaries] = useState<ProjectSummary[]>([])
  const [selected, select] = useState<string | null>(null)
  const [renaming, rename] = useState<string | null>(null)
  const [ghost, setGhost] = useState<Placed | null>(null)
  /** The folders of projects taken off the list while their 撤销 is offered. */
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set())

  const islands = useMemo(() => {
    if (!back) return []
    const listed = summaries.find((s) => s.open)
    // The open project as the page has it, so its island holds what the canvas held a frame before.
    const current: ProjectSummary = {
      ...(listed ?? { key: '', modified: 0, format: 0, bytes: 0 }),
      dir: project.dir,
      name: project.name,
      open: true,
      ...miniatureOf(Object.values(doc.nodes)),
    }
    return islandsOf(
      summaries.filter((s) => !hidden.has(s.dir)),
      current,
    )
  }, [back, summaries, hidden, project, doc])
  const spare = useMemo(() => (islands.length ? spareIsland(islands) : null), [islands])
  const here = useRef<Island | null>(null)
  here.current = islands[0] ?? null

  const list = useCallback(() => void api.listProjects().then(setSummaries, act.failed), [])

  /** Set once a flight back lands: the camera the project then takes again, in the same frame its pictures return. */
  const returning = useRef<Camera | null>(null)
  const leaving = useRef(false)
  useLayoutEffect(() => {
    if (wanted && !back && !leaving.current) {
      if (!ready.current()) {
        store.set({ library: false })
        return
      }
      select(null)
      rename(null)
      setBack(view.camera)
      list()
    } else if (!wanted && back && here.current && !leaving.current) {
      leaving.current = true
      const from = back
      void view.fly(toLibraryCamera(from, here.current), OUT_MS).then((arrived) => {
        leaving.current = false
        if (!arrived) store.set({ library: true })
        // Asked for again on the way back: the library never left, so it flies out again from where the flight got to.
        else if (store.state.library) void view.fly(overview(view.viewport), OUT_MS)
        else {
          returning.current = from
          setBack(null)
        }
      })
    }
  }, [wanted, back, store, view, list])

  // The camera is traded in the commit that trades the pictures for the islands, and back, before it is painted.
  useLayoutEffect(() => {
    if (back) {
      const island = here.current
      if (!island) return
      view.setCamera(toLibraryCamera(back, island))
      void view.fly(overview(view.viewport), OUT_MS)
    } else if (returning.current) {
      view.setCamera(returning.current)
      returning.current = null
    }
  }, [back, view])

  const open = useCallback(
    (island: Island) => {
      const p = island.project
      select(p.dir)
      if (p.open) {
        store.set({ library: false })
        return
      }
      if (p.missing) return
      const before = view.camera
      void view.fly(landing(island, p.bounds, view), IN_MS).then(async (arrived) => {
        if (!arrived) return
        await act.projects.open(p.dir).catch((error: unknown) => {
          act.failed(error)
          view.glide(before, IN_MS)
        })
      })
    },
    [store, view],
  )

  /** Flies into a new island at `at`, then has `make` open the project it stands for. */
  const arrive = useCallback(
    (at: Point, make: () => Promise<unknown>) => {
      const place = newIsland(at)
      const before = view.camera
      select(null)
      setGhost(place)
      void view.fly(landing(place, NOWHERE, view), IN_MS).then((arrived) => {
        if (!arrived) {
          setGhost(null)
          return
        }
        return make().catch((error: unknown) => {
          setGhost(null)
          act.failed(error)
          view.glide(before, IN_MS)
        })
      })
    },
    [view],
  )
  const create = useCallback((at: Point) => arrive(at, () => act.projects.create()), [arrive])
  const bring = useCallback((file: File, at: Point) => arrive(at, () => act.projects.importFile(file)), [arrive])

  const projectCamera = useCallback(() => {
    const island = here.current
    return back && island ? toProjectCamera(view.camera, island) : view.camera
  }, [back, view])

  const forget = useCallback(
    (p: ProjectSummary) =>
      act.projects.forget(
        p,
        (on) =>
          setHidden((was) => {
            const now = new Set(was)
            if (on) now.add(p.dir)
            else now.delete(p.dir)
            return now
          }),
        list,
      ),
    [list],
  )
  const trash = useCallback((p: ProjectSummary) => void act.projects.trash(store, p, list).catch(act.failed), [store, list])
  const share = useCallback((from: Element | null) => openSharing(from), [])

  const named = useCallback(
    (name: string) => {
      const p = islands.find((i) => i.project.dir === renaming)?.project
      rename(null)
      if (p && name && name !== p.name) void act.projects.rename(store, p, name).then(list, act.failed)
    },
    [islands, renaming, store, list],
  )

  return {
    shown: back !== null,
    islands,
    selected,
    select,
    open,
    create,
    bring,
    ghost,
    spare,
    forget,
    trash,
    renaming,
    rename,
    named,
    share,
    editable,
    creates,
    projectCamera,
  }
}

const DAY = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' })
const DATE = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' })
const dateOf = (ms: number) => (new Date(ms).getFullYear() === new Date().getFullYear() ? DAY : DATE).format(ms)

/**
 * Every island in library units, inside the world, so the camera moves them like pictures: each a miniature of its
 * project's largest pictures where they lie, with its name, date and picture count at a fixed size on screen under it.
 * The selected island's bar stays inside `room()`, a box of the window, as the selection toolbar does.
 */
export function Library({ library, zoom, view, room }: { library: LibraryState; zoom: number; view: View; room: () => Rect }) {
  const chosen = library.islands.find((i) => i.project.dir === library.selected && !i.project.missing)
  return (
    <div className="library">
      {library.islands.map((island) => (
        <IslandCard
          key={island.project.dir}
          island={island}
          selected={library.selected === island.project.dir}
          renaming={library.renaming === island.project.dir}
          library={library}
          zoom={zoom}
        />
      ))}
      {library.spare && library.creates && <NewIsland spare={library.spare} library={library} />}
      {library.ghost && <div className="island ghost" style={place(library.ghost.rect)} />}
      {chosen && (
        <BarAnchor view={view} room={room} island={chosen.rect}>
          <ProjectBar key={chosen.project.dir} island={chosen} library={library} />
        </BarAnchor>
      )}
    </div>
  )
}

const place = (r: Rect) => ({ transform: `translate(${r.x}px, ${r.y}px)`, width: r.w, height: r.h })

/**
 * Holds `children`, the bar of the island at world box `island`, at their size on screen where `projectBarSpot` puts
 * them. In the world, as the islands are, it follows the camera by one transform for each of its moves.
 */
function BarAnchor({ view, room, island, children }: { view: View; room: () => Rect; island: Rect; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const place = () => {
      const bar = ref.current?.firstElementChild
      if (!ref.current || !(bar instanceof HTMLElement)) return
      const cam = view.camera
      const shown = { ...toScreen(cam, island), w: island.w * cam.z, h: island.h * cam.z }
      const at = toWorld(cam, projectBarSpot(shown, { w: bar.offsetWidth, h: bar.offsetHeight }, room()))
      ref.current.style.transform = `translate(${at.x}px, ${at.y}px) scale(${1 / cam.z})`
    }
    place()
    return view.subscribe(place)
  })
  return (
    <div ref={ref} className="bar-anchor">
      {children}
    </div>
  )
}

/**
 * The visible way to what a double-click on the sky does: a tile in the place the next project takes, which makes one
 * there. It stays, disabled, while the project is made, so the second click of a double-click lands on it, not on the
 * sky, which would make a second project.
 */
function NewIsland({ spare, library }: { spare: Rect; library: LibraryState }) {
  const { x, y, w, h } = spare
  return (
    <button
      className="island new-island"
      style={place(spare)}
      disabled={library.ghost !== null}
      onClick={() => library.create({ x: x + w / 2, y: y + h / 2 })}
    >
      <span className="new-island-mark">
        <icon.Plus />
      </span>
      <span className="island-label">
        <span className="island-line">
          <span className="island-name">新建项目</span>
        </span>
      </span>
    </button>
  )
}

function IslandCard({
  island,
  selected,
  renaming,
  library,
  zoom,
}: {
  island: Island
  selected: boolean
  renaming: boolean
  library: LibraryState
  zoom: number
}) {
  const { project: p, rect, content } = island
  const k = rect.w / content.w
  // The open project's pictures are this page's own; another's are asked for by its key, never by its folder.
  const src = (asset: string, width: number) => {
    const w = steppedWidth(width, window.devicePixelRatio) ?? THUMB_WIDTHS.at(-1)!
    return p.open ? thumbUrl(asset, w) : libraryThumbUrl(p.key, asset, w)
  }
  const note = p.open ? '当前项目' : p.missing ? '找不到这个文件夹' : (p.problem ?? dateOf(p.modified))
  return (
    <div
      className={`island${p.open ? ' open' : ''}${selected ? ' selected' : ''}${p.missing ? ' missing' : ''}`}
      data-island={p.dir}
      style={place(rect)}
    >
      {p.layout.map((item, i) => {
        const at = onIsland(item, island)
        const box = { left: at.x - rect.x, top: at.y - rect.y, width: item.w * k, height: item.h * k }
        return item.thumb ? (
          <img key={i} className="island-picture" src={src(item.thumb, box.width * zoom)} style={box} alt="" draggable={false} />
        ) : (
          <span key={i} className="island-picture" style={box} />
        )
      })}
      <div className="island-label">
        <span className="island-line">
          {renaming ? (
            <input
              className="island-name rename"
              aria-label="项目名称"
              defaultValue={p.name}
              autoFocus
              onFocus={(e) => e.currentTarget.select()}
              onBlur={(e) => library.named(e.currentTarget.value.trim())}
              onKeyDown={(e) => {
                if (isEnter(e)) e.currentTarget.blur()
                if (e.key === 'Escape') {
                  // The library's own Escape would fly back into the open project.
                  e.stopPropagation()
                  // A blur as the field goes then names the project as it was.
                  e.currentTarget.value = p.name
                  library.rename(null)
                }
              }}
            />
          ) : (
            <span className="island-name">{p.name}</span>
          )}
          <span className={p.missing || p.problem ? 'bad' : 'quiet'}>{note}</span>
          {/* Selected, the bar under it says how many. */}
          {!p.missing && !p.problem && !selected && <Chip>{howManyIn(p)}</Chip>}
          {p.missing && (
            <icon.IconButton label="从列表移除" small onClick={() => library.forget(p)}>
              <icon.Close size={14} />
            </icon.IconButton>
          )}
        </span>
        {/* A line of its own, so that a long name never pushes whose it is out of the card; selected, the bar under the
            name says it, over where this line would be. */}
        {p.owner && !selected && (
          <span className="island-shared">
            <Shared project={p} />
          </span>
        )}
      </div>
    </div>
  )
}
