/**
 * Getting pictures out: one card for exporting files, previewing and saving a contact sheet, and making share links and
 * keeping the ones given out; on a server, the same card shares the open project with the server's people.
 * It unfolds out of the button that opened it and folds back into it; the canvas stays where it is, a little dimmed,
 * and takes no input while the card is open. The options are kept while the page is open, so the next export starts
 * where the last one left off.
 */
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { ProjectDocument } from '@picreation/core'
import type { MediaKind } from '@picreation/plugin-api'
import {
  extensionOf,
  fileName,
  likedPicks,
  NAMING,
  needsProjectMedia,
  resolvePick,
  selectionPicks,
  shareUrl,
  type ExportOptions,
  type ExportResult,
  type Format,
  type PicturePick,
  type SheetOptions,
  type ShareInfo,
} from '@picreation/kernel/shared/delivery'
import { thumbUrl } from '@picreation/kernel/shared/api'
import { readImage, shownResult, type ImageParams } from '@picreation/kernel/shared/image'
import { kindOf } from '@picreation/kernel/shared/media'
import * as act from '../actions'
import { api } from '../bridge'
import type { Rect } from '../canvas/camera'
import { Choice, NumberField, Slider } from '../canvas/controls'
import { clearOfPanel } from '../canvas/geometry'
import { stepName } from '../canvas/stepState'
import { CancelButton, Copy, Heart, IconButton, Revoke } from '../icons'
import { dateTime, shownPath } from '../labels'
import { holdModal, ownsKeys } from '../modal'
import { duration } from '../motion'
import { isNarrow } from '../narrow'
import { useEditSteps } from '../registry'
import { sparkleOutline } from '../sparkle'
import { pickPath, savedHereBefore, saveHere, serverSaves, serverShell, shell } from '../shell'
import { LanShareOptions, loopback, useLanShare, type LanShare } from './LanShare'
import { Reveal } from './Reveal'
import { Sharing } from './settings/Sharing'
import { useStore, type Store } from '../store'
import { toast } from '../toast'
import { Switch } from '../ui/inputs'
import { BLOCKED, Chip, Stat, stateTip, Unavailable } from '../ui/labels'
import { Meter } from '../ui/meters'

export type DeliveryKind = 'export' | 'sheet' | 'share' | 'members'

interface Request {
  kind: DeliveryKind
  picks: PicturePick[]
  /** Liked pictures from the whole project, rather than the selection. */
  liked: boolean
  /** The button it unfolds from, on screen. */
  from: DOMRect | null
  key: number
}

let request: Request | null = null
let opened = 0
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())

/**
 * Opens the card for the pictures among `nodes` that show something, for every liked picture when `nodes` is 'liked',
 * or for exactly `picks`; it unfolds from `from`, the button pressed, or from the bottom of the window.
 */
export function openDelivery(
  store: Store,
  kind: DeliveryKind,
  nodes: string[] | 'liked' | { picks: PicturePick[] },
  from?: Element | null,
): void {
  const { doc } = store.state
  const liked = nodes === 'liked'
  const picks = liked ? likedPicks(doc) : Array.isArray(nodes) ? selectionPicks(doc, nodes) : nodes.picks
  if (picks.length === 0) {
    toast(liked ? '还没有喜欢的图片' : '所选图片尚未生成')
    return
  }
  show({ kind, picks, liked, from: from?.getBoundingClientRect() ?? null })
}

/**
 * Opens the share card, as the settings search leads to it: for the pictures selected on the canvas, as ⋯ › 分享链接
 * opens it, else at the links given out and the switch for the local network alone.
 */
export function openShares(store: Store): void {
  const { doc, selected } = store.state
  show({ kind: 'share', picks: selectionPicks(doc, [...selected]), liked: false, from: null })
}

/**
 * Opens the card that shares the open project with the server's people, under the project's name, over the canvas
 * where the project is: unfolded from `from`, the button pressed.
 */
export function openSharing(from?: Element | null): void {
  show({ kind: 'members', picks: [], liked: false, from: from?.getBoundingClientRect() ?? null })
}

function show(opening: Omit<Request, 'key'>) {
  request = { ...opening, key: ++opened }
  emit()
}

const close = () => {
  request = null
  emit()
}

/** The card, while one is open; it lives beside the other chrome. */
export function DeliveryHost({ store }: { store: Store }) {
  const open = useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => request,
  )
  return open && <DeliveryCard key={open.key} store={store} request={open} onClose={close} />
}

const UNFOLD = { duration: 300, easing: 'cubic-bezier(.22,.8,.24,1)' }
/** Space kept between the card and the button it came from, and the window's edges. */
const GAP = 14
const EDGE = 16

const TITLES: Record<Exclude<DeliveryKind, 'members' | 'export'>, string> = { sheet: '拼图', share: '分享链接' }

/** A review may hand out an earlier result, not what the card currently shows. */
export function exportName(pictures: readonly (ImageParams | null)[], picks?: readonly PicturePick[]): string {
  let kind: MediaKind | undefined
  for (const [i, picture] of pictures.entries()) {
    const pick = picks?.[i]
    const media = picture && (pick ? resolvePick(picture, pick)?.file : shownResult(picture))
    const next = media ? kindOf(media) : (picture?.recipe?.output ?? 'image')
    if (kind && kind !== next) return '导出'
    kind = next
  }
  return kind === 'audio' ? '导出音频' : kind === 'video' ? '导出视频' : '导出图片'
}

