/** Making the picture of a shot where the shot is: the button that does it, what keeps it from going, and its run. */
import type { RunState } from '@picreation/kernel/shared/api'
import { onColab } from '@picreation/kernel/shared/calls/colab'
import { money, readImage, shownResult } from '@picreation/kernel/shared/image'
import { mediaOf } from '@picreation/kernel/shared/media'
import type { Cost } from '@picreation/plugin-api'
import { useRef, useState, type RefObject } from 'react'
import * as act from '../actions'
import { api } from '../bridge'
import { PlaceAction } from '../canvas/cardControls/RecipeChips'
import { DeclinedMenu, LacksMenu, TierMenu } from '../canvas/cardControls/RunMenus'
import { busy, lacksOf, openPlaceFix, startsFrom, type CardActions } from '../canvas/cardControls/run'
import { BusyRun } from '../canvas/cardControls/RunButtons'
import { estimateTip, inputShortLabel } from '../canvas/cardControls/runCheck'
import { Failed, OVER_STYLE } from '../canvas/cardControls/Results'
import { RunMenu } from '../canvas/controls'
import { ChineseUnread } from '../canvas/EnglishPrompt'
import { useRunStep } from '../canvas/hooks/useCheck'
import { aboutSeconds, amounts, statusOf, useQueuePlace, useServerRate, waitLabel, waitTip, type Estimated } from '../canvas/RecipeBar'
import { RunStatus } from '../canvas/RunStatus'
import { StartMenu } from '../firstRun/start'
import * as icon from '../icons'
import { goTo } from '../pages'
import { holds, lostJob, useStore, type Store } from '../store'
import { toast } from '../toast'
import { Unavailable } from '../ui/labels'
import { makeShots, makingOf, shotTarget, takePicture, translatedShots, type MakeStop, type ShotMake } from './shotMakes'
import { ShotThumbImage, stillUrl } from './shotPresentation'
import { runOf } from './ShotState'
import './shotMake.css'

/** What a page of the shots does about what keeps one from being made. */
export interface MakeWays {
  /** Opens the shot's 模型 or 运行于. */
  choose(shot: string, what: 'model' | 'place'): void
  /** Opens the shot's details, where what feeds it is. */
  details(shot: string): void
  /** Puts the keys in the shot's words. */
  words(shot: string): void
  /** Has a shot that has no card yet made with `model`. */
  swap(shot: string, model: string): void
}

/** The time, the price where there is one, and the `rate` of a server's GPU: a run that is free says its time alone. */
function makeWords(e: Estimated | null, rate: Cost | null): string {
  if (!e) return ''
  const price = amounts(
    e.costs.filter(({ amount }) => amount !== 0),
    !!e.unpriced,
  )
  return [e.seconds !== undefined && aboutSeconds(e.seconds), price, rate && hourly(rate)].filter(Boolean).join('，')
}

/** What an hour of a server's GPU costs, as a run there is charged. */
export const hourly = (rate: Cost): string => `${money(rate)}/显卡小时`

/** What the button says while `stop` holds, and why. */
function stopWords(store: Store, { card }: ShotMake, stop: MakeStop): { label: string; tip: string } {
  if (stop === 'prompt') return { label: '缺画面描述', tip: '请先填写画面描述' }
  if (stop === 'lacking') {
    const label = `缺 ${card === undefined ? 1 : lacksOf(store.state, card)} 项`
    return { label, tip: `${label}：补齐后才能生成` }
  }
  return 'input' in stop ? { label: inputShortLabel(stop.input), tip: stop.input } : { label: stop.label, tip: stop.reason }
}

/**
 * The button that makes `make`, or goes to the one thing that keeps it from being made, as its card's run button does.
 * `press` makes something else in its place, as the button for all of them does, whose words are `children`.
 */
