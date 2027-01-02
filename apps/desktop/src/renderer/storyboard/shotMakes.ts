/** Which shots of a storyboard lack a picture, what making each takes and costs, and making them where they stand. */
import type { ProjectDocument } from '@picreation/core'
import { leftOf } from '@picreation/kernel/shared/api'
import { readFilm, type Episode } from '@picreation/kernel/shared/film'
import {
  castOf,
  connectedSockets,
  currentInputs,
  inputEdges,
  inputSlot,
  modelBlocker,
  modelInputs,
  readImage,
  remakesSame,
  runRecipe,
  sendable,
  shotPrompt,
  shownAsset,
  sumCosts,
  takes,
  type CastMember,
  type Recipe,
} from '@picreation/kernel/shared/image'
import { readsNoChinese, withEnglish, type EnglishWords } from '@picreation/kernel/shared/promptLanguage'
import { withAvoided, withSettings } from '@picreation/kernel/shared/shotWords'
import type { JobCheck } from '@picreation/kernel/shared/places'
import { pickedRecipe, type BoardPick } from '@picreation/kernel/shared/shotRecipe'
import { cardsOf, shotShows } from '@picreation/kernel/shared/shots'
import { withAvoided, withSettings } from '@picreation/kernel/shared/shotWords'
import type { StoryShot } from '@picreation/kernel/shared/story'
import { useEffect, useMemo, useState } from 'react'
import * as act from '../actions'
import { allSaved, send } from '../actions/commands'
import { newCast, newRecipe, newSettings, once, sameDraftRecipe } from '../actions/image'
import { api, randomId } from '../bridge'
import { busy, cardInputIssue, draftBlocker, stopOf, unsupported } from '../canvas/cardControls/run'
import { engineTime, type PicturePlan } from '../canvas/engineTime'
import {
  butWords,
  depthKey,
  fedBy,
  NO_STEPS,
  placesKey,
  pressCost,
  stepsCost,
  stepsCostKey,
  untilAnswered,
  useDeviceKey,
  wordsIn,
  type StepsEstimate,
} from '../canvas/hooks/useCheck'
import { offered, type SaidCost, type SaidCosts } from '../canvas/prices'
import type { Estimated } from '../canvas/RecipeBar'
import { cardsSaved } from '../film/project'
import { useEditSteps } from '../registry'
import { holds, lostJob, useStore, type Store } from '../store'
import { toast } from '../toast'

/** What keeps a shot's picture from being made, as its card's run button tells it. */
export type MakeStop = NonNullable<ReturnType<typeof stopOf>>

/** A shot awaiting its first picture, or the one a person can explicitly make another version of. */
export interface ShotMake {
  shot: string
  again?: true
  /** An older card has different inputs. Keep it, but never let shot.edit reuse its lines. */
  separate?: true
  /** Another version of the very same fixed-seed picture needs fresh noise, not another copy. */
  vary?: true
  /** The quantity priced and requested, including only the remainder of an interrupted run. */
  count: number
  /** The card that is to show it, made already; none until its picture is asked for. */
  card?: string
  recipe: Recipe
  /** `recipe` as it runs, with all the words that go out. */
  runs: Recipe
  plan(): PicturePlan
  /** Its platform has the job of its last run already, which is waited for at no further cost. */
  ordered?: true
  stop: MakeStop | null
  /** Null until it is known, and while something keeps the picture from being made. */
  cost: (Estimated & { said: SaidCost }) | null
}

/** What `State.starting` calls the making of a picture for `shot`. */
export const makingOf = (shot: string): string => `shot:${shot}`

/** What a new card of `shot` starts with on this page. */
const shotStart = (store: Store, doc: ProjectDocument, episode: Episode, shot: string): Recipe =>
  pickedRecipe(doc, episode, shot, { usual: newRecipe(store), picks: store.state.boardPicks, offering: store.state.backend })

/** Once a card exists its notice and the board's are two ways to ask for the same translation. */
export const shotTarget = ({ shot, card }: ShotMake): string => (card === undefined ? makingOf(shot) : cardPrompt(card))