/** Where a card goes: `left`, its top or its bottom (from the window's bottom edge), and how tall it may grow. */
export type Placement = { left: number; maxHeight: number } & ({ top: number } | { bottom: number })

/**
 * Where a card of `size` goes for button `from` in a `view` window, `side` px in from its sides: within the room left
 * of the inspector `panel`, if one stands at the side, beside the button, above it when there is room (growing
 * upwards), else below. `room` is that room, which the card keeps to as it grows. A sheet along the bottom, as a narrow
 * window's inspector is, the card covers: it is modal over it, and above the sheet a card that fits the window would
 * scroll, in 322 of an 860×640 window's 640 px.
 */
export function placeCard(
  from: Rect,
  size: { w: number; h: number },
  view: { w: number; h: number },
  panel: Rect | null,
  side: number,
): { at: Placement; room: Rect } {
  const edges = { left: side, top: EDGE, right: side, bottom: EDGE, gap: GAP }
  const whole = clearOfPanel(view, edges, null)
  const beside = clearOfPanel(view, edges, panel)
  const room = beside.w < whole.w ? beside : whole
  const left = Math.max(room.x, Math.min(from.x + from.w / 2 - size.w / 2, room.x + room.w - size.w))
  const floor = room.y + room.h
  const above = from.y - GAP
  if (above - size.h >= room.y) return { at: { left, bottom: view.h - above, maxHeight: above - room.y }, room }
  const top = Math.max(room.y, Math.min(from.y + from.h + GAP, floor - size.h))
  return { at: { left, top, maxHeight: floor - top }, room }
}

function DeliveryCard({ store, request, onClose }: { store: Store; request: Request; onClose(): void }) {
  const card = useRef<HTMLDivElement>(null)
  const scrim = useRef<HTMLDivElement>(null)
  const motion = useRef<Animation[]>([])
  const shedding = useRef(0)
  const [closing, setClosing] = useState(false)

  const shed = (animation: Animation) => {
    cancelAnimationFrame(shedding.current)
    const frame = () => {
      const el = card.current
      if (!el || animation.playState !== 'running') return
      const r = el.getBoundingClientRect()
      sparkleOutline({ x: r.x, y: r.y, w: r.width, h: r.height }, Math.random() < 0.3 ? 2 : 1)
      shedding.current = requestAnimationFrame(frame)
    }
    shedding.current = requestAnimationFrame(frame)
  }
  useEffect(() => () => cancelAnimationFrame(shedding.current), [])

  // The room the card was placed in, clear of the inspector, which it keeps to as it grows.
  const room = useRef<Rect | null>(null)

  // Placed beside the button, clear of the inspector, above it when there is room (growing upwards), else below; then
  // unfolded out of it.
  useLayoutEffect(() => {
    const el = card.current
    if (!el) return
    const from = request.from ?? new DOMRect(innerWidth / 2, innerHeight - 40, 0, 0)
    const { width, height } = el.getBoundingClientRect()
    // The inspector, open or folded to its tab, where it rests: its offsets in the canvas, which fills the window, leave
    // out its own slide in and the canvas's slide home, as when the settings search opens the card from another place.
    const panel = document.querySelectorAll<HTMLElement>('.canvas > :is(.inspector, .inspector-tab)')[0]
    const placed = placeCard(
      { x: from.x, y: from.y, w: from.width, h: from.height },
      { w: width, h: height },
      { w: innerWidth, h: innerHeight },
      panel ? { x: panel.offsetLeft, y: panel.offsetTop, w: panel.offsetWidth, h: panel.offsetHeight } : null,
      // A phone's card is as wide as the screen (shell.css), edge to edge.
      isNarrow() ? 0 : EDGE,
    )
    room.current = placed.room
    // Kept to the room it is placed in, so what shows once loaded, as the share card's links, scrolls inside the card
    // rather than past the window's edge.
    if ('top' in placed.at) el.style.top = `${placed.at.top}px`
    else el.style.bottom = `${placed.at.bottom}px`
    el.style.maxHeight = `${placed.at.maxHeight}px`
    el.style.left = `${placed.at.left}px`
    const box = el.getBoundingClientRect()
    const folded = {
      transform: `translate(${from.x + from.width / 2 - box.x - box.width / 2}px, ${from.y + from.height / 2 - box.y - box.height / 2}px) scale(0.05)`,
      opacity: 0,
    }
    const options = { ...UNFOLD, duration: duration('unfold', UNFOLD.duration), fill: 'both' as const }
    const unfolding = el.animate([folded, { transform: 'none', opacity: 1 }], options)
    motion.current = [unfolding, ...(scrim.current ? [scrim.current.animate([{ opacity: 0 }, { opacity: 1 }], options)] : [])]
    shed(unfolding)
  }, [request])

  // Once the user reaches into the card, what they reach for stays put. Placed above its button the card grows upward,
  // so an option that adds a line, as 局域网 its 地址 or a format its 质量, would move the very control pressed; held
  // at its top from then on, it grows downward.
  const pin = () => {
    const el = card.current
    if (!el?.style.bottom || !room.current) return
    const top = innerHeight - parseFloat(el.style.bottom) - el.offsetHeight
    el.style.bottom = ''
    el.style.top = `${top}px`
    el.style.maxHeight = `${room.current.y + room.current.h - top}px`
  }

  // Held at its top, a card that grows past the room's floor, as the export card under 自定义 its 命名规则, moves up
  // as far as the room allows, so it shows whole rather than scrolling within itself.
  useEffect(() => {
    const el = card.current
    if (!el) return
    const watch = new ResizeObserver(() => {
      const r = room.current
      if (!el.style.top || !r) return
      const top = parseFloat(el.style.top)
      const raised = Math.max(r.y, Math.min(top, r.y + r.h - el.scrollHeight))
      if (raised === top) return
      el.style.top = `${raised}px`
      el.style.maxHeight = `${r.y + r.h - raised}px`
    })
    // The card's own size stops at its height limit; what it holds keeps growing.
    for (const part of el.children) watch.observe(part)
    return () => watch.disconnect()
  }, [])

  const fold = () => {
    if (closing) return
    setClosing(true)
    const [folding] = motion.current
    if (!folding) return onClose()
    for (const a of motion.current) a.reverse()
    folding.onfinish = onClose
    shed(folding)
  }

  // While open, the card owns the keyboard: Escape folds it, and nothing reaches the canvas.
  useEffect(() => holdModal('delivery'), [])
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      // The file browser opened from here, or a question over the card, takes Escape for itself.
      if (e.key === 'Escape' && ownsKeys('delivery')) {
        e.stopPropagation()
        fold()
      }
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  })

  // What the card shows, which the share card turns to a contact sheet or an export in place (`Shown`).
  const [shown, setShown] = useState<Shown>(request)
  const project = useStore(store, (s) => s.project.name)
  const count = shown.picks.length
  const title =
    shown.kind === 'members'
      ? `共享「${project}」`
      : shown.kind === 'export'
        ? exportName(
            shown.picks.map(({ node }) => readImage(store.state.doc.nodes[node])),
            shown.picks,
          )
        : TITLES[shown.kind]
  return (
    <div className="deliver">
      <div ref={scrim} className="deliver-scrim" onPointerDown={fold} />
      <div ref={card} className="deliver-card" role="dialog" aria-label={title} onPointerDownCapture={pin}>
        <header className="deliver-head">
          <h2>{title}</h2>
          {count > 0 && (
            <p>
              {shown.label ??
                (title === '导出音频' ? (shown.liked ? '全部喜欢的音频' : '所选音频') : shown.liked ? '全部喜欢的图片' : '所选图片')}
              <Chip>
                {count} {title === '导出音频' ? '段' : '张'}
              </Chip>
            </p>
          )}
          <span className="deliver-close">
            <CancelButton label="关闭 Esc" small onClick={fold} />
          </span>
        </header>
        {shown.kind === 'export' && <ExportPane store={store} picks={shown.picks} />}
        {shown.kind === 'sheet' && <SheetPane store={store} picks={shown.picks} />}
        {shown.kind === 'share' && <SharePane store={store} picks={shown.picks} onTurn={setShown} />}
        {shown.kind === 'members' && (
          <div className="deliver-body">
            <Sharing />
          </div>
        )}
      </div>
    </div>
  )
}