export function MakeButton({
  store,
  episode,
  make,
  ways,
  look = 'story-btn sm',
  press,
  starting,
  words,
  offerTranslation = false,
  children = '生成画面',
}: {
  store: Store
  episode: string
  make: ShotMake
  ways: MakeWays
  look?: string
  press?: () => void
  /** Whether what `press` makes is on its way already. */
  starting?: boolean
  words?: string
  /** On the wall the footer offers a single translation for all the missing shots instead. */
  offerTranslation?: boolean
  children?: string
}) {
  const at = useRef<HTMLSpanElement>(null)
  const menu = useState(false)
  const isStarting = useStore(store, (s) => s.starting.has(makingOf(make.shot)) || (make.card !== undefined && s.starting.has(make.card)))
  const isMaking = press ? !!starting : isStarting
  const mayMake = useStore(store, (s) => holds(s, 'run') && (make.card !== undefined || holds(s, 'edit')))
  const lost = useStore(store, (s) => (make.card === undefined ? undefined : lostJob(s, make.card)))
  const backend = useStore(store, (s) => s.backend)
  const { shot, card, recipe, stop } = make
  const rate = useServerRate(store, [recipe.model])
  const says = words ?? makeWords(make.cost, rate)
  if (!mayMake)
    return (
      <Unavailable look={look} reason="viewer" why="不能生成画面">
        {children}
      </Unavailable>
    )
  const told = stop && !press ? stopWords(store, make, stop) : null
  const place = stop && typeof stop === 'object' && 'fix' in stop ? stop : null
  const go = () => {
    if (press) press()
    else if (!stop && lost) void api.reconnect(lost.id).catch(act.failed)
    else if (!stop) void makeShots(store, episode, [make])
    else if (stop === 'lacking') menu[1](true)
    else if (stop === 'prompt') ways.words(shot)
    else if ('input' in stop) {
      ways.details(shot)
      toast(stop.input)
    } else
      openPlaceFix(store, stop, {
        choose: () => ways.choose(shot, 'place'),
        model: () => ways.choose(shot, 'model'),
        lacking: () => menu[1](true),
      })
  }
  const waits = !press && lost ? waitLabel(lost) : null
  const tip = told?.tip ?? (waits && lost ? waitTip(lost) : `${children}${estimateTip(make.cost, !!make.cost?.unpriced, rate)}`)
  const button = (
    <button
      type="button"
      className={told ? `${look} blocked` : look}
      disabled={isMaking}
      aria-description={press ? undefined : tip}
      data-tip={press ? undefined : tip}
      onClick={go}
    >
      <icon.Generate />
      {place?.fix !== 'choose' && <span>{isMaking ? '生成中' : (waits ?? children)}</span>}
      {told && <span className={place?.fix === 'choose' ? '' : 'shot-make-stop'}>{told.label}</span>}
      {!told && !waits && !isMaking && says && <span className="shot-make-price">{says}</span>}
    </button>
  )
  return (
    <>
      {offerTranslation && !stop && !isMaking && !lost && !make.ordered && (
        <ChineseUnread
          store={store}
          items={[{ key: shotTarget(make), runs: make.runs }]}
          put={(words) => translatedShots(store, episode, [make], words)}
        />
      )}
      <span className="shot-make-go" ref={at}>
        <button
          type="button"
          className={told ? `${look} blocked` : look}
          disabled={isMaking}
          aria-description={press ? undefined : tip}
          data-tip={press ? undefined : tip}
          onClick={go}
        >
          <icon.Generate />
          {place?.fix !== 'choose' && <span>{isMaking ? '生成中' : (waits ?? children)}</span>}
          {told && <span className={place?.fix === 'choose' ? '' : 'shot-make-stop'}>{told.label}</span>}
          {!told && !waits && !isMaking && says && <span className="shot-make-price">{says}</span>}
        </button>
        {stop === 'lacking' && card !== undefined && <LacksMenu store={store} id={card} recipe={recipe} made={undefined} shown={menu} />}
        {place?.fix === 'swap' && (
          <DeclinedMenu
            store={store}
            anchor={at}
            shown={menu}
            rows={[{ model: recipe.model, ids: card === undefined ? [] : [card] }]}
            {...(card === undefined && { put: (model: string) => ways.swap(shot, model) })}
          />
        )}
        {place?.fix === 'tier' && card !== undefined && <TierMenu store={store} anchor={at} shown={menu} ids={[card]} />}
        {startsFrom(backend, place) && <StartMenu store={store} anchor={at} shown={menu} />}
      </span>
    </>
  )
}

/** 选择已有图片: the stills of the project, one of which the shot then shows. */
function PictureChoice({
  store,
  episode,
  shot,
  choices,
}: {
  store: Store
  episode: string
  shot: string
  choices: readonly { id: string; name: string }[]
}) {
  const at = useRef<HTMLSpanElement>(null)
  const menu = useState(false)
  const isMaking = useStore(store, (s) => s.starting.has(makingOf(shot)))
  return (
    <span className="shot-make-go" ref={at}>
      <button
        type="button"
        className="story-btn sm quiet"
        disabled={isMaking || !choices.length}
        data-tip={choices.length ? undefined : '项目中还没有图片'}
        onClick={() => menu[1](true)}
      >
        选择已有图片
      </button>
      <Pictures store={store} anchor={at} shown={menu} choices={choices} pick={(id) => void takePicture(store, episode, shot, id)} />
    </span>
  )
}