function shotWords(doc: ProjectDocument, shot: string, start: Recipe) {
  const settings = newSettings(doc, { shotId: shot }, start)
  return {
    prompt: withSettings(shotPrompt(doc, shot, start.output) ?? '', settings),
    negative: withAvoided(start.negative, settings),
  }
}

/** Only the shots the person asked for, not other shots that happen to have the same words. */
export function translatedShots(store: Store, episode: string, makes: readonly ShotMake[], words: EnglishWords[]): void {
  const { doc, shotEnglish } = store.state
  const board = readFilm(doc.nodes).film.episodes.find((one) => one.id === episode)
  if (!board) return
  const shots = new Map(board.story.shots.map((shot) => [shot.id, shot]))
  const kept = { ...shotEnglish }
  const cards = makes.flatMap(({ shot, card, runs }) => {
    const target = shots.get(shot)
    if (!target || drawingCard(doc, target) !== card) return []
    if (card !== undefined) return [{ id: card, runs }]
    const now = shotStart(store, doc, board, shot)
    const source = { ...now, ...shotWords(doc, shot, now) }
    const key = makingOf(shot)
    const current = withEnglish(source, source, kept[key] ?? [])
    const next = translated(store, now, current, runs, words)
    if (next.english) kept[key] = next.english
    return []
  })
  if (cards.length < makes.length) store.set({ shotEnglish: kept })
  keepEnglish(store, cards, words)
}

const pickOf = ({ model, tier }: Recipe, size?: BoardPick['size']): BoardPick => ({ model, tier, ...(size && { size }) })

/**
 * Has the shots of `episode` made with `patch` over what `shot` is made with now, or with `alone` that shot only, the
 * others then keeping what they are made with.
 */
export function pickFor(store: Store, doc: ProjectDocument, episode: Episode, shot: string, patch: Partial<Recipe>, alone: boolean): void {
  const { boardPicks } = store.state
  const { all, shots = {} } = boardPicks[episode.id] ?? {}
  const now = shotStart(store, doc, episode, shot)
  const had = (alone ? shots[shot] : undefined) ?? all
  const model = patch.model ?? now.model
  // Another model makes other sizes, so the shape starts from the film's again.
  const picked = patch.width && patch.height ? { width: patch.width, height: patch.height } : had?.size
  const size = model === now.model ? picked : undefined
  const next = pickOf({ ...now, model, tier: patch.tier ?? now.tier }, size)
  // A model picker returns the whole fitted recipe, not a choice of its seed.
  const seed = patch.model === undefined && patch.seed !== undefined ? patch.seed : had?.seed
  if (alone && seed !== undefined) next.seed = seed
  const others = Object.fromEntries(Object.entries(shots).filter(([id]) => id !== shot))
  const kept = all ?? pickOf(now)
  store.set({
    boardPicks: {
      ...boardPicks,
      [episode.id]: alone ? { all: kept, shots: { ...others, [shot]: next } } : { all: next, shots: others },
    },
  })
}

/** Has shot `shot` made like the others of `episode` again. */
export function pickAsOthers(store: Store, episode: Episode, shot: string): void {
  const { boardPicks } = store.state
  const kept = boardPicks[episode.id]
  if (!kept) return
  const { [shot]: _, ...shots } = kept.shots
  store.set({ boardPicks: { ...boardPicks, [episode.id]: { ...kept, shots } } })
}

/** The pictures a new card of `shot` is made from besides those of its settings. */
const referencesOf = (shot: StoryShot) => [...new Set(shot.imageIds)]
const inputsOf = (shot: StoryShot) => referencesOf(shot).map((node) => ({ role: 'reference' as const, node }))