/** What a card shows: its kind, and the pictures, liked ones from the whole project or those picked. */
type Shown = Pick<Request, 'kind' | 'picks' | 'liked'> & { label?: string }

/**
 * The card's way out. The desktop app's own window saves through the system's folder chooser (保存…), or into the
 * folder saved to last again, and downloads nothing: a download there would show a browser's save dialog and address.
 * A desktop window on a server saves the same two ways, its shell fetching the file the server readies to this
 * computer, where the folder saved into last stays, unknown to the page (`saveHere`); one whose app is older than that
 * downloads. A browser downloads, or saves on the kernel's machine through the page's own folder chooser.
 */
function SaveActions({
  store,
  saving,
  save,
  download,
}: {
  store: Store
  saving: boolean
  /** Saves into the folder saved into last with `again`, else into one the user chooses. */
  save(again: boolean): void
  /** Starts the download; none while there is nothing to download yet. */
  download: (() => void) | undefined
}) {
  const last = useStore(store, (s) => s.preferences.exportFolder)
  const root = useStore(store, (s) => s.principal.root)
  // Asked again once each save is done, which may have made the first folder.
  const [savedHere, setSavedHere] = useState(false)
  useEffect(() => {
    if (!serverSaves) return
    let live = true
    savedHereBefore().then((before) => live && setSavedHere(before), act.failed)
    return () => {
      live = false
    }
  }, [saving])
  const again = serverSaves ? savedHere : !serverShell && !!last
  return (
    <Actions>
      {!shell && !serverSaves && (
        <button className={serverShell ? 'deliver-primary' : 'link'} disabled={!download} onClick={() => download?.()}>
          下载
        </button>
      )}
      {again && (
        <button className="link" disabled={saving} data-tip={serverSaves ? undefined : shownPath(last, root)} onClick={() => save(true)}>
          保存到上次的文件夹
        </button>
      )}
      {(!serverShell || serverSaves) && (
        <button className="deliver-primary" disabled={saving} onClick={() => save(false)}>
          保存…
        </button>
      )}
    </Actions>
  )
}

/** A file saved on this computer from the server the window is on, by the name it went under. */
export function SavedHere({ name }: { name: string }) {
  return (
    <div className="deliver-done" role="status">
      <span>已保存</span>
      <small className="path">{name}</small>
    </div>
  )
}