function Pictures({
  store,
  anchor,
  shown,
  choices,
  pick,
}: {
  store: Store
  anchor: RefObject<HTMLElement | null>
  shown: readonly [boolean, (open: boolean) => void]
  choices: readonly { id: string; name: string }[]
  pick(id: string): void
}) {
  return (
    <RunMenu anchor={anchor} shown={shown} menuClass="shot-pictures">
      {(close) =>
        choices.map(({ id, name }) => {
          const p = readImage(store.state.doc.nodes[id])
          const result = p && shownResult(p)
          const still = result && stillUrl(mediaOf(name, result, id))
          return (
            <button
              key={id}
              type="button"
              aria-label={name}
              data-tip={name}
              onClick={() => {
                pick(id)
                close()
              }}
            >
              {still && <ShotThumbImage src={still} alt="" fallback={name} />}
            </button>
          )
        })
      }
    </RunMenu>
  )
}

/** What a card does that stands for a shot on another page than the canvas, which the canvas shows it for. */
const actionsOf = (store: Store): CardActions => ({
  run: (id) => void act.run(store, [id]),
  cancel: (id) => act.stopRun(store, id),
  fix: (id, index, said) => void act.applyFix(store, id, index, said),
  review: (id) => goTo(store, { card: id }),
  select: (id) => goTo(store, { card: id }),
  edit: (node) => goTo(store, { edit: { node, from: 'board' } }),
  askPrompt: (id) => goTo(store, { card: id }),
})

/** The run of shot `shot`, while it waits, is under way or failed: how far it is with its stop, or why it failed with what helps. */
function ShotRun({ store, run }: { store: Store; run: RunState | undefined }) {
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const queue = useQueuePlace(store, run?.node ?? '')
  const step = useRunStep(store, run?.node ?? '', run)
  if (!run) return null
  const actions = actionsOf(store)
  if (busy(run))
    return (
      <div className="shot-run">
        <RunStatus store={store} status={statusOf(run, 'fresh', queue, undefined, step)} run={run} className="shot-run-words" />
        {mayRun && <BusyRun store={store} id={run.node} run={run} actions={actions} />}
      </div>
    )
  if (run.state !== 'failed' || run.interrupted) return null
  const retry =
    !mayRun || onColab(run)
      ? undefined
      : run.kind === 'steps'
        ? (shown?: Parameters<typeof act.retrySteps>[2]) => void act.retrySteps(store, run, shown)
        : () => void act.retryPicture(store, run)
  return (
    <Failed store={store} id={run.node} run={run} mayRun={mayRun} mayEdit={mayEdit} actions={actions} retry={retry} inspected={false} />
  )
}

/** The shot's run, or the ways to make a picture. Only a single shot can ask for another version. */
export function ShotCell({
  store,
  episode,
  shot,
  make,
  ways,
  choices,
  primary = false,
  offerTranslation = false,
}: {
  store: Store
  episode: string
  shot: string
  make: ShotMake | undefined
  ways: MakeWays
  choices: readonly { id: string; name: string }[]
  primary?: boolean
  offerTranslation?: boolean
}) {
  const run = useStore(store, (s) => runOf(s, shot, make?.card))
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const failed = run?.state === 'failed' && !run.interrupted
  // A card whose run failed is made again by the ways of its failure, but another picture will do as well.
  const again = failed && run.node === make?.card
  if (!make && !failed && !busy(run)) return null
  return (
    <div className="shot-cell" style={OVER_STYLE}>
      <ShotRun store={store} run={run} />
      {make && (!again || mayEdit) && (
        <div className="shot-ways">
          {!again && (
            <MakeButton
              store={store}
              episode={episode}
              make={make}
              ways={ways}
              offerTranslation={offerTranslation}
              look={primary && !make.stop ? 'story-btn primary' : 'story-btn sm'}
            >
              {make.count > 1 ? `${make.again ? '再来' : '生成画面'} ${make.count} 张` : make.again ? '再来一张' : '生成画面'}
            </MakeButton>
          )}
          {mayEdit && (!make.again || again) && <PictureChoice store={store} episode={episode} shot={shot} choices={choices} />}
        </div>
      )}
    </div>
  )
}
