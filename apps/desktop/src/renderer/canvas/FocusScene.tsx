/**
 * The 3D view of a picture's page, drawn: the state looked at and the cards around it (focus.ts) in the world, where the
 * camera's one transform moves them with it. The page's rail, panel and row of states stay over it as they are over the
 * flat picture. The scene is built, laid out and decoded while its picture is selected on its own and only shown once it
 * opens, so opening it renders nothing new and the camera starts to fly in the next frame.
 */
import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { ProjectDocument } from '@picreation/core'
import { assetUrl, thumbUrl, type Contribution } from '@picreation/kernel/shared/api'
import { inputSlot, modelInputs, readImage, roleName, shownResult } from '@picreation/kernel/shared/image'
import { stillOf, type MediaAsset } from '@picreation/kernel/shared/media'
import { roleHue } from '@picreation/kernel/shared/roles'
import { stepsOf } from '@picreation/kernel/shared/steps'
import { readText } from '@picreation/kernel/shared/text'
import { steppedWidth } from '@picreation/kernel/shared/thumbs'
import * as act from '../actions'
import { PluginMount } from '../plugins/PluginMount'
import { useWhenContext, visible } from '../registry'
import { holds, useStore, type Store } from '../store'
import * as icon from '../icons'
import { PERSPECTIVE, stateBox, type Rect } from './camera'
import { DiffChips } from './DiffChips'
import type { Frame, StepKinds } from './EditLayer'
import { inUse } from './editPage'
import type { FocusFrame } from './hooks/useCameraBinding'
import { Clip, useDecodedSrc } from './ImageNode'
import { RunOverlay } from './NodeCard'
import {
  cardKey,
  cardsAround,
  focusCamera,
  focusCards,
  focusLayout,
  LIFT,
  stepCard,
  type FocusCard,
  type FocusCards,
  type FocusLayout,
  type Placed,
  type ResultCard,
} from './focus'
import { stepName, type RunningState } from './stepState'
import { useView, type View } from './view'

/** A picture's 3D view as the canvas holds it: its cards, where they sit, the camera's way in, and the card chosen. */
export interface FocusView {
  id: string
  rect: Rect
  cards: FocusCards
  layout: FocusLayout
  frame: FocusFrame
  /** One of `cards`; nothing chosen is the picture itself. */
  chosen: FocusCard | null
  choose(card: FocusCard | null): void
  /** The camera's zoom once the view is open, which the cards' thumbnails are loaded for. */
  zoom: number
}

/**
 * The 3D view of picture `id` at `rect`, or null without one, looked at as step `look` made it, or as made (null);
 * undefined for the state in use, as the page opens on. `panel` and `library` say whether the page's panel and 设定与素材
 * are open, whose parts of the window the camera keeps the view out of, and `open` whether the view shows. The card chosen goes back to none for
 * another picture, and once the view is left, so it opens again on the picture itself.
 */
export function useFocusView({
  store,
  view,
  doc,
  id,
  rect,
  look,
  panel,
  library = false,
  open,
}: {
  store: Store
  view: View
  doc: ProjectDocument
  id: string | null
  rect: Rect | null
  look: string | null | undefined
  panel: boolean
  library?: boolean
  open: boolean
}): FocusView | null {
  const { entries } = useStore(store, (s) => s.contributions)
  const context = useWhenContext(store)
  const depthCards = useMemo(
    () =>
      visible(
        entries.filter((e): e is Contribution<'depthCards'> => e.kind === 'depthCards'),
        context,
      ),
    [entries, context],
  )
  const viewport = useView(view, (v) => v.viewport)
  // The card chosen is kept as what it stands for, so a result made current moves no choice onto another card; one no
  // longer in the view is no choice.
  const [chosen, setChosen] = useState<{ id: string; key: string | null }>({ id: '', key: null })
  useEffect(() => {
    if (!open) setChosen({ id: '', key: null })
  }, [open])
  const cards = useMemo(() => {
    const p = id === null ? null : readImage(doc.nodes[id])
    return id !== null && p ? focusCards(doc, id, look === undefined ? inUse(p) : look, depthCards) : null
  }, [doc, id, look, depthCards])
  // `rect` is a new object on every render of the canvas; its values are what count.
  const placed = rect !== null
  const [x, y, w, h] = rect ? [rect.x, rect.y, rect.w, rect.h] : [0, 0, 0, 0]
  const choice = useMemo(
    () => (cards && chosen.id === id && cardsAround(cards).find((c) => cardKey(c) === chosen.key)) || null,
    [cards, chosen, id],
  )
  // Only an older result chosen takes room beside the picture, so the camera makes way for it as it is picked and goes
  // back once it is put down.
  const olderChosen = choice?.kind === 'result'
  const layout = useMemo(() => cards && focusLayout({ x, y, w, h }, cards, olderChosen), [cards, x, y, w, h, olderChosen])
  // One object while nothing it holds changes, so the scene, which is memoised, draws again only then.
  return useMemo(() => {
    if (id === null || !placed || !cards || !layout) return null
    const frame: FocusFrame = { node: id, to: (vp) => focusCamera(layout, { x: x + w / 2, y: y + h / 2 }, vp, panel, library) }
    return {
      id,
      rect: { x, y, w, h },
      cards,
      layout,
      frame,
      chosen: choice,
      choose: (card) => setChosen({ id, key: card && cardKey(card) }),
      zoom: frame.to(viewport).z,
    }
  }, [id, placed, x, y, w, h, cards, layout, choice, viewport, panel, library])
}