/** A shot's own seed never sets another shot's. Only the pinned portrait can give them a seed in common. */
function sharedSeed({ nodes }: ProjectDocument, model: string, setting: CastMember): number {
  const entity = readFilm(nodes).film.entities.find(({ id }) => id === setting.entityId)
  const revision = entity?.revisions.find(({ id }) => id === setting.revisionId)
  const source = revision?.references.find(({ kind }) => kind === 'image')
  const made = source?.nodeId ? readImage(nodes[source.nodeId])?.results.find(({ asset }) => asset === source.asset)?.made : undefined
  if (made?.recipe.model === model) {
    const used = made.seed ?? made.recipe.seed
    if (used !== null && used >= 0 && used < 2 ** 32) return used
  }
  let seed = 0
  for (const c of setting.entityId) seed = Math.imul(seed, 31) + c.charCodeAt(0)
  return seed >>> 0
}

/** An imported or otherwise selected version can stay on screen after a different card finished this exact request. */
function drawnBefore(doc: ProjectDocument, shot: StoryShot, runs: Recipe, cast: readonly CastMember[]): boolean {
  const cards = cardsOf(doc.nodes, shot.id)
  if (!cards.length) return false
  const assets = [...referencesOf(shot).map((id) => shownAsset(doc, id)), ...cast.flatMap(({ adds }) => adds)]
  return cards.some(({ p }) =>
    p.results.some(
      ({ made }) =>
        made &&
        (made.seed ?? made.recipe.seed) === runs.seed &&
        made.inputs.length === assets.length &&
        made.inputs.every(({ role, asset }, i) => role === 'reference' && asset === assets[i]) &&
        sameDraftRecipe({ ...made.recipe, seed: runs.seed, count: runs.count }, runs),
    ),
  )
}

/** What the model can use, the recipe kept on the card, and the words and seed of the actual request. */
export function startCast(store: Store, doc: ProjectDocument, episode: Episode, shot: StoryShot, card?: string) {
  const { backend, boardPicks, runs: running } = store.state
  const picture = card === undefined ? undefined : readImage(doc.nodes[card])
  const base = picture?.recipe ?? shotStart(store, doc, episode, shot.id)
  const known = backend.models.some(({ id }) => id === base.model)
  const accepts = takes(backend, base)
  const spec = known && base.output === 'image' ? modelInputs(backend, base.model, base.output) : undefined
  const slot = spec && inputSlot(backend, base.model, spec, 'reference')
  const of = { shotId: shot.id }
  const inputs = inputsOf(shot)
  const cast =
    card !== undefined && picture?.recipe
      ? castOf(doc, card, base, backend)
      : newCast(
          { doc, backend },
          of,
          inputs.map(({ role, node }) => ({ role, from: node })),
          base,
        )
  const sockets = [
    ...(card === undefined ? inputs.map(({ role }) => role) : connectedSockets(doc, card)),
    ...cast.flatMap(({ adds }) => adds.map(() => 'reference' as const)),
  ]
  const baseOnly = !slot && sockets.includes('init') && spec?.images.some((i) => i.role === 'init')
  const noRefs = !!spec && !slot && !baseOnly
  let source: { asset: string | null; label: string } | undefined
  if (slot?.role === 'init' || baseOnly) {
    const asset =
      card !== undefined
        ? currentInputs(doc, card).find(({ role }) => role === 'init' || (!baseOnly && role === 'reference'))?.asset
        : inputs[0] && shownAsset(doc, inputs[0].node)
    const names = cast.filter(({ sent }) => sent.length).map(({ name }) => name)
    const from = names.length ? `${names.join('、')}的设定图` : '手选图片'
    source = { asset: asset ?? null, label: asset ? `${from}将作为原图上传` : '此模型只接收手选原图' }
  }
  let recipe = base
  let shared: string | undefined
  let vary = false
  if (known && base.output === 'image' && accepts.seed) {
    if (card === undefined) {
      const picked = boardPicks[episode.id]?.shots[shot.id]
      const fixed = picked?.model === base.model ? picked.seed : undefined
      if (fixed !== undefined) recipe = { ...base, seed: fixed }
      else if (base.seed === null && accepts.prompt) {
        // Cast order is by kind; choose the same lead even if two shots bound their characters in opposite orders.
        let lead: CastMember | undefined
        for (const member of cast) {
          if ((!noRefs && !member.lacks) || (member.kind !== 'character' && member.kind !== 'style')) continue
          if (!lead || (member.kind === lead.kind && member.entityId < lead.entityId)) lead = member
        }
        if (lead) {
          shared = lead.name
          recipe = { ...base, seed: sharedSeed(doc, base.model, lead) }
        }
      }
    } else if (
      base.seed !== null &&
      picture?.results[picture.current]?.made &&
      leftOf(running.get(card), base.count) === base.count &&
      !lostJob(store.state, card) &&
      remakesSame(doc, card)
    ) {
      vary = true
      recipe = { ...base, seed: null }
    }
  }
  // The kernel checks a new recipe as supplied. Keep the card's own prompt empty so it still follows later edits.
  const settings = card === undefined ? newSettings(doc, of, recipe) : []
  let runs =
    card !== undefined
      ? runRecipe(doc, card, recipe)
      : {
          ...recipe,
          prompt: recipe.prompt.trim() ? withSettings(recipe.prompt, settings) : (shotPrompt(doc, shot.id, recipe.output, settings) ?? ''),
          negative: withAvoided(recipe.negative, settings),
        }
  if (card === undefined && recipe.seed !== null && accepts.seed && drawnBefore(doc, shot, runs, cast)) {
    vary = true
    shared = undefined
    recipe = { ...recipe, seed: null }
    runs = { ...runs, seed: null }
  }
  const conflict =
    known && inputs.length
      ? modelBlocker(
          backend,
          recipe.model,
          inputs.map(({ role }) => role),
        )
      : null
  return {
    recipe,
    runs,
    cast,
    sockets,
    known,
    noRefs,
    source,
    accepts,
    shared,
    vary,
    conflict,
    own: !!picture?.cast,
    excluded: picture?.castOut,
  }
}

