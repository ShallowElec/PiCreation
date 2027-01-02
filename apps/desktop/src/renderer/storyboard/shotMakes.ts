/** Which shots of a storyboard lack a picture, what making each takes and costs, and making them where they stand. */
import type { ProjectDocument } from '@picreation/core'
import { leftOf } from '@picreation/kernel/shared/api'
import { readFilm, type Episode } from '@picreation/kernel/shared/film'
import {
  inputEdges,
  readImage,
  runRecipe,
  runSockets,
  shotPrompt,
  shownAsset,
  sumCosts,
  type CastMember,
  type Recipe,
} from '@picreation/kernel/shared/image'
import { readsNoChinese, withEnglish, type EnglishWords } from '@picreation/kernel/shared/promptLanguage'
import { withAvoided, withSettings } from '@picreation/kernel/shared/shotWords'
import type { JobCheck } from '@picreation/kernel/shared/places'
import { cardSettings } from '@picreation/kernel/shared/shotPlaces'
import { pickedRecipe, type BoardPick } from '@picreation/kernel/shared/shotRecipe'
import { cardsOf, shotShows } from '@picreation/kernel/shared/shots'
import type { StoryShot } from '@picreation/kernel/shared/story'
import { useEffect, useMemo, useState } from 'react'
import * as act from '../actions'
import { allSaved, send } from '../actions/commands'
import { newCast, newRecipe, newSettings, once } from '../actions/image'
import { cardPrompt, keepEnglish, translated, translating } from '../actions/translation'
import { api, randomId } from '../bridge'
import { busy, cardInputIssue, draftBlocker, stopOf, unsupported } from '../canvas/cardControls/run'
import { engineTime, type PicturePlan } from '../canvas/engineTime'
import {
  butWords,
  depthKey,
  fedBy,
  NO_STEPS,
  picturesOf,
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
import { lostJob, useStore, type State, type Store } from '../store'

/** What keeps a shot's picture from being made, as its card's run button tells it. */
export type MakeStop = NonNullable<ReturnType<typeof stopOf>>

/** A shot awaiting its first picture, or the one a person can explicitly make another version of. */
export interface ShotMake {
  shot: string
  again?: true
  /** An older card has different inputs. Keep it, but never let shot.edit reuse its lines. */
  separate?: true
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
export const shotStart = (store: Store, doc: ProjectDocument, episode: Episode, shot: string): Recipe =>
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

/** The settings a new card of `shot` is made with, and which of their pictures go along. */
const castOfNew = ({ backend }: State, doc: ProjectDocument, shot: StoryShot, recipe: Recipe): CastMember[] =>
  newCast(
    { doc, backend },
    { shotId: shot.id },
    inputsOf(shot).map(({ role, node }) => ({ role, from: node })),
    recipe,
  )

/**
 * `castOfNew` with the model the card starts with on this page, so what it does not take is told before anything is made.
 * Undefined for a shot without settings, and while no model is there to tell by.
 */
export function startCast(store: Store, doc: ProjectDocument, episode: Episode, shot: StoryShot): CastMember[] | undefined {
  if (!cardSettings(doc.nodes, { shotId: shot.id }).length) return undefined
  const recipe = shotStart(store, doc, episode, shot.id)
  return store.state.backend.models.some(({ id }) => id === recipe.model) ? castOfNew(store.state, doc, shot, recipe) : undefined
}

/** What a new card of `shot`, not made yet, is fed by, as its check and its engine read it. */
export function plannedOf(store: Store, doc: ProjectDocument, shot: StoryShot, recipe: Recipe): PicturePlan {
  const cast = castOfNew(store.state, doc, shot, recipe)
  return {
    recipe,
    sockets: [...inputsOf(shot).map(({ role }) => role), ...cast.flatMap(({ adds }) => adds.map(() => 'reference' as const))],
  }
}

/** Why no new card of `shot` can be made with `recipe`; null when one can. */
function newStop(store: Store, doc: ProjectDocument, shot: StoryShot, recipe: Recipe): MakeStop | null {
  const { backend, envs } = store.state
  const blocked = draftBlocker(backend, recipe, envs) ?? unsupported(backend, recipe)
  if (blocked) return blocked
  if (inputsOf(shot).some(({ node }) => !shownAsset(doc, node))) return { input: '参考图已失效，请重新选择' }
  const input = cardInputIssue(backend, recipe, plannedOf(store, doc, shot, recipe).sockets)
  if (input) return { input }
  return shotPrompt(doc, shot.id, recipe.output)?.trim() ? null : 'prompt'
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
        if (card === undefined) {
          const start = shotStart(store, doc, episode, shot.id)
          const of = { shotId: shot.id }
          const says = shotWords(doc, shot.id, start)
          const kept = english[makingOf(shot.id)]
          const recipe = kept && readsNoChinese(backend.models.find((m) => m.id === start.model)) ? withEnglish(start, says, kept) : start
          const inputs = inputsOf(shot)
          const ask: Ask = {
            key: JSON.stringify([
              butWords(recipe),
              inputs.map(({ node }) => shownAsset(doc, node)),
              picturesOf(newSettings(doc, of, recipe)),
              placesKey(backend, [recipe.model]),
              device,
            ]),
            words: shotPrompt(doc, shot.id, recipe.output) ?? '',
            ask: () =>
              cardsSaved(store, [], true)
                .then(() => api.checkNew(recipe, inputs, of))
                .then((one) => ({ one, steps: NO_STEPS })),
          }
          return [
            {
              shot,
              recipe,
              runs: { ...recipe, ...says },
              count: recipe.count,
              stop: newStop(store, doc, shot, recipe),
              ask,
              plan: () => plannedOf(store, doc, shot, recipe),
            },
          ]
        }
        const recipe = readImage(doc.nodes[card])?.recipe
        if (!recipe) return []
        const runs = runRecipe(doc, card, recipe)
        const ask: Ask = {
          key: JSON.stringify([
            card,
            butWords(runs),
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
            const steps = stepsCostKey(store.state, card) === null ? NO_STEPS : stepsCost(store, card, kinds).catch(() => NO_STEPS)
            await cardsSaved(store, [card], true)
            return { one: await api.check(card), steps: await steps }
          },
        }
        const plan = () => ({ recipe: runs, sockets: runSockets(doc, card, runs, backend) })
        return [{ shot, card, recipe, runs, count: left, stop: stopOf(store, card), ask, plan }]
      })
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the rest is read of the store: what it tells is of these
    [store, doc, episode, shots, cards, single, backend, models, plugins, envs, settings, picks, english, requests, device, kinds, ran],
  )
  const waits = ({ card }: { card?: string }) => card !== undefined && !!lostJob({ openRequests: requests }, card)
  const answers = useChecks(made.map((make) => (make.stop || waits(make) ? undefined : make.ask)))
  return made.map(({ shot, card, recipe, runs, count, stop, plan }, i) => {
    const answer = answers[i]
    const about = {
      shot: shot.id,
      count,
      ...(single !== undefined && shotShows(doc, shot.id) && { again: true as const }),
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
  store.set({ starting: new Map([...store.state.starting, ...[...keys].map((key) => [key, '生成中'] as const)]) })
  try {
    if (!(await allSaved('生成', [])) || !current() || translating(store, targets)) return
    const how = makes.length === 1 && makes[0]?.again ? {} : { missing: true as const }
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
