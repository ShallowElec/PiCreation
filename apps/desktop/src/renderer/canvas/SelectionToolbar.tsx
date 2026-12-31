/**
 * The selection toolbar: a pill above what is selected, or below it, in screen space, with what can be done to it. What
 * is set on it is its card's and 更多参数's (Inspector.tsx), which `ParamsButton` opens where no card shows its ⚙. One picture gets
 * 变体, 喜欢, 聚焦 and 编辑, and ⋯ with the rest, as its right-click menu lists them too (cardActions.tsx); one text
 * only ⋯; several cards get the selection bar's actions, a frame the frame bar's. Each ⋯ ends with what plugins place in its menu: `node.bar`,
 * `selection.bar` or `frame.bar`.
 */
import { createContext, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { contributionId } from '@picreation/kernel/shared/appContributions'
import { readImage, stepChain } from '@picreation/kernel/shared/image'
import { staleSteps } from '@picreation/kernel/shared/steps'
import * as act from '../actions'
import * as icon from '../icons'
import { useNarrow } from '../narrow'
import { useEditSteps, useKeyOf, useMenu } from '../registry'
import { holds, useStore, type Store } from '../store'
import { toScreen, type Rect } from './camera'
import { cardActions, lined, type CardAction, type PictureVerbs } from './cardActions'
import { IconMenu, MenuAction } from './controls'
import { useStepChecks } from './EditLayer'
import { toolbarSpot } from './geometry'
import { useActionsCheck } from './hooks/useCheck'
import type { CardTiers } from './lod'
import { paramsOpen, showParams } from './params'
import type { View } from './view'

/** Whether the toolbar around is in sight: what one out of sight says it costs, nobody was shown. */
const Seen = createContext(true)

/** Screen px the toolbar keeps from what is selected. */
const GAP = 12

/**
 * Holds `children` centred above `box()`, the world box of what is selected as drawn, at their size on screen at any
 * zoom; below it instead when above is out of `room()` or over a card of `others(near)`, the world boxes of the cards
 * near `near`, and inside `room()`, a screen box, whatever the camera does (`toolbarSpot`); hidden while what is
 * selected lies wholly out of `room()`. Out of the world, it follows the camera by one transform for each of its moves,
 * reading the boxes then, as a card's tier may have changed them.
 */
export function SelectionToolbar({
  view,
  box,
  others,
  room,
  children,
}: {
  view: View
  box: () => Rect | null
  others: (near: Rect) => Rect[]
  room: () => Rect
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [seen, setSeen] = useState(true)
  useLayoutEffect(() => {
    const place = () => {
      const b = box()
      const pill = ref.current?.firstElementChild
      if (!b || !ref.current || !(pill instanceof HTMLElement)) return
      const within = room()
      // The bars in it wrap rather than run out of the window.
      pill.style.maxWidth = `${within.w}px`
      const cam = view.camera
      const corner = toScreen(cam, b)
      const shown = { ...corner, w: b.w * cam.z, h: b.h * cam.z }
      const size = { w: pill.offsetWidth, h: pill.offsetHeight }
      // Where it may go, above or below, in the world, to find the cards it could cover; above a label too (toolbarSpot),
      // which is no taller than itself.
      const reach = (2 * GAP + 3 * size.h) / cam.z
      const near = { x: b.x + b.w / 2 - size.w / 2 / cam.z, y: b.y - reach, w: size.w / cam.z, h: b.h + 2 * reach }
      const covered = others(near).map((o) => ({ ...toScreen(cam, o), w: o.w * cam.z, h: o.h * cam.z }))
      const at = toolbarSpot(shown, size, within, covered, GAP)
      // Hidden, not unmounted, while the selection is out of sight, so it is back as it comes back in.
      ref.current.style.visibility = at ? '' : 'hidden'
      setSeen(at !== null)
      if (at) ref.current.style.transform = `translate(${at.x}px, ${at.y}px)`
    }
    place()
    // The control row can mount after the last camera frame when a compact card becomes full.
    const offView = view.subscribe(place)
    const offCards = view.tiers.subscribe(place)
    // A run under way changes how wide its bar is, without the canvas drawing the toolbar again.
    const sized = new ResizeObserver(place)
    if (ref.current?.firstElementChild) sized.observe(ref.current.firstElementChild)
    return () => {
      sized.disconnect()
      offView()
      offCards()
    }
  })
  return (
    <div ref={ref} className="toolbar2d">
      <div className="toolbar2d-pill">
        <Seen value={seen}>{children}</Seen>
      </div>
    </div>
  )
}

/** ⋯ with `children` and then, after a line, the commands plugins place in `menu`; nothing when it would be empty. */
export function MoreMenu({
  store,
  menu,
  children,
}: {
  store: Store
  menu: string
  children?: (close: () => void, anchor: HTMLElement | null) => ReactNode
}) {
  const entries = useMenu(store, menu)
  if (!children && !entries.length) return null
  return (
    <IconMenu label="更多" icon={<icon.More />}>
      {(close, anchor) => (
        <>
          {children?.(close, anchor)}
          {children && entries.length > 0 && <hr />}
          {entries.map((command) => (
            <MenuAction
              key={contributionId(command)}
              icon={<icon.Plugin />}
              label={command.data.title}
              onPick={() => {
                close()
                void act.runPluginCommand(contributionId(command))
              }}
            />
          ))}
        </>
      )}
    </IconMenu>
  )
}

/**
 * 更多参数, on the bar of what is selected: of several cards, or of picture `solo`, only while its card shows no ⚙, drawn
 * too small for one or imported, with nothing to set but what its results are.
 */
export function ParamsButton({ store, tiers, solo }: { store: Store; tiers: CardTiers; solo: string | null }) {
  const tier = useSyncExternalStore(tiers.subscribe, () => (solo === null ? undefined : tiers.of(solo)))
  const made = useStore(store, (s) => solo !== null && !!readImage(s.doc.nodes[solo])?.recipe)
  const open = useStore(store, (s) => paramsOpen(s, solo))
  const key = useKeyOf(store)
  if (made && tier === 'full') return null
  return (
    <icon.IconButton label={`更多参数 ${key('inspector')}`} pressed={open} onClick={() => showParams(store, !open)}>
      <icon.Settings />
    </icon.IconButton>
  )
}

/** Task actions have visible names. Compact tools keep their names in tooltips. */
const NAMED = new Set(['edit', 'variant', 'compare', 'imageToVideo', 'reference', 'same'])

/** Action `action` as a toolbar's icon, its tooltip naming it, then what it does or its key, or why it cannot be used now. */
export function ActionButton({ action: a, compact = false }: { action: CardAction; compact?: boolean }) {
  const named = !compact && NAMED.has(a.id)
  return (
    <icon.IconButton
      label={a.disabled ? `${a.label}：${a.disabled}` : [a.about ? `${a.label}：${a.about}` : a.label, a.hint].filter(Boolean).join(' ')}
      unavailable={!!a.disabled}
      {...(named && { name: a.label })}
      onClick={(e) => a.run(e.currentTarget)}
    >
      {(!named || a.id === 'imageToVideo' || a.id === 'compare') && a.icon}
    </icon.IconButton>
  )
}

/** Action `action` as a row of a toolbar's menu, which `close` closes before it runs from `anchor`. */
export function ActionRow({ action: a, close, anchor }: { action: CardAction; close: () => void; anchor: HTMLElement | null }) {
  const [asking, setAsking] = useState(false)
  if (a.choices)
    return (
      <>
        <MenuAction icon={a.icon} label={a.label} open={asking} onPick={() => setAsking(!asking)} />
        {asking &&
          a.choices.map(({ label, hint, disabled, run }) => (
            <MenuAction
              key={label + hint}
              inner
              label={label}
              {...(hint ? { hint } : {})}
              {...(disabled ? { disabled } : {})}
              onPick={() => {
                close()
                run()
              }}
            />
          ))}
      </>
    )
  return (
    <MenuAction
      icon={a.icon}
      label={a.label}
      {...(a.hint ? { hint: a.hint } : {})}
      {...(a.disabled ? { disabled: a.disabled } : {})}
      {...(a.badge ? { badge: a.badge } : {})}
      {...(a.drag ? { onDrag: a.drag } : {})}
      onPick={() => {
        close()
        a.run(anchor)
      }}
    />
  )
}

/**
 * The one card selected: a picture's actions (cardActions.tsx) on the toolbar, and in ⋯ the rest in their groups, then
 * plugins' `node.bar`; a text has only what ⋯ holds, as `verbs` are a picture's.
 */
export function CardTools({ store, id, verbs, params }: { store: Store; id: string; verbs: PictureVerbs; params?: ReactNode }) {
  // The actions read the card, the page's token, where its model runs and the folder saved to last when listed; these
  // draw them again as any changes.
  const node = useStore(store, (s) => s.doc.nodes[id])
  useStore(store, (s) => holds(s, 'edit'))
  useStore(store, (s) => holds(s, 'run'))
  useStore(store, (s) => holds(s, 'own'))
  useStore(store, (s) => s.backend)
  useStore(store, (s) => s.envs)
  useStore(store, (s) => s.preferences.exportFolder)
  // 继续 names what the steps out of date cost, once they are checked.
  const p = readImage(node)
  useStepChecks(store, id, p && staleSteps(stepChain(p)).length > 0 ? p : null, useEditSteps(store))
  const narrow = useNarrow()
  const key = useKeyOf(store)
  const check = useActionsCheck(store, id, useContext(Seen))
  if (!node) return null
  const actions = cardActions(store, [id], verbs, key, null, check)
  // On a phone, 图生视频 wins the last free spot over 做同款; where no model makes a video of a picture, 做同款 remains visible.
  const demoteSame = narrow && actions.some((a) => a.id === 'imageToVideo')
  return (
    <div className="bar">
      {actions
        .filter((a) => a.bar && !(demoteSame && a.id === 'same'))
        .map((a) => (
          <ActionButton key={a.id} action={a} compact={narrow && a.id !== 'imageToVideo' && !a.paid} />
        ))}
      {params}
      <MoreMenu store={store} menu="node.bar">
        {(close, anchor) =>
          lined(
            actions.filter((a) => !a.bar || (demoteSame && a.id === 'same')),
            (a) => <ActionRow key={a.id} action={a} close={close} anchor={anchor} />,
          ).map((row, i) => (row === 'line' ? <hr key={i} /> : row))
        }
      </MoreMenu>
    </div>
  )
}