/** The folder chosen, or `given`; null when the user cancels the chooser or it fails, which is then said. */
export const folderFor = (given: string | undefined): Promise<string | null> =>
  given !== undefined ? Promise.resolve(given) : pickPath('folder', '保存到文件夹').catch((error: unknown) => (act.failed(error), null))

/** Keeps `folder` as the one saved to last, which 保存到上次的文件夹 saves to again. */
export function remember(store: Store, folder: string): void {
  if (store.state.preferences.exportFolder !== folder) act.savePreferences(store, { exportFolder: folder })
}

/** Whether the project has the pictures as the page shows them, whose names go with what `then` makes. */
const named = (store: Store, picks: readonly PicturePick[], then: '导出' | '分享') =>
  act.written(
    store,
    picks.map(({ node }) => node),
    then,
  )

/** One option: its name on the left, its control on the right; a sentence under both when it needs one. */
function Option({ label, note, children }: { label: string; note?: string | undefined; children: ReactNode }) {
  return (
    <div className="deliver-option">
      <span className="deliver-label">{label}</span>
      <div className="deliver-control">{children}</div>
      {note && <small>{note}</small>}
    </div>
  )
}

/** Whether what a model made shows 「AI 生成」, a choice that every export shares. */
function AiMark({ store, tip, onChange }: { store: Store; tip?: string | undefined; onChange(): void }) {
  const set = (on: boolean) => {
    act.setAiMark(store, on)
    onChange()
  }
  return (
    <Option label="AI 标识">
      <Switch checked={useStore(store, (s) => s.preferences.aiMark)} label="AI 标识" tip={tip} onChange={set} />
    </Option>
  )
}

/** The card's actions, the main one last. */
function Actions({ children }: { children: ReactNode }) {
  return <div className="deliver-actions">{children}</div>
}