/** Why no new card of `shot` can be made with `plan`; null when one can. */
function newStop(store: Store, doc: ProjectDocument, shot: StoryShot, plan: ReturnType<typeof startCast>): MakeStop | null {
  const { recipe, sockets, runs } = plan
  const { backend, envs } = store.state
  const blocked = draftBlocker(backend, recipe, envs) ?? unsupported(backend, recipe)
  if (blocked) return blocked
  const shown = shot.imageIds.map((node) => ({ node, asset: shownAsset(doc, node) }))
  if (typeof sendable(doc, shown) === 'string') return { input: '参考图已失效，请重新选择' }
  const input = cardInputIssue(backend, recipe, sockets)
  if (input) return { input }
  return runs.prompt.trim() ? null : 'prompt'
}

interface Answer {
  one: JobCheck
  steps: StepsEstimate
}

/** A check to ask for: `key` is what its answer goes by but the words, which count where it is refused. */
interface Ask {
  key: string
  words: string
  ask(): Promise<Answer>
}

/** A shot that lacks a picture, before its check is in. */
interface Making extends Omit<ShotMake, 'shot' | 'cost'> {
  shot: StoryShot
  ask: Ask
}

/**
 * What each of `asks` was answered, by its place. Those asked alike are asked once, so a storyboard of shots made alike
 * costs one check, and a change of one shot asks for that one alone.
 */
