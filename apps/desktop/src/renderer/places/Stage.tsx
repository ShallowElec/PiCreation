/**
 * The canvas and the places beside it, on one stage, in front of one sky. Going to a place slides the whole stage left
 * by the window's width, carrying the canvas off and the place in from the right as one motion; coming back slides it
 * home. Nothing is laid over the canvas, and it stays mounted, so its camera, selection and drafts are as they were.
 * While a place shows, only it takes the pointer and the keys; Escape goes back.
 */
import { StarField } from '@picreation/starry'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import * as act from '../actions'
import { Activity } from '../activity/Activity'
import { DEFAULT_BACKGROUND, type CanvasBackground } from '../background'
import { Backdrop } from './Backdrop'
import { createContext, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { Camera } from '../canvas/camera'
import { Part } from '../chrome/Part'
import { Finder } from '../chrome/settings/Finder'
import { ServersPlace } from '../chrome/servers/Servers'
import { PluginsPlace } from '../chrome/settings/Plugins'
import { groupsOf, useSections, type SectionDef } from '../chrome/settings/sections'
import { modifiedCount } from '../chrome/settings/settingsIndex'
import { isLocalGpuBusy } from '../gpuBusy'
import { Back } from '../icons'
import { isTyping } from '../keys'
import { matchKey } from '../keymap'
import { holdModal, ownsKeys, stayed } from '../modal'
import { duration, motionOff } from '../motion'
import { useKeymap } from '../registry'
import { holds, useStore, type Store } from '../store'
import { Tabs } from '../ui/inputs'
import { CANVAS, openPlace, PLACE_NAMES, sectionsAt, TABBED, type Away, type Where } from './places'
import { Slide } from './Slide'
import { PlaceBackContext, PlaceScrollContext, PlaceToolsContext, type PlaceScroll } from './stepIn'

/** How long, in ms, the slide to or from a place takes: a camera move across one window's width. */
const SLIDE_MS = 480

/** Where the canvas's camera is, which the stars of the sky behind the stage follow at a distance. */
export interface SkyCamera {
  follow(camera: Camera): void
}

export const SkyContext = createContext<SkyCamera>({ follow: () => undefined })

/**
 * The star field behind the whole stage, so the canvas and the places are under one sky. Its stars follow the canvas's
 * camera, and while the stage slides they move the same way, only a little, as far things do when a camera crosses the
 * window; a place's page dims them (shell.css). They stand still while a picture is made on this machine's GPU, and
 * hold their twinkle and drift while motion is off. They exist only while the person has chosen to show the sky.
 */
function useSky(store: Store, background: CanvasBackground, stage: RefObject<HTMLDivElement | null>, away: boolean) {
  const shown = background.kind === 'sky' && background.brightness > 0
  const quiet = useStore(store, (s) => isLocalGpuBusy(s.runs.values(), s.doc.nodes, s.backend))
  // Renders again when the preference changes; `motionOff` also counts the system's setting under `system`.
  useStore(store, (s) => s.preferences.motion)
  const still = motionOff()
  const canvas = useRef<HTMLCanvasElement>(null)
  const field = useRef<StarField | null>(null)
  const at = useRef({ camera: { x: 0, y: 0, z: 1 }, slid: 0 })
  const sky = useMemo(() => {
    const show = () => {
      const { camera, slid } = at.current
      field.current?.view(camera.x + slid, camera.y, camera.z)
    }
    return {
      show,
      follow(camera: Camera) {
        at.current.camera = camera
        show()
      },
    }
  }, [])
  useEffect(() => {
    if (!shown) return
    const element = canvas.current
    if (!element) return
    const stars = new StarField(element, { band: true, parallax: 0.045, drift: 1.3, grain: 0.12 })
    field.current = stars
    sky.show()
    return () => {
      stars.destroy()
      field.current = null
    }
  }, [shown, sky])
  useEffect(() => {
    field.current?.set({ still })
  }, [shown, still])
  useEffect(() => {
    if (quiet || !shown) field.current?.pause()
    else field.current?.resume()
  }, [quiet, shown])
  // Read from the stage each frame while it moves, so the stars keep with the slide, a reversed one too.
  useEffect(() => {
    if (!shown) return
    let frame = 0
    const step = () => {
      const element = stage.current
      if (!element) return
      const transform = getComputedStyle(element).transform
      at.current.slid = transform === 'none' ? 0 : new DOMMatrixReadOnly(transform).m41
      sky.show()
      if (Math.abs(at.current.slid + (away ? element.clientWidth : 0)) > 0.5) frame = requestAnimationFrame(step)
    }
    step()
    return () => cancelAnimationFrame(frame)
  }, [away, shown, stage, sky])
  return { shown, brightness: background.brightness, canvas, sky }
}

export function Stage({ store, children }: { store: Store; children: ReactNode }) {
  const where = useStore(store, (s) => s.place)
  const away = where.place !== 'canvas'
  const ms = duration('place', SLIDE_MS)
  const stage = useRef<HTMLDivElement>(null)
  const background = useStore(store, (s) => s.background)
  const { shown: starsShown, brightness, canvas, sky } = useSky(store, background, stage, away)
  const contrastBackdrop = background.kind === 'image' || (background.kind === 'solid' && background.color !== DEFAULT_BACKGROUND.color)
  // The place drawn beside the canvas: the one asked for, and while the stage slides home, the one it leaves.
  const [shown, setShown] = useState<Where | null>(null)
  if (away && shown !== where) setShown(where)
  if (!away && shown && !ms) setShown(null)

  const keymap = useKeymap(store)
  const keys = useRef(keymap)
  useLayoutEffect(() => {
    keys.current = keymap
  })
  useEffect(() => {
    if (!away) return
    const release = holdModal('place')
    // Last, as the event bubbles out: an open menu or a field in the place that takes Escape for itself has it first,
    // and so do the file browser opened from a place and a question, which hold the keys over it.
    const key = (e: KeyboardEvent) => {
      if (!ownsKeys('place')) return
      if (e.key === 'Escape') return store.set({ place: store.state.place.from ?? CANVAS })
      // The canvas's keys wait while a place shows, all but the one that opens 设置, which works from any place too.
      const binding = isTyping(e.target) ? undefined : matchKey(e, { canvas: true }, keys.current)
      if (binding?.plugin !== APP || binding.command !== 'settings' || store.state.place.place === 'settings') return
      e.preventDefault()
      openPlace(store, 'settings')
    }
    window.addEventListener('keydown', key)
    return () => {
      release()
      window.removeEventListener('keydown', key)
    }
  }, [away, store])

  return (
    <SkyContext value={sky}>
      <Backdrop background={background} />
      <canvas
        ref={canvas}
        className="sky"
        aria-hidden="true"
        style={{ filter: `brightness(${brightness}%)`, ...(starsShown ? {} : { visibility: 'hidden' }) }}
      />
      <div
        ref={stage}
        className={`stage${away ? ' away' : ''}${contrastBackdrop ? ' contrast-backdrop' : ''}`}
        style={{ transitionDuration: `${ms}ms` }}
        onTransitionEnd={(e) => {
          if (e.target !== e.currentTarget) return
          if (!away) setShown(null)
        }}
      >
        <div inert={away}>{children}</div>
        {shown && shown.place !== 'canvas' && <PlacePage store={store} where={shown} place={shown.place} inert={!away} />}
      </div>
    </SkyContext>
  )
}

function PlacePage({ store, where, place, inert }: { store: Store; where: Where; place: Away; inert: boolean }) {
  const sections = useSections(store)
  const home = useStore(store, (s) => s.home)
  const documentId = useStore(store, (s) => s.documentId)
  const workspace = useStore(store, (s) => s.workspace)
  const backLabel = home
    ? '回到项目'
    : workspace === 'script'
      ? '回到剧本'
      : workspace === 'board'
        ? '回到分镜'
        : workspace === 'edit'
          ? '回到剪辑'
          : '回到画布'
  const { list, current } = sectionsAt(where, sections)
  const root = useRef<HTMLElement>(null)
  const [tools, setTools] = useState<HTMLElement | null>(null)
  const [modified, setModified] = useState(false)
  // The ways back pages a step in gave the head; the last taken is the head's, as the page leaving slides out after the
  // next one came in, and one released gives it back to the one before, as a token page shown on 外部 Agent's does.
  const [ups, setUps] = useState<readonly { go(): void }[]>([])
  const up = ups.at(-1)
  const takeBack = useCallback((go: () => void) => {
    const taken = { go }
    setUps((now) => [...now, taken])
    return () => setUps((now) => now.filter((u) => u !== taken))
  }, [])
  // The place drawn last: a page a step in that opens as the window moves here from another place has no list of this
  // one to go back to, and lands at the list's top.
  const drawn = useRef(place)
  useLayoutEffect(() => {
    drawn.current = place
  })
  const scroll = useMemo<PlaceScroll>(
    () => ({
      top: () => (drawn.current === place ? (root.current?.scrollTop ?? 0) : 0),
      to: (top) => {
        root.current?.scrollTo({ top })
      },
    }),
    [place],
  )
  // The keys go to the place as it arrives, so the arrows and Page Down scroll it. Block bodies: Chrome's scrollTo
  // answers a promise, which React would take for the effect's cleanup.
  useEffect(() => {
    root.current?.focus({ preventScroll: true })
  }, [])
  // The place arrives at the setting a search chose, and on a page already shown glides to it. A section that slides
  // in comes from its top, as the camera moves down or up the place; it glides on to the setting once it has landed,
  // since a page still on its way would put the setting a window's height from where it ends up. A setting given a
  // scroll margin starts a stretch of the page, such as the models' 可下载, and goes to the top, under the heading.
  // Opened for a plugin and no setting, as a platform found by a search or an engine a workflow needs, it goes to that
  // plugin's card.
  const arrived = useRef(false)
  const targetMachineArrived = useStore(store, (s) => {
    const setting = where.place === 'engines' ? where.setting : undefined
    return setting !== undefined && !!s.machines?.machines.some((m) => setting === m.id || setting === `${m.id}.cap`)
  })
  const reveal = () => {
    const target = where.setting
      ? `[data-setting="${CSS.escape(where.setting)}"]`
      : where.plugin && `[data-plugin="${CSS.escape(where.plugin)}"]`
    const found = target && root.current?.querySelector(target)
    if (!found) return false
    found.scrollIntoView({
      block: parseFloat(getComputedStyle(found).scrollMarginTop) > 0 ? 'start' : 'center',
      behavior: arrived.current && duration('place', 1) ? 'smooth' : 'instant',
    })
    return true
  }
  useLayoutEffect(() => {
    if (root.current?.querySelector('.place-pages.sliding') || !reveal()) root.current?.scrollTo({ top: 0 })
    arrived.current = true
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `reveal` reads this render's `where`
  }, [current?.id, where.plugin, where.setting, modified, targetMachineArrived])
  useEffect(() => {
    if (!current) return
    const last = store.state.lastSection
    if (last[place] !== current.id) store.set({ lastSection: { ...last, [place]: current.id } })
    // Only the 模型库's is kept across restarts: its 获取模型 is otherwise a click further every first visit.
    if (place === 'models' && store.state.preferences.modelsTab !== current.id) act.savePreferences(store, { modelsTab: current.id })
  }, [store, place, current])
  // As one string, which stays the same while the sections with a change do, so the page draws again only then.
  const changed = useStore(store, (s) =>
    modified
      ? list
          .filter((section) => modifiedCount(s, [section]))
          .map((section) => section.id)
          .join(' ')
      : '',
  )
  const groups = groupsOf(list).filter((g) => list.some((s) => s.group === g))
  const name = PLACE_NAMES[place]
  // Another section of the place keeps its way back to where a link came from, as it is still that place.
  const within = where.from ? { from: where.from } : {}
  const nav = groups.map((g) => (
    <div key={g} className="place-nav-group" role="group" aria-label={g}>
      {/* One group needs no title: the place's name already says what it is about. */}
      {groups.length > 1 && <h3>{g}</h3>}
      {list
        .filter((s) => s.group === g)
        .map((s) => (
          <button
            key={s.id}
            aria-current={!modified && s.id === current?.id}
            onClick={() => {
              // A page that shows something once, such as a token just made, is not left for another section either.
              if (stayed()) return
              setModified(false)
              store.set({ place: { place, section: s.id, ...within } })
            }}
          >
            {s.name}
          </button>
        ))}
    </div>
  ))
  const shown = modified ? list.filter((s) => changed.split(' ').includes(s.id)) : []
  const tabbed = TABBED.has(place) && list.length > 1
  // Joined into one string, which compares equal while no count changes, so a store update renders nothing anew.
  const counts = useStore(store, (s) => list.map((section) => section.count?.(s) ?? '').join(' ')).split(' ')
  // A section a place holds alone, or one under a tab, is named by the place's heading or the tab already.
  const titled = list.length > 1 && !tabbed
  return (
    <section ref={root} className="place" data-place={place} aria-label={name} tabIndex={-1} inert={inert}>
      <PlaceBackContext value={takeBack}>
        <PlaceScrollContext value={scroll}>
          <PlaceToolsContext value={tools}>
            <div className="place-column">
              <header className="place-head">
                <h1>{name}</h1>
                {tabbed && (
                  <Tabs
                    label={name}
                    tabs={list.map((s, i) => {
                      const count = Number(counts[i])
                      return { value: s.id, label: s.name, ...(count > 0 ? { count, countTone: s.countTone } : {}) }
                    })}
                    value={current?.id ?? ''}
                    onChange={(section) => store.set({ place: { place, section, ...within } })}
                  />
                )}
                <div ref={setTools} className="place-tools" />
                {up || where.from ? (
                  <button className="place-back" aria-label="返回" onClick={up?.go ?? (() => store.set({ place: where.from ?? CANVAS }))}>
                    <Back /> 返回 <kbd>Esc</kbd>
                  </button>
                ) : (
                  <button className="place-back" aria-label={backLabel} onClick={() => store.set({ place: CANVAS })}>
                    <kbd>Esc</kbd> {backLabel}
                  </button>
                )}
              </header>
              {/* 插件 lays out its own sections: two tabs over its lists, and a page for each plugin; 服务器 and 活动 have none. */}
              {place === 'plugins' ? (
                <div className="place-main single">
                  <Part id="place plugins" at={where}>
                    <PluginsPlace store={store} where={where} sections={list} />
                  </Part>
                </div>
              ) : place === 'servers' ? (
                <div className="place-main single">
                  <Part id="place servers">
                    <ServersPlace store={store} />
                  </Part>
                </div>
              ) : place === 'activity' ? (
                <div className="place-main single">
                  <Part id="place activity">
                    <Activity key={documentId} store={store} />
                  </Part>
                </div>
              ) : (
                <div className={`place-main${list.length > 1 && !tabbed ? '' : ' single'}`}>
                  {list.length > 1 && !tabbed && (
                    <nav className="place-nav">
                      {place === 'settings' ? (
                        <Finder store={store} sections={sections} own={list} modified={modified} onModified={setModified}>
                          {nav}
                        </Finder>
                      ) : (
                        nav
                      )}
                    </nav>
                  )}
                  {modified ? (
                    <div className="only-modified">
                      {shown.length ? (
                        shown.map((s) => <Page key={s.id} store={store} section={s} titled tab={false} />)
                      ) : (
                        <p className="settings-text">所有设置都是默认值。</p>
                      )}
                    </div>
                  ) : (
                    current && (
                      // Another section comes in by its place in the list, as the camera would move down or up the place, also
                      // for a search's result. One in another place lies too far to move to: that place simply shows.
                      <Slide
                        view={current.id}
                        spot={(id) => {
                          const order = list.findIndex((s) => s.id === id)
                          return order < 0 ? undefined : { depth: 0, order }
                        }}
                        onLanded={reveal}
                      >
                        {(id) => {
                          const section = list.find((s) => s.id === id)
                          return section && <Page store={store} section={section} titled={titled} tab={tabbed} />
                        }}
                      </Slide>
                    )
                  )}
                </div>
              )}
            </div>
          </PlaceToolsContext>
        </PlaceScrollContext>
      </PlaceBackContext>
    </section>
  )
}

/** A section's page; one a place holds alone, or one under a tab, has no title of its own, as the place's heading or the tab names it already. */
function Page({ store, section, titled, tab }: { store: Store; section: SectionDef; titled: boolean; tab: boolean }) {
  const { id, name, Component } = section
  const intro =
    useStore(store, (s) => (holds(s, 'admin') ? undefined : section.memberIntro) ?? (s.server ? section.serverIntro : undefined)) ??
    section.intro
  return (
    <div className="settings-page" role={tab ? 'tabpanel' : undefined} aria-label={tab ? name : undefined}>
      <header className="settings-head">
        {titled && <h2>{name}</h2>}
        <p>{intro}</p>
      </header>
      {Component && (
        <Part id={`place ${id}`}>
          <Component store={store} />
        </Part>
      )}
    </div>
  )
}