/** Puts older result `card` of picture `id` in use. */
const putInUse = (store: Store, id: string, card: ResultCard) =>
  void (card.step === null ? act.setCurrent(store, id, card.nth - 1) : act.chooseVariant(store, id, card.step, card.result))

/**
 * What the keys and the wheel do in 3D view `focus`: choose the `i`th card around the picture, or put it down when it is
 * the one chosen; go `by` places through the cards of its kind (`stepCard`); put an older result chosen in use where the
 * page may edit, or open an input chosen (`openInput`); and put a card chosen down, false with none.
 */
export function focusKeysOf(store: Store, focus: FocusView, mayEdit: boolean, openInput: (node: string) => void) {
  return {
    pick: (i: number) => {
      const card = cardsAround(focus.cards)[i]
      if (card) focus.choose(card === focus.chosen ? null : card)
    },
    step: (by: -1 | 1) => focus.choose(stepCard(focus.cards, focus.chosen, by)),
    use: () => {
      const card = focus.chosen
      if (card?.kind === 'result' && mayEdit) putInUse(store, focus.id, card)
      else if (card && 'from' in card) openInput(card.from)
    },
    putDown: () => {
      if (!focus.chosen) return false
      focus.choose(null)
      return true
    },
  }
}

const placeStyle = (at: Placed, lift: number, extra?: CSSProperties): CSSProperties => ({
  transform: `translate3d(${at.x}px, ${at.y}px, ${at.z + lift}px)`,
  width: at.w,
  height: at.h,
  ...extra,
})

/** How much of the card `i` places back in the fan, from 0, the page's background covers: more the further back. */
const faded = (i: number) => ({ '--faded': 0.35 * (1 - 0.8 ** (i + 1)) }) as CSSProperties