/** Bytes in words: 8.4 MB, 340 KB. */
function bytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`
  return `${Math.max(1, Math.round(n / 1e3))} KB`
}

/** What was written, and where, with a way to see it. */
export function Written({ store, result }: { store: Store; result: ExportResult }) {
  const root = useStore(store, (s) => s.principal.root)
  return (
    <div className="deliver-done" role="status">
      <span>
        已保存 {result.files} 个文件，共 {bytes(result.bytes)}
      </span>
      <small className="path">{shownPath(result.folder, root)}</small>
      {result.unlabelled && (
        <div className="deliver-warn">
          <span>{result.unlabelled} 个文件未写入 AI 标识：不支持的文件结构</span>
        </div>
      )}
      <Reveal path={result.folder} link="link" />
    </div>
  )
}

const ORIGINAL: Record<MediaKind, string> = { image: '原图', video: '原视频', audio: '原音频' }

/** Which state of the one picture exported goes out: the one `pick` names, else the one in use. */
function Exported({ store, picture, pick }: { store: Store; picture: ImageParams; pick: PicturePick }) {
  const kinds = useEditSteps(store)
  const resolved = resolvePick(picture, pick)
  if (!resolved) return null
  const made = resolved.file
  const step = resolved.through.at(-1)?.step
  return (
    <Option label="内容">
      <Chip>{step ? stepName(kinds, step.kind) : ORIGINAL[kindOf(made)]}</Chip>
      <span className="ui-digits">
        {made.kind === 'audio' ? made.duration && `${+made.duration.toFixed(2)} 秒` : `${made.width} × ${made.height}`}
      </span>
    </Option>
  )
}

const FORMAT_OPTIONS: { value: Format; label: string }[] = [
  { value: 'png', label: 'PNG' },
  { value: 'jpeg', label: 'JPEG' },
  { value: 'webp', label: 'WebP' },
]

type ExportSettings = Omit<ExportOptions, 'pictures' | 'mark'>
let lastExport: ExportSettings = { format: 'png', quality: 92, size: { kind: 'original' }, naming: NAMING.name, metadata: true }

type Naming = 'name' | 'numbered' | 'custom'
const namingOf = (pattern: string): Naming => (pattern === NAMING.name ? 'name' : pattern === NAMING.numbered ? 'numbered' : 'custom')

function ExportPane({ store, picks }: { store: Store; picks: PicturePick[] }) {
  const [o, setO] = useState(lastExport)
  const [state, setState] = useState<{ done: number; total: number } | ExportResult | null>(null)
  const [started, setStarted] = useState<string | null>(null)
  // What was saved or downloaded was made with the options before: once one changes, that note no longer describes them.
  const changed = () => {
    setState((now) => (now && 'files' in now ? null : now))
    setStarted(null)
  }
  const set = (patch: Partial<ExportSettings>) => {
    setO((now) => (lastExport = { ...now, ...patch }))
    changed()
  }
  const mark = useStore(store, (s) => s.preferences.aiMark)
  const busy = state !== null && !('files' in state)
  // Its own state rather than read from the pattern, so a rule typed as 自定义 stays one while it passes through 「{name}」.
  const [naming, setNaming] = useState(() => namingOf(o.naming))
  const first = picks[0] && readImage(store.state.doc.nodes[picks[0].node])
  let moving = false
  let audio = 0
  let studio = 0
  for (const pick of picks) {
    const p = readImage(store.state.doc.nodes[pick.node])
    if (!p) continue
    const r = pick.state ? resolvePick(p, pick)?.from : p.results[pick.result ?? p.current]
    if (!r) continue
    if (kindOf(r) !== 'image') moving = true
    if (r.kind === 'audio') audio++
    if (needsProjectMedia(r, r.made?.recipe ?? p.recipe)) studio++
  }
  const audioOnly = audio > 0 && audio === picks.length
  const options: ExportOptions = { ...o, metadata: !audioOnly && studio < picks.length && o.metadata, mark, pictures: picks }
  const sample = first && picks[0] && resolvePick(first, picks[0])
  const extension =
    sample && kindOf(sample.file) !== 'image' ? sample.file.asset.slice(sample.file.asset.lastIndexOf('.') + 1) : extensionOf[o.format]
  const example = `${fileName(o.naming, { name: first?.name ?? '', n: 1, total: picks.length, seed: sample?.from.made?.seed, date: new Date() })}.${extension}`

  const toFolder = async (given?: string) => {
    const folder = await folderFor(given)
    if (!folder || !(await named(store, picks, '导出'))) return
    // Not randomUUID: a page served over plain HTTP to another machine does not have it.
    const job = Math.random().toString(36).slice(2)
    setState({ done: 0, total: picks.length })
    const stop = api.on('export', (p) => p.job === job && setState({ done: p.done, total: p.total }))
    try {
      setState(await api.exportPictures(options, folder, job))
      remember(store, folder)
    } catch (error) {
      act.failed(error)
      setState(null)
    } finally {
      stop()
    }
  }
  // One picture downloads as its own file; several as one zip, which the kernel takes a while to pack: a second press
  // meanwhile would pack and download it twice.
  const alone = picks.length === 1
  const [preparing, setPreparing] = useState(false)
  // A desktop window on a server saves what a download would hand out, fetched by its shell to this computer.
  const [savingHere, setSavingHere] = useState(false)
  const toHere = async (again: boolean) => {
    setSavingHere(true)
    try {
      if (!(await named(store, picks, '导出'))) return
      const name = await saveHere(await api.prepareDownload(alone ? 'file' : 'zip', options), again)
      if (name !== null) setStarted(name)
    } catch (error) {
      act.failed(error)
    } finally {
      setSavingHere(false)
    }
  }
  const download = async () => {
    setPreparing(true)
    try {
      if (!(await named(store, picks, '导出'))) return
      const url = await api.prepareDownload(alone ? 'file' : 'zip', options)
      act.download(url)
      setStarted(decodeURIComponent(url.slice(url.lastIndexOf('/') + 1)))
    } catch (error) {
      act.failed(error)
    } finally {
      setPreparing(false)
    }
  }

  return (
    <>
      <div className="deliver-body">
        {alone && first && <Exported store={store} picture={first} pick={picks[0]!} />}
        {audioOnly ? (
          <Option label="格式">按原音频文件导出，不转换格式。</Option>
        ) : (
          <>
            <Option label="格式" note={moving ? '音视频按原文件导出，不转换格式与尺寸。' : undefined}>
              <Choice value={o.format} options={FORMAT_OPTIONS} onChange={(v) => set({ format: v as Format })} />
            </Option>
            {o.format !== 'png' && (
              <Option label="质量">
                <Slider value={o.quality} min={40} max={100} step={1} onCommit={(quality) => set({ quality })} />
              </Option>
            )}
            <Option label="尺寸" note={o.size.kind === 'long' ? '小于该尺寸的图保持原样，不会放大。' : undefined}>
              <Choice
                value={o.size.kind}
                options={[
                  { value: 'original', label: '原始' },
                  { value: 'long', label: '长边' },
                  { value: 'scale', label: '倍数' },
                ]}
                onChange={(kind) =>
                  set({ size: kind === 'long' ? { kind, px: 2048 } : kind === 'scale' ? { kind, factor: 0.5 } : { kind: 'original' } })
                }
              />
              {o.size.kind === 'long' && (
                <span className="deliver-unit">
                  <NumberField value={o.size.px} min={16} max={16384} onCommit={(px) => set({ size: { kind: 'long', px } })} />
                  像素
                </span>
              )}
              {o.size.kind === 'scale' && (
                <Choice
                  value={String(o.size.factor)}
                  options={[0.25, 0.5, 2].map((f) => ({ value: String(f), label: `×${f}` }))}
                  onChange={(v) => set({ size: { kind: 'scale', factor: Number(v) } })}
                />
              )}
            </Option>
          </>
        )}
        <Option label="命名" note={`例如：${example}`}>
          <Choice
            value={naming}
            options={[
              { value: 'name', label: audio ? '素材名称' : '图片名称' },
              { value: 'numbered', label: '序号与名称' },
              { value: 'custom', label: '自定义' },
            ]}
            onChange={(v) => {
              setNaming(v as Naming)
              set({ naming: v === 'name' ? NAMING.name : v === 'numbered' ? NAMING.numbered : '{date}-{n}-{name}' })
            }}
          />
        </Option>
        {naming === 'custom' && (
          <Option label="命名规则" note="可用 {name} 名称、{n} 序号、{seed} 种子、{date} 日期。">
            <input
              className="deliver-input"
              aria-label="命名规则"
              defaultValue={o.naming}
              // The example follows each key; a rule cleared to nothing keeps the last one, which still names the files.
              onChange={(e) => e.target.value.trim() && set({ naming: e.target.value.trim() })}
            />
          </Option>
        )}
        {!audioOnly && (
          <>
            <Option
              label="包含生成参数"
              note={studio ? '创作工具只导出成品。要保留生成参数、原始素材、图层和追踪数据，请导出项目。' : undefined}
            >
              <Switch
                checked={options.metadata}
                disabled={studio === picks.length}
                label="包含生成参数"
                tip="关闭后也不保留色彩配置文件"
                onChange={(metadata) => set({ metadata })}
              />
            </Option>
            <AiMark store={store} tip={moving ? '仅图片' : undefined} onChange={changed} />
          </>
        )}
      </div>
      {started &&
        !state &&
        (serverSaves ? (
          <SavedHere name={started} />
        ) : (
          <div className="deliver-done" role="status">
            <span>已开始下载</span>
            <small className="path">{started}</small>
          </div>
        ))}
      {state && 'files' in state ? (
        <Written store={store} result={state} />
      ) : (
        busy && (
          <div className="deliver-progress" role="status">
            <span>
              正在导出 {state.done}/{state.total}
            </span>
            <Meter value={state.done} max={state.total} progress />
          </div>
        )
      )}
      <SaveActions
        store={store}
        saving={busy || savingHere}
        save={(again) => void (serverSaves ? toHere(again) : toFolder(again ? store.state.preferences.exportFolder : undefined))}
        download={busy || preparing ? undefined : () => void download()}
      />
    </>
  )
}

type SheetSettings = Omit<SheetOptions, 'pictures' | 'title' | 'mark'>
let lastSheet: SheetSettings = { columns: 4, tile: 320, background: 'dark', format: 'png' }

/** How long, in ms, the preview waits for the options to settle before it is made again. */
const PREVIEW_WAIT_MS = 250

function SheetPane({ store, picks }: { store: Store; picks: PicturePick[] }) {
  const [o, setO] = useState(lastSheet)
  const [saved, setSaved] = useState<ExportResult | null>(null)
  // The name a desktop window on a server saved the sheet under on this computer.
  const [savedHere, setSavedHere] = useState<string | null>(null)
  // As in the export pane, a saved sheet made with other options is no longer what the card shows.
  const changed = () => {
    setSaved(null)
    setSavedHere(null)
  }
  const set = (patch: Partial<SheetSettings>) => {
    setO((now) => (lastSheet = { ...now, ...patch }))
    changed()
  }
  const [title, setTitle] = useState(store.state.project.name)
  const mark = useStore(store, (s) => s.preferences.aiMark)
  const options: SheetOptions = { ...o, mark, columns: Math.min(o.columns, picks.length), title, pictures: picks }
  const [preview, setPreview] = useState<string | null>(null)
  const [shown, setShown] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // A preview that could not be made or loaded, so the frame says so rather than that one is still coming; `attempt`
  // counts the presses of 重试, each of which asks again for the same options.
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const wanted = JSON.stringify(options)

  useEffect(() => {
    let live = true
    const wait = setTimeout(() => {
      setFailed(false)
      api.prepareDownload('sheet', JSON.parse(wanted) as SheetOptions).then(
        (path) => live && setPreview(path),
        (error: unknown) => {
          if (live) setFailed(true)
          act.failed(error)
        },
      )
    }, PREVIEW_WAIT_MS)
    return () => {
      live = false
      clearTimeout(wait)
    }
  }, [wanted, attempt])

  const save = async (given?: string) => {
    const folder = await folderFor(given)
    if (!folder || !(await named(store, picks, '导出'))) return
    setBusy(true)
    try {
      setSaved(await api.saveSheet(options, folder))
      remember(store, folder)
    } catch (error) {
      act.failed(error)
    } finally {
      setBusy(false)
    }
  }
  // A desktop window on a server saves the sheet the preview shows, fetched by its shell to this computer.
  const toHere = async (again: boolean, sheet: string) => {
    setBusy(true)
    try {
      const name = await saveHere(sheet, again)
      if (name !== null) setSavedHere(name)
    } catch (error) {
      act.failed(error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      {/* Until the first sheet has come there is nothing to dim, only an empty frame: it says the sheet is being made. */}
      <div className={`deliver-preview${shown === preview ? '' : ' loading'}${shown ? '' : ' first'}`}>
        {failed ? (
          <span className="deliver-preview-wait">
            预览生成失败{' '}
            <button className="link" onClick={() => setAttempt((n) => n + 1)}>
              重试
            </button>
          </span>
        ) : (
          <>
            {!shown && <span className="deliver-preview-wait">正在生成预览…</span>}
            {/* Keyed by the attempt, so a retry that is given the same file loads it again. */}
            {preview && <img key={attempt} src={preview} alt="拼图预览" onLoad={() => setShown(preview)} onError={() => setFailed(true)} />}
          </>
        )}
      </div>
      <div className="deliver-body">
        <Option label="标题">
          <input
            className="deliver-input"
            aria-label="标题"
            value={title}
            maxLength={80}
            onChange={(e) => {
              setTitle(e.target.value)
              changed()
            }}
          />
        </Option>
        <Option label="每行">
          <Choice
            value={String(Math.min(o.columns, picks.length))}
            options={[2, 3, 4, 5, 6].filter((n) => n <= Math.max(2, picks.length)).map((n) => ({ value: String(n), label: `${n} 张` }))}
            onChange={(v) => set({ columns: Number(v) })}
          />
        </Option>
        <Option label="格子">
          <Choice
            value={String(o.tile)}
            options={[
              { value: '240', label: '小' },
              { value: '320', label: '中' },
              { value: '480', label: '大' },
            ]}
            onChange={(v) => set({ tile: Number(v) })}
          />
        </Option>
        <Option label="背景">
          <Choice
            value={o.background}
            options={[
              { value: 'dark', label: '星空深色' },
              { value: 'white', label: '白色' },
            ]}
            onChange={(v) => set({ background: v as SheetSettings['background'] })}
          />
        </Option>
        <Option label="格式">
          <Choice value={o.format} options={FORMAT_OPTIONS} onChange={(v) => set({ format: v as Format })} />
        </Option>
        <AiMark store={store} onChange={changed} />
      </div>
      {saved && <Written store={store} result={saved} />}
      {savedHere && <SavedHere name={savedHere} />}
      <SaveActions
        store={store}
        saving={busy || (serverSaves && !preview)}
        save={(again) =>
          void (serverSaves ? preview && toHere(again, preview) : save(again ? store.state.preferences.exportFolder : undefined))
        }
        download={preview ? () => act.download(preview) : undefined}
      />
    </>
  )
}

/** Copies a link; where the page may not write the clipboard, selects it in `field` for the user to copy by hand. */
export async function copyLink(url: string, field?: HTMLInputElement | null): Promise<void> {
  try {
    await navigator.clipboard.writeText(url)
    toast('已复制链接')
  } catch {
    // A page served over plain HTTP to another machine has no clipboard access.
    field?.select()
    toast(
      field ? `无法写入剪贴板，链接已选中，请按 ${navigator.platform.startsWith('Mac') ? '⌘C' : 'Ctrl+C'} 复制` : `无法写入剪贴板：${url}`,
      8000,
    )
  }
}

/**
 * How far a link made here reaches, where the page reaches the kernel at this machine's own address: this computer
 * alone, or the local network once share links are open there. Elsewhere a link reaches whoever reaches the page.
 */
function Reach({ lan }: { lan: LanShare }) {
  if (!loopback()) return null
  return lan.address ? (
    <Chip tone="accent" tip="同一网络中的设备能打开">
      局域网
    </Chip>
  ) : (
    <Chip tip={stateTip(BLOCKED.localOnly, '只有这台电脑能打开链接')}>{BLOCKED.localOnly}</Chip>
  )
}

/**
 * The pictures of `share` still on the canvas, in its order, each as the link shows it: a picture's shown version or one
 * of its results.
 */
function sharedPicks(doc: ProjectDocument, share: ShareInfo): PicturePick[] {
  return share.pictures.flatMap(({ asset }) => {
    for (const [node, record] of Object.entries(doc.nodes)) {
      const p = readImage(record)
      if (!p) continue
      if (shownResult(p)?.asset === asset) return [{ node }]
      const result = p.results.findIndex((r) => r.asset === asset)
      if (result !== -1) return [{ node, result }]
    }
    return []
  })
}

/**
 * Making a link to the pictures picked, when there are any, the switch for the local network, and the links already
 * given out. A project another person shared on a server is theirs to publish: the kernel makes and shows its links to
 * no one else, so the card says so instead. A link copied that opens on this computer alone is no use to anyone it is
 * sent to, so the card then says so and offers what can be sent instead, a contact sheet of the link's pictures or the
 * liked ones among them, turning to it in place (`onTurn`), until the reach of links changes.
 */
function SharePane({ store, picks, onTurn }: { store: Store; picks: PicturePick[]; onTurn(shown: Shown): void }) {
  const owner = useStore(store, (s) => s.project.owner)
  // One picture's link is about that picture: it is titled by it, as several pictures' by their project.
  const [title, setTitle] = useState(
    () => (picks.length === 1 && picks[0] && readImage(store.state.doc.nodes[picks[0].node])?.name) || store.state.project.name,
  )
  const [share, setShare] = useState<ShareInfo | null>(null)
  const [busy, setBusy] = useState(false)
  const link = useRef<HTMLInputElement>(null)
  const lan = useLanShare()
  const url = share && shareUrl(lan.origin, share)
  const picked = picks.length > 0
  // The link copied that only this computer opens, warned of until links reach elsewhere, as once the local network may
  // open them: set while rendering, as React keeps state from before, so it renders again at once, before painting.
  const [warned, setWarned] = useState<ShareInfo | null>(null)
  const [reach, setReach] = useState(lan.origin)
  if (reach !== lan.origin) {
    setReach(lan.origin)
    setWarned(null)
  }
  // What can be sent instead: a contact sheet of the link's pictures, when several are still on the canvas, or the liked
  // ones among them.
  const { doc } = store.state
  const theirs = warned ? sharedPicks(doc, warned) : []
  const liked = likedPicks(doc).filter((l) => theirs.some((p) => p.node === l.node && p.result === l.result))
  const ways = [
    ...(theirs.length > 1
      ? [
          <button
            key="sheet"
            className="link"
            onClick={() => onTurn({ kind: 'sheet', picks: theirs, liked: false, label: '链接中的图片' })}
          >
            拼图
          </button>,
        ]
      : []),
    ...(liked.length > 0
      ? [
          <button
            key="liked"
            className="link"
            onClick={() => onTurn({ kind: 'export', picks: liked, liked: false, label: '链接中喜欢的图片' })}
          >
            导出喜欢的图片
          </button>,
        ]
      : []),
  ]

  const create = async () => {
    setBusy(true)
    try {
      if (!(await named(store, picks, '分享'))) return
      setShare(await api.createShare(picks, title))
    } catch (error) {
      act.failed(error)
    } finally {
      setBusy(false)
    }
  }
  const copyOut = async (given: ShareInfo, field?: HTMLInputElement | null) => {
    await copyLink(shareUrl(lan.origin, given), field)
    setWarned(loopback() && !lan.address ? given : null)
  }
  const copy = () => share && copyOut(share, link.current)

  return (
    <>
      <div className="deliver-body">
        {share && url ? (
          // Copied by the card's main button; a second copy icon here would do the same.
          <Option label="链接">
            <input
              ref={link}
              className="deliver-input"
              aria-label="分享链接"
              readOnly
              value={url}
              onFocus={(e) => e.currentTarget.select()}
            />
            <Reach lan={lan} />
          </Option>
        ) : (
          picked && (
            <Option label="标题">
              <input className="deliver-input" aria-label="标题" value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} />
              <Reach lan={lan} />
            </Option>
          )
        )}
        <LanShareOptions lan={lan} Line={Option} />
        <p className="deliver-note">
          {owner !== undefined
            ? `只有所有者「${owner}」能分享这个项目和管理它的链接。`
            : !picked
              ? '在画布上选中图片，右键选「分享链接」创建新链接。'
              : share
                ? '对方只能浏览这些图片并标记喜欢。'
                : '对方只能浏览这些图片的当前版本并标记喜欢，无法访问项目的其他内容。'}
        </p>
      </div>
      {warned && (
        <div className="deliver-done deliver-warn" role="status">
          <span>{ways.length ? '这个链接只能在这台电脑上打开，发给别人请改用' : '这个链接只能在这台电脑上打开。'}</span>
          {ways.length > 0 && <span className="links">{ways}</span>}
        </div>
      )}
      {owner === undefined && <ShareLinks copy={(given) => void copyOut(given)} />}
      {picked && (
        <Actions>
          {owner !== undefined ? (
            <Unavailable look="deliver-primary" reason="owner" why={`只有所有者「${owner}」能分享这个项目`}>
              创建链接
            </Unavailable>
          ) : share ? (
            <button className="deliver-primary" onClick={() => void copy()}>
              复制链接
            </button>
          ) : (
            <button className="deliver-primary" disabled={busy} onClick={() => void create()}>
              创建链接
            </button>
          )}
        </Actions>
      )}
    </>
  )
}

/**
 * The open project's links given out, newest first, with what viewers did with them; they change as viewers like.
 * Revoking one asks once more, as a revoked link cannot be given back.
 */
function ShareLinks({ copy }: { copy(share: ShareInfo): void }) {
  const [shares, setShares] = useState<ShareInfo[] | null>(null)
  const [revoking, setRevoking] = useState<string | null>(null)
  useEffect(() => {
    const stop = api.on('shares', setShares)
    void api.listShares().then(setShares, act.failed)
    return stop
  }, [])
  if (!shares?.length) return null
  return (
    <section className="deliver-shares" aria-label="已分享的链接">
      <h3>
        已分享
        <Chip>{shares.length} 个</Chip>
      </h3>
      <ul>
        {shares.map((s) => {
          const likes = s.pictures.reduce((n, p) => n + p.likes.length, 0)
          return (
            <li key={s.id} className="deliver-share">
              <div className="deliver-share-text">
                <span className="deliver-share-name">
                  {s.title}
                  <Chip>{s.pictures.length} 张</Chip>
                </span>
                <span className="library-facts">
                  <Stat label="创建于">{dateTime(s.created)}</Stat>
                  <Stat label="访问" mono>
                    {s.views} 次
                  </Stat>
                  <Stat label="喜欢" mono>
                    {likes} 次
                  </Stat>
                </span>
                <span className="share-pictures">
                  {s.pictures.map((p, i) => {
                    const names = p.likes.flatMap((l) => (l.name ? [l.name] : []))
                    const anonymous = p.likes.length - names.length
                    const who = [...names, ...(anonymous ? [`${anonymous} 位未署名的访客`] : [])].join('、')
                    return (
                      <span key={i} className="share-picture" data-tip={p.likes.length ? `${p.name}：${who} 喜欢` : `${p.name}：暂无喜欢`}>
                        <img src={thumbUrl(p.asset)} alt={p.name} />
                        {p.likes.length > 0 && (
                          <span className="share-likes">
                            <Heart filled />
                            {p.likes.length}
                          </span>
                        )}
                      </span>
                    )
                  })}
                </span>
              </div>
              <span className="deliver-share-actions">
                <IconButton label="复制链接" small onClick={() => copy(s)}>
                  <Copy />
                </IconButton>
                {revoking === s.id ? (
                  <>
                    <button className="link bad" onClick={() => void api.revokeShare(s.id).catch(act.failed)}>
                      确认撤销
                    </button>
                    <button className="link quiet-link" onClick={() => setRevoking(null)}>
                      取消
                    </button>
                  </>
                ) : (
                  <IconButton label="撤销链接" small onClick={() => setRevoking(s.id)}>
                    <Revoke />
                  </IconButton>
                )}
              </span>
            </li>
          )
        })}
      </ul>
      <p className="deliver-note">撤销后链接立即失效，访客无法再打开；项目中的图片不受影响。</p>
    </section>
  )
}