function useChecks(asks: readonly (Ask | undefined)[]): (Answer | undefined)[] {
  const [answers, setAnswers] = useState<ReadonlyMap<string, Answer>>(new Map())
  const answered = ({ key, words }: Ask) => answers.get(key) ?? answers.get(key + words)
  const open = new Map(asks.flatMap((ask) => (ask && !answered(ask) ? [[ask.key, ask] as const] : [])))
  const wanted = JSON.stringify([...open.values()].map(({ key, words }) => [key, words]))
  useEffect(() => {
    const list = [...open.values()]
    if (!list.length) return
    return untilAnswered(
      () => list.map(({ ask }) => ask()),
      (told) =>
        setAnswers((known) => {
          const next = new Map(known)
          for (const [i, answer] of told.entries()) {
            const { key, words } = list[i]!
            if (answer.status === 'fulfilled') next.set(answer.value.one.ok ? key : key + words, answer.value)
          }
          return next
        }),
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `wanted` holds what is asked
  }, [wanted])
  return asks.map((ask) => ask && answered(ask))
}

/** Canvas cards read their lines, not the shot's current references. Never rewrite the lines of another version. */
export function drawingCard(doc: ProjectDocument, shot: StoryShot): string | undefined {
  const cards = cardsOf(doc.nodes, shot.id)
  if (!cards.length) return
  const shown = shotShows(doc, shot.id)
  const current = shown ? cards.find(({ id }) => id === shown.card)! : cards[0]!
  if (!shown && current.p.recipe?.output === 'video') return current.id
  const wanted = referencesOf(shot)
  const matches = ({ id, p }: (typeof cards)[number]) => {
    if (p.recipe?.output !== 'image') return false
    let index = 0
    for (const { edge, role } of inputEdges(doc, id)) {
      if (role === 'reference' && edge.from.node !== wanted[index++]) return false
    }
    return index === wanted.length
  }
  if (matches(current)) return current.id
  // A failed or interrupted attempt is still the one to continue if the inputs have not changed.
  return cards.findLast((card) => !card.source && matches(card))?.id
}

/** The wall asks only for missing pictures. A single shot also offers another version, at its own checked price. */
export function useShotMakes(store: Store, doc: ProjectDocument, episode: Episode, single?: string): ShotMake[] {
  const backend = useStore(store, (s) => s.backend)
  const models = useStore(store, (s) => s.models)
  const plugins = useStore(store, (s) => s.plugins)
  const envs = useStore(store, (s) => s.envs)
  const settings = useStore(store, (s) => s.settings)
  const picks = useStore(store, (s) => s.boardPicks)
  const english = useStore(store, (s) => s.shotEnglish)
  const requests = useStore(store, (s) => s.openRequests)
  const device = useDeviceKey(store)
  const kinds = useEditSteps(store)
  const shots = useMemo(
    () => (single === undefined ? episode.story.shots : episode.story.shots.filter(({ id }) => id === single)),
    [episode, single],
  )
  const cards = useMemo(() => shots.map((shot) => drawingCard(doc, shot)), [shots, doc])
  const ran = useStore(store, (s) =>
    JSON.stringify(
      cards.map(
        (id) =>
          id && [busy(s.runs.get(id)), offered(s.runs.get(id)), leftOf(s.runs.get(id), readImage(s.doc.nodes[id])?.recipe?.count ?? 1)],
      ),
    ),
  )
  const made = useMemo(
    () => {
      const states = JSON.parse(ran) as ([boolean, string, number] | null)[]
      return shots.flatMap((shot, i): Making[] => {
        const card = cards[i]
        const [isBusy, stopped, left] = states[i] ?? [false, '', 0]
        if (isBusy || (single === undefined && shotShows(doc, shot.id))) return []
        const drawing = startCast(store, doc, episode, shot, card)
        const { recipe, runs, cast, sockets, vary } = drawing
        const plan = () => ({ recipe: runs, sockets })
        if (card === undefined) {
          const of = { shotId: shot.id }
          const says = shotWords(doc, shot.id, start)
          const kept = english[makingOf(shot.id)]
          const recipe = kept && readsNoChinese(backend.models.find((m) => m.id === start.model)) ? withEnglish(start, says, kept) : start
          const inputs = inputsOf(shot)
          const ask: Ask = {
            key: JSON.stringify([
              cast.length ? runs : butWords(runs),
              inputs.map(({ node }) => shownAsset(doc, node)),
              cast.map(({ entityId, sent }) => [entityId, sent]),
              placesKey(backend, [recipe.model]),
              device,
            ]),
            words: wordsIn(runs),
            ask: () =>
              cardsSaved(store, [], true)
                .then(() => api.checkNew(runs, inputs, of))
                .then((one) => ({ one, steps: NO_STEPS })),
          }
          return [
            {
              shot,
              recipe,
              runs: { ...recipe, ...says },
              count: recipe.count,
              ...(vary && { vary: true as const }),
              stop: newStop(store, doc, shot, drawing),
              ask,
              plan,
            },
          ]
        }
        const ask: Ask = {
          key: JSON.stringify([
            card,
            cast.length ? runs : butWords(runs),
            vary,
            sockets,
            left,
            fedBy(doc, card, recipe),
            placesKey(backend, [recipe.model]),
            device,
            depthKey(doc, backend, card, recipe),
            stepsCostKey(store.state, card),
            stopped,
          ]),
          words: wordsIn(runs),
          ask: async () => {
            // As in the kernel's own estimate, a step that cannot be asked adds nothing: the run says what is wrong there.
            const steps = stepsCostKey(store.state, card) === null ? NO_STEPS : stepsCost(store, card, kinds, vary).catch(() => NO_STEPS)
            await cardsSaved(store, [card], true)
            return { one: await api.check(card, vary ? runs : undefined), steps: await steps }
          },
        }
        return [{ shot, card, recipe, ...(vary && { vary: true as const }), count: left, stop: stopOf(store, card), ask, plan }]
      })
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the rest is read of the store: what it tells is of these
    [store, doc, episode, shots, cards, single, backend, models, plugins, envs, settings, picks, english, requests, device, kinds, ran],
  )
  const waits = ({ card }: { card?: string }) => card !== undefined && !!lostJob({ openRequests: requests }, card)
  const answers = useChecks(made.map((make) => (make.stop || waits(make) ? undefined : make.ask)))
  return made.map(({ shot, card, recipe, count, stop, plan, vary }, i) => {
    const answer = answers[i]
    const about = {
      shot: shot.id,
      count,
      ...(single !== undefined && shotShows(doc, shot.id) && { again: true as const }),
      ...(vary && { vary }),
      ...(card === undefined && cardsOf(doc.nodes, shot.id).length > 0 && { separate: true as const }),
      ...(card !== undefined && { card, ...(waits({ card }) && { ordered: true as const }) }),
      recipe,
      runs,
      plan,
    }
    if (!answer) return { ...about, stop, cost: null }
    if (!answer.one.ok) {
      const reason = `无法生成：${answer.one.reason || '引擎不支持当前参数，请检查模型设置。'}`
      return { ...about, stop: { reason, label: '无法生成', fix: 'model' }, cost: null }
    }
    const result = { ...answer.one, ...engineTime(store.state, recipe.model, plan, answer.one.seconds) }
    const cost = pressCost(recipe, count, [], [{ result }], answer.steps, backend)
    const seconds = cost?.seconds === undefined ? undefined : cost.seconds + (answer.steps.seconds ?? 0)
    return { ...about, stop, cost: cost && { ...cost, ...(seconds !== undefined && { seconds }) } }
  })
}

/** What making all of `makes` takes and costs, those something keeps back left out. */
export function sumMakes(makes: readonly ShotMake[]) {
  const ready = makes.filter(({ stop }) => !stop)
  const paid = ready.filter(({ ordered }) => !ordered)
  const costs = ready.flatMap(({ cost }) => cost ?? [])
  const timed = costs.flatMap(({ seconds }) => seconds ?? [])
  return {
    ready,
    /** Those of them that are to be paid for: the rest were ordered before. */
    paid,
    /** The price and the time of every one of those are in. */
    known: paid.length > 0 && costs.length === paid.length,
    ...(timed.length && { seconds: timed.reduce((a, b) => a + b, 0) }),
    /** The time of one of them is not known, so they take longer than `seconds`. */
    longer: timed.length < costs.length,
    costs: sumCosts(costs.flatMap((cost) => cost.costs)),
    unpriced: costs.some(({ unpriced }) => unpriced),
  }
}

/**
 * Makes the pictures of `makes`, at what the button pressed said of each: cards for the shots that have none, in the
 * storyboard's frame as one step to undo, then all of them started together, which asks once about what they cost. A
 * shot whose making is still on its way is left out; one that somebody else gave a card meanwhile gets no second, and one
 * that has a picture by its turn is not paid for again unless the person explicitly asked for another version.
 */
export async function makeShots(store: Store, episode: string, makes: readonly ShotMake[]): Promise<void> {
  const goes = makes.filter(({ shot, stop }) => !stop && !store.state.starting.has(makingOf(shot)))
  const targets = goes.map(shotTarget)
  if (!goes.length || translating(store, targets)) return
  const { current, documentId } = store.operation()
  const keys = new Set(goes.map(({ shot }) => makingOf(shot)))
  const { documentId } = store.state
  store.set({ starting: new Map([...store.state.starting, ...[...keys].map((key) => [key, '生成中'] as const)]) })
  try {
    if (!(await allSaved('生成', [])) || documentId !== store.state.documentId) return
    const how = makes.length === 1 && makes[0]?.again ? {} : { missing: true as const }
    const [one] = goes
    if (one?.vary && one.card !== undefined) {
      // Do not replace a seed the person just edited, or change a job already submitted to a platform.
      const { doc } = store.state
      const waiting = lostJob(store.state, one.card) || busy(store.state.runs.get(one.card))
      if (!holds(store.state, 'edit') || waiting || !remakesSame(doc, one.card)) {
        toast('参数已更改，请重新确认')
        return
      }
      act.pictureEdit(store, one.card).set({ seed: one.recipe.seed })
    }
    const added = goes.filter(({ card }) => card === undefined)
    const cards = new Map(goes.flatMap(({ shot, card }) => (card === undefined ? [] : [[shot, card] as const])))
    if (added.length) {
      const args = {
        episode,
        steps: [],
        removing: [],
        cards: added.map(({ shot, recipe, separate }) => ({ shot, recipe, ...(!separate && how) })),
      }
      const outcome = await send('shot.edit', args, { store, documentId, id: randomId() })
      if (!outcome.ok || !(await store.received(documentId, outcome.rev)) || !current()) return
      const { ids } = outcome.result as { ids: string[] }
      for (const [i, { shot }] of added.entries()) cards.set(shot, ids[i]!)
      // The last choice goes for the rest of the storyboard, also once one of these cards is set to something else.
      const { boardPicks } = store.state
      const kept = boardPicks[episode]
      const usual = added.find(({ shot }) => !kept?.shots[shot])
      if (usual && !kept?.all) store.set({ boardPicks: { ...boardPicks, [episode]: { shots: {}, ...kept, all: pickOf(usual.recipe) } } })
    }
    const lost = [...cards.values()].flatMap((card) => lostJob(store.state, card) ?? [])
    // A job its platform still has is waited for, as its card's own button does: another would be paid for twice.
    for (const { id } of lost) void api.reconnect(id).catch(act.failed)
    const said: SaidCosts = Object.fromEntries(goes.flatMap(({ shot, cost }) => (cost ? [[cards.get(shot)!, cost.said]] : [])))
    const starts = [...cards.values()].filter((card) => !lost.some(({ node }) => node === card) && !busy(store.state.runs.get(card)))
    if (starts.length) await act.run(store, starts, said, how)
  } finally {
    if (current()) store.set({ starting: new Map([...store.state.starting].filter(([key]) => !keys.has(key))) })
  }
}

/** Has shot `shot` shown by what card `picture` shows, on a new card of its own: the picture may stand for something else as well. */
export async function takePicture(store: Store, episode: string, shot: string, picture: string): Promise<void> {
  await once(store, makingOf(shot), undefined, async () => {
    if (!(await allSaved('生成', []))) return
    await send(
      'shot.edit',
      { episode, steps: [], removing: [], cards: [{ shot, picture }] },
      { store, documentId: store.state.documentId, id: randomId() },
    )
  })
}