/** Picture `focus.id`'s 3D view, in the world. Hidden until `open`, so it is ready when the view opens. */
export const FocusScene = memo(function FocusScene({
  store,
  doc,
  focus,
  shown: looked,
  run,
  open,
  leaving,
  kinds,
  review,
  openInput,
}: {
  store: Store
  doc: ProjectDocument
  focus: FocusView
  /** What the page shows of the picture (`editFrame`); none before it opens, when it is the picture as used. */
  shown: Frame | undefined
  /** The run that makes what it shows (`runMaking`). */
  run: RunningState | undefined
  open: boolean
  /**
   * The page lays the picture flat: the cards around it slide out of the window as the camera goes there, and slide back
   * in when 3D 视图 is chosen again.
   */
  leaving: boolean
  kinds: StepKinds
  /** Reviews every result of the picture, the ones not drawn behind it too. */
  review(id: string): void
  /** Goes to the picture or the text `node`, which feeds this one. */
  openInput(node: string): void
}) {
  const { id, rect, cards, layout, chosen, choose, zoom } = focus
  const scene = useRef<HTMLDivElement>(null)
  const backend = useStore(store, (s) => s.backend)
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  // The clip the person paused, by its file: it plays in the view until paused, and another clip shown plays again.
  const [paused, setPaused] = useState<string | null>(null)
  // Hidden, the scene's pictures are fetched but decoded only as they first show, in the opening frames; decoding them
  // now keeps that out. Only a head start: a picture that cannot be decoded shows, once open, as it would anyway.
  useEffect(() => {
    if (open) return
    for (const image of scene.current?.querySelectorAll('img') ?? []) image.decode().catch(() => undefined)
  }, [open, focus])
  const p = readImage(doc.nodes[id])
  const next = looked ?? (p ? shownResult(p) : undefined)
  // It takes the place of what is `drawn` once its file is decoded, with its shape: before that, the file drawn would be
  // cropped to the new shape. To `useDecodedSrc` they are all one picture, `id`.
  const [drawn, setDrawn] = useState(next)
  const file = next && stillOf(next)
  const url = file && assetUrl(file)
  const decoded = useDecodedSrc(id, url) === url || !url
  if (decoded && drawn?.asset !== next?.asset) setDrawn(next)
  if (!p) return null
  const shown = decoded ? next : drawn
  const box = shown ? stateBox(rect, shown.height / shown.width) : rect
  const stopped = shown !== undefined && paused === shown.asset
  // A clip plays in the view, as on its card, with its scrubber; a picture shows its full file.
  const main =
    shown?.kind === 'video' ? (
      <Clip
        key={shown.asset}
        result={shown}
        name={p.name}
        small={false}
        playing={open && !chosen && !stopped}
        hidden={false}
        src={assetUrl}
      />
    ) : (
      shown && <img src={assetUrl(shown.asset)} alt="" draggable={false} />
    )
  const thumb = (asset: string, w: number) => thumbUrl(asset, steppedWidth(w * zoom, window.devicePixelRatio) ?? 1024)
  const still = (r: MediaAsset | undefined, at: Placed) => {
    const file = r && stillOf(r)
    return file && <img src={thumb(file, at.w)} alt="" draggable={false} />
  }

  const face = (card: FocusCard, at: Placed): { label: string; body: ReactNode; tab?: ReactNode; hue?: number } => {
    switch (card.kind) {
      case 'input': {
        const source = readImage(doc.nodes[card.from])
        const inputSpec = p.recipe ? modelInputs(backend, p.recipe.model, p.recipe.output) : undefined
        const input = inputSpec && p.recipe ? inputSlot(backend, p.recipe.model, inputSpec, card.role) : undefined
        const name = input?.name ?? roleName[card.role]
        const strength =
          card.role === 'init' && inputSpec?.strength
            ? p.recipe?.strength
            : card.role === 'control'
              ? p.recipe?.control.strength
              : undefined
        return {
          label: `${name}：${source?.name ?? '未命名'}`,
          body: still(source ? shownResult(source) : undefined, at),
          tab: (
            <>
              {name}
              {strength !== undefined && <span className="focus-value">{strength.toFixed(2)}</span>}
            </>
          ),
          hue: roleHue[card.role],
        }
      }
      case 'text': {
        const text = readText(doc.nodes[card.from])
        return {
          label: `提示词片段：${text?.name ?? '未命名'}`,
          body: <p className="focus-words">{text?.text}</p>,
          tab: '提示词片段',
          hue: roleHue.prompt,
        }
      }
      case 'result': {
        const step = card.step === null ? undefined : stepsOf(p).find((s) => s.id === card.step)
        const of = step && stepName(kinds, step.kind)
        const nth = `第 ${card.nth} ${card.result.kind === 'video' ? '段' : '张'}`
        return { label: of ? `${of} ${nth}` : nth, body: still(card.result, at) }
      }
      case 'plugin':
        return {
          label: card.entry.data.title,
          body: (
            <PluginMount
              store={store}
              plugin={card.entry.plugin}
              component={card.entry.id}
              props={{ id }}
              fallback={<span className="focus-plugin">{card.entry.data.title}</span>}
            />
          ),
          tab: card.entry.data.title,
        }
    }
  }
  const all = [
    ...cards.inputs.map((card, i) => ({ card, at: layout.inputs[i], style: undefined })),
    ...cards.older.map((card, i) => ({ card, at: layout.older[i], style: faded(i) })),
    ...cards.plugins.map((card, i) => ({ card, at: layout.plugins[i], style: undefined })),
  ]
  const restWords = `还有 ${cards.rest} 张`
  return (
    <div
      ref={scene}
      className={`focus-scene${open ? ' open' : ''}${leaving ? ' leaving' : ''}`}
      // Its tabs keep at least the size they have at 100 %: at the view's own zoom, a small window shrank their 12 px
      // text to 6. Its buttons, controls, keep the size they have on a card at 100 % (--control).
      style={{ '--away': `${3 * rect.w}px`, '--ui': Math.max(1, 1 / zoom), '--control': 1 / zoom } as CSSProperties}
      aria-hidden={!open}
    >
      <svg className="focus-wires" width="1" height="1" aria-hidden="true">
        {cards.inputs.map((card, i) => {
          const at = layout.inputs[i]
          if (!at) return null
          const to = { x: box.x, y: box.y + (box.h * (i + 1)) / (cards.inputs.length + 1) }
          const from = { x: at.x + at.w, y: at.y + at.h / 2 }
          const dx = (to.x - from.x) / 2
          return (
            <path
              key={card.edge}
              d={`M${from.x} ${from.y}C${from.x + dx} ${from.y} ${to.x - dx} ${to.y} ${to.x} ${to.y}`}
              style={{ '--hue': roleHue[card.kind === 'text' ? 'prompt' : card.role], strokeWidth: (2.5 * rect.w) / 420 } as CSSProperties}
            />
          )
        })}
      </svg>
      {/* Not a <button>: it holds a clip's scrubber. */}
      <div
        role="button"
        tabIndex={-1}
        className={`focus-card main${chosen ? '' : ' chosen'}`}
        style={placeStyle({ ...box, z: 0 }, 0)}
        aria-label={`当前：${p.name}`}
        aria-pressed={!chosen}
        onClick={() => choose(null)}
      >
        <div className="card2d-media">
          {main}
          {/* The row of states and the panel say how a run ended. */}
          <RunOverlay store={store} id={id} run={run} badge={null} />
          {shown?.kind === 'video' && (
            // A click on it is for the clip that shows, which the card's own click would change.
            <span className="focus-play" onClick={(e) => e.stopPropagation()}>
              <icon.IconButton small label={stopped ? '播放' : '暂停'} onClick={() => setPaused(stopped ? null : shown.asset)}>
                <icon.Play playing={!stopped} />
              </icon.IconButton>
            </span>
          )}
        </div>
      </div>
      {layout.more && (
        <button
          type="button"
          className="focus-card more"
          style={placeStyle(layout.more, 0, faded(cards.older.length))}
          aria-label={restWords}
          data-tip={restWords}
          onClick={() => review(id)}
        >
          {/* Undoes the camera's zoom and how small the card's place far back shows it, so it reads at its size there. */}
          <span className="focus-rest" style={{ zoom: (1 - (layout.more.z * zoom) / PERSPECTIVE) / zoom }}>
            +{cards.rest}
          </span>
        </button>
      )}
      {all.map(({ card, at, style }) => {
        if (!at) return null
        const picked = chosen === card
        const { label, body, tab, hue } = face(card, at)
        // The chosen card stands forward; an older result comes out of the stack to its place in front of the picture.
        const out = picked && card.kind === 'result' && layout.lifted
        const lift = picked && !out ? (LIFT * rect.w) / 420 : 0
        return (
          <div
            key={`${cardKey(card)} ${card.kind === 'result' ? card.nth : ''}`}
            role="button"
            tabIndex={-1}
            className={`focus-card ${card.kind}${picked ? ' chosen' : ''}`}
            style={placeStyle(out ? { ...out, w: at.w, h: at.h } : at, lift, {
              ...(hue !== undefined && { '--hue': hue }),
              ...style,
            } as CSSProperties)}
            aria-label={label}
            aria-pressed={picked}
            onClick={() => choose(card)}
            onDoubleClick={'from' in card ? () => openInput(card.from) : undefined}
          >
            {body}
            {tab && <span className="focus-tab">{tab}</span>}
            {/* An older result's corner is on the chosen one only, so the stacked ones never overlap. */}
            {picked && card.kind === 'result' && (
              <span className="focus-corner">
                {card.step === null && <DiffChips store={store} doc={doc} then={card.result} now={p.results[p.current]} />}
                {mayEdit && (
                  <button
                    className="focus-use"
                    onClick={(e) => {
                      e.stopPropagation()
                      putInUse(store, id, card)
                    }}
                  >
                    <icon.Pick />
                    设为当前
                  </button>
                )}
                <span className="focus-tab">{label}</span>
              </span>
            )}
          </div>
        )
      })}
    </div>
  )
})
