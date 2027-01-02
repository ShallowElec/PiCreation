import { equal, type ProjectDocument } from '@picreation/core'
import {
  connectBlocker,
  fitChange,
  IMAGE,
  inputEdges,
  inputIssue,
  OUT,
  PROMPT,
  promptSource,
  readImage,
  runRecipe,
  takes,
  titleAt,
  withLayout,
  type Recipe,
  type Socket,
} from '@picreation/kernel/shared/image'
import type { EnglishWords } from '@picreation/kernel/shared/promptLanguage'
import type { Worded } from '@picreation/kernel/shared/reason'
import { composePrompt, readText, replacesOwn, TEXT_OUT } from '@picreation/kernel/shared/text'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react'
import { flushSync } from 'react-dom'
import * as act from '../../actions'
import { pictureInputIssue } from '../../actions/image'
import {
  cardPrompt,
  draftKey,
  keepEnglish,
  reviewStart,
  stopTranslation,
  translated,
  translating,
  type Translation,
} from '../../actions/translation'
import { isPaused } from '../../chrome/queue'
import { modelName } from '../../labels'
import { covered } from '../../modal'
import { savedDoc } from '../../film/project'
import { handOverStart } from '../../state/persistence'
import { holds, personOf, startWritten, useStore, type Store } from '../../store'
import { toast } from '../../toast'
import { register } from '../../unsaved'
import { settle, type Awaiting } from '../awaiting'
import type { Point, Rect } from '../camera'
import { clearSpot, draftRect, draftSize } from '../geometry'
import type { Picture } from '../layers/NodesLayer'
import { askNeeds, choosePlace, runOrFix } from '../CardControls'
import type { SaidCost, SaidCosts } from '../prices'
import { NEEDS_WORDS, othersOf } from '../RecipeBar'
import { useAwaitedStart } from './useAwaitedStart'
import { NOTHING } from './useScene'

/** The node the new picture's card stands for on the canvas, as its `data-node`, so its ports respond as a card's do. */
export const DRAFT = 'draft'

/** A start may fill in a default model, but not replace a choice made before the draft opened. */
export const draftKeepsModel = (d: act.Draft): boolean => d.sameSeed !== undefined || d.boardChoice === true

/** The words of text `id`. */
const wordsOf = (store: Store, id: string): string => readText(store.state.doc.nodes[id])?.text ?? ''

/**
 * Whether draft `d` shows its own words: a text that feeds it on a line whose words take their place hides them, as on a
 * picture made the same as one under such a line (做同款), and they are written in that text instead. Hidden, they are
 * neither typed nor kept for the next draft, and their trigger words do not show.
 */
export function ownWordsShown(store: Store, d: act.Draft): boolean {
  const text = d.inputs.find((i) => i.role === PROMPT)?.from
  return text === undefined || !replacesOwn(wordsOf(store, text), act.draftTextMode(d))
}

/**
 * `doc` with the new picture being written in it as node `DRAFT`, fed by its inputs and feeding the picture it will
 * feed: what may connect to it is then told as for any picture (`connectBlocker`), loops through that picture included.
 * A text's words join its own prompt as on the picture it becomes (`draftTextMode`).
 */
export function withDraft(doc: ProjectDocument, d: act.Draft): ProjectDocument {
  const params = {
    name: '',
    recipe: d.recipe,
    results: [],
    current: 0,
    size: act.NODE_SIZE,
    steps: [],
    outputs: {},
    ...act.draftOf(doc, d),
  }
  const mode = act.draftTextMode(d)
  const node = { id: DRAFT, type: IMAGE, position: d.at, params: { ...params, ...(mode && { textMode: mode }) } }
  const edges = d.inputs.map(({ from, role }) => ({
    id: `draft-${from}`,
    from: { node: from, port: readText(doc.nodes[from]) ? TEXT_OUT : OUT },
    to: { node: DRAFT, port: role },
  }))
  if (d.feeds) edges.push({ id: 'draft-feeds', from: { node: DRAFT, port: OUT }, to: { node: d.feeds.node, port: d.feeds.role } })
  return { nodes: { ...doc.nodes, [DRAFT]: node }, edges: { ...doc.edges, ...Object.fromEntries(edges.map((e) => [e.id, e])) } }
}

/** A snippet or setting can change while the draft's own words stay the same. */
function translatedDraft(store: Store, draft: act.Draft, before: Recipe, words: EnglishWords[]): act.Draft {
  const runs = runRecipe(withDraft(store.state.doc, draft), DRAFT, draft.recipe)
  const recipe = translated(store, draft.recipe, runs, before, words)
  return recipe === draft.recipe ? draft : { ...draft, recipe }
}

/** A design can precede its words, even when the current model cannot use it. A wire alone still doesn't count. */
const drawn = ({ recipe, inputs }: act.Draft): boolean =>
  (!!recipe.creation && Object.keys(recipe.creation).length > 0) ||
  (!!recipe.control.adapter && !recipe.control.from && inputs.some((i) => i.role === 'control'))
const written = (d: act.Draft): boolean => !!d.recipe.prompt.trim() || d.inputs.length > 0 || d.feeds !== undefined || drawn(d)

/**
 * The new pictures the kernel is asked for (`State.drafts`), by its answer: the picture made, or null. One left while
 * others are asked for waits for the last of them, and is asked for after.
 */
const asking = new WeakMap<act.Draft, { made: Promise<string | null>; update?(next: act.Draft): void }>()

/** An earlier draft may fail before this one gets its turn. Keep its translation on the queue as soon as it arrives. */
export function keepDraftEnglish(store: Store, at: Point, before: Recipe, words: EnglishWords[], change: DraftState['changeDraft']): void {
  const { drafts, awaitingStart } = store.state
  const parked = drafts.find((d) => d.at === at)
  if (parked) {
    const next = translatedDraft(store, parked, before, words)
    if (next === parked) return
    const order = asking.get(parked)
    if (order) order.update?.(next)
    else store.set({ drafts: drafts.map((d) => (d === parked ? next : d)) })
    return
  }
  // A different canvas may have taken this draft out of the queue since the request was sent.
  const edit = writing.get(store)?.change ?? change
  const apply = () => edit((d) => (d.at === at ? translatedDraft(store, d, before, words) : d))
  // The store releases the automatic start synchronously. It must see the updated React draft.
  if (awaitingStart && awaitingStart.picture === undefined) flushSync(apply)
  else apply()
}

/**
 * A lost creation can surface at any time before translation finishes, also with the canvas closed. The card and the
 * draft are then the same target for both generation and cancellation. Keep its id even if the card moves afterwards.
 */
function followRecovery(store: Store, draft: act.Draft, pending: Translation): () => string | undefined {
  const key = draftKey(draft)
  let seen: ProjectDocument | undefined
  let recovered: string | undefined
  const stop = store.subscribe(() => {
    const { doc, translating } = store.state
    if (translating.get(key) !== pending) return stop()
    if (doc === seen) return
    seen = doc
    recovered = act.draftPicture({ doc }, draft)?.id
    if (recovered === undefined) return
    stop()
    store.set({ translating: new Map(translating).set(cardPrompt(recovered), pending) })
  })
  return () => recovered
}

/** A recovered creation request is immutable. Its card, not a second creation, must receive the translation before a run. */
async function translateRecovered(store: Store, id: string, draft: act.Draft): Promise<boolean> {
  const { current, doc } = store.operation()
  const words = draft.recipe.english
  if (!words?.length || !holds(store.state, 'edit') || act.draftPicture(store.state, draft)?.id !== id) return false
  const runs = runRecipe(withDraft(doc, draft), DRAFT, draft.recipe)
  keepEnglish(store, [{ id, runs }], words)
  const expected = act.runsWith(store.state.doc, id)
  if (!equal(expected.recipe?.english, words) || reviewStart(store, runs)) return false
  if (!(await act.written(store, [id], '生成')) || !current() || !holds(store.state, 'run')) return false
  return equal(act.runsWith(savedDoc(store), id), expected) && equal(act.runsWith(store.state.doc, id), expected)
}

/** Why the kernel did not make a new picture, on its card until it is written otherwise or asked for again. */
export interface NotMade extends Worded {
  /** Asks for it again as it was asked for: run, or left as a picture not run. */
  retry?(): void
  /** Takes the lines of the deleted cards off it, which it cannot be made with (`goneInputs`). */
  disconnect?(): void
}

/** The new pictures the kernel did not make, by why: which goes with what was asked, as a draft changed is another. */
const refusals = new WeakMap<
  act.Draft,
  Worded & { start: boolean; others: act.ModelPick[]; cost: SaidCost | undefined; isCut(): boolean }
>()

/** Has draft `d` be `next` wherever it is kept, once what the kernel is asked for it changes; the page may go before the answer. */
function keepAs(store: Store, d: act.Draft, next: act.Draft): act.Draft {
  const { drafts, making } = store.state
  const [answer, why] = [asking.get(d), refusals.get(d)]
  if (why) refusals.set(next, why)
  if (answer) {
    asking.set(next, answer)
    const kept = (list: readonly act.Draft[]) => list.map((other) => (other === d ? next : other))
    store.set({ drafts: kept(drafts), making: kept(making) })
  }
  return next
}

/** The new picture a canvas is to go on with: the one written last of those the kernel is not asked for. */
const unmade = ({ drafts }: Store['state']): act.Draft | null => drafts.findLast((d) => !asking.has(d)) ?? null

/** The current editor of each open project, for leaving the window and delivering work begun on an earlier page. */
const writing = new WeakMap<Store, { draft(): act.Draft | null; leave(): Promise<void>; change: DraftState['changeDraft'] }>()

/**
 * Has what only this window keeps (`keepStart`) kept in the project before the window goes for good: each new picture
 * that is none yet, and the words on the empty canvas, as a picture not run. Until the function this returns is called.
 */
export function keepDrafts(store: Store): () => void {
  /**
   * The next to make: the first that is none yet, else the words no picture was begun of. It is in the list with what is
   * asked for it, so that asked for again as the window closes, its answer lost, it makes no second picture.
   */
  const next = (): act.Draft | undefined => {
    const {
      drafts: [first],
      start,
    } = store.state
    if (first) return first
    if (!start.recipe?.prompt.trim()) return undefined
    const at = clearSpot({ x: 0, y: 0 }, draftSize(start.recipe), act.allRects(store))
    return { at, recipe: start.recipe, inputs: [], fromStart: true }
  }
  const left = () => {
    const draft = writing.get(store)?.draft()
    if (!(draft && written(draft)) && !startWritten(store.state)) return undefined
    return `新图片：${store.state.online ? '未保存' : '未连接'}`
  }
  return register({
    isOfWindow: true,
    beforeReload: () => {
      const active = writing.get(store)?.draft()
      return handOverStart(store, active && written(active) ? active : undefined)
    },
    left,
    words: () => {
      const { drafts, start } = store.state
      const prompts = [writing.get(store)?.draft(), ...drafts, start].flatMap((draft) => draft?.recipe?.prompt.trim() || [])
      return [...new Set(prompts)].map((prompt) => `新图片的提示词\n${prompt}`)
    },
    save: async () => {
      const editor = writing.get(store)
      if (editor?.draft()) await editor.leave()
      for (let d = next(); d && !writing.get(store)?.draft(); d = next()) {
        const pending = store.state.translating.get(draftKey(d))
        if (pending && !asking.has(d)) {
          const { current } = store.operation()
          await pending.answer
          if (!current()) return false
          continue
        }
        let named = d
        // The canvas goes on with none that is being made.
        const order = asking.get(d) ?? {
          made: act.createPicture(store, d, { asks: (ask) => (named = keepAs(store, named, { ...named, ask })) }),
        }
        asking.set(named, order)
        if (named !== d) store.set({ drafts: [named, ...store.state.drafts.filter((other) => other !== d)] })
        const id = await order.made
        asking.delete(named)
        if (!id) {
          // The canvas goes on with it.
          store.set({ drafts: [...store.state.drafts] })
          break
        }
        const { drafts, awaitingStart } = store.state
        store.set({
          drafts: drafts.filter((other) => other !== named),
          ...(named.fromStart && { start: {} }),
          ...(awaitingStart?.picture === '' && { awaitingStart: { ...awaitingStart, picture: id } }),
        })
      }
      return left() === undefined
    },
  })
}

/** What the draft's field says, which the draft itself has only once the field is left; undefined without one. */
const typed = () => document.querySelector<HTMLTextAreaElement>('.draft-card .card2d-field')?.value

/** Has the field one types in send what was typed, as leaving it does. */
const leaveField = () => {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
}

/**
 * Says which of `others`, picked in 对比 to make picture `id`'s `recipe` with too, takes words while the copy it would
 * get has none, `copied` being the words it would get, and is true then: the kernel would refuse to run that copy
 * (`runBlocker`), so nothing is made. The picture's 对比 control then flashes and its menu marks that model
 * (`refusedPick`), which a run that goes clears.
 */
function wantsWords(store: Store, id: string, recipe: Recipe, others: readonly act.ModelPick[], copied: string): boolean {
  const { backend, models, refusedPick } = store.state
  const wanting = copied.trim() ? undefined : others.find((o) => takes(backend, fitChange(recipe, o, backend)).prompt)
  if (wanting) {
    toast(`「${modelName(backend, models.models, { ...wanting, refs: [] })}」${NEEDS_WORDS}`)
    store.set({ refusedPick: { id, model: wanting.model, tier: wanting.tier, n: (refusedPick?.n ?? 0) + 1 } })
  } else if (refusedPick?.id === id) store.set({ refusedPick: null })
  return wanting !== undefined
}

interface Drafting {
  store: Store
  byId: ReadonlyMap<string, Picture>
  selection: ReadonlySet<string>
  setSelection(ids: ReadonlySet<string>): void
  /**
   * A picture is open or edited, or pictures are compared: pictures made with several models stop waiting, and a draft
   * waits.
   */
  elsewhere: boolean
  /** Compares pictures side by side. */
  compare(ids: string[]): void
  /** Flashes node `id` to say "here", as a text the draft waits on for words. */
  pulse(id: string): void
}

export interface DraftState {
  /** The new picture being written, before it is made. */
  draft: act.Draft | null
  /** The same, for handlers that run right after a field's blur has changed it, before React renders again. */
  draftRef: RefObject<act.Draft | null>
  /** What its 生成 button does, which Ctrl+Enter does too; its card sets it while it shows, as only the card knows. */
  draftRun: RefObject<(() => void) | null>
  /**
   * Selects `ids`. Everything on the canvas selects through this, so that a picture made a moment later does not take
   * the selection back from what was selected meanwhile.
   */
  setSelection(ids: ReadonlySet<string>): void
  /**
   * For what comes later than it is asked for, as files brought in: what selects it then, unless by then a draft has
   * started, or something else was selected or asked for.
   */
  selectLater(): (ids: string[]) => void
  /** Where the draft is drawn in the world; null without one. */
  ghost: Rect | null
  /**
   * Why the kernel did not make the draft when it was asked last, as long as it is the same, or which cards that feed it
   * are deleted: it does not run then, as it would without them.
   */
  notMade: NotMade | undefined
  /**
   * The drafts being made into pictures, which the page's copy of the project does not have yet, for their cards to stay
   * until it does; none while something else shows over the canvas, as a draft waits there too.
   */
  making: readonly act.Draft[]
  changeDraft(update: (d: act.Draft) => act.Draft): void
  /**
   * Feeds the draft from picture or text `from` in `role`, as a line into a picture's port does, or says why it cannot.
   * A text's words go after its own, as a line drawn now joins.
   */
  feedDraft(from: string, role: Socket): void
  /**
   * Closes the draft, and with it the start it waits on (`awaitingStart`). What was typed into it, the draft's own words
   * and not a text's, comes back in the next draft started without words of its own, until one is made.
   */
  cancelDraft(): void
  /**
   * Leaves the draft by Escape: one with words or a layout stays as a picture not run, as a press away keeps it, so
   * Escape loses nothing typed, which undo takes away, and nothing is selected after. One without, whose words if any
   * are a text's, goes with its lines, as Escape always took a draft back. One whose model takes no words, which has no
   * field to type them into, is left as a press away leaves it, with nothing selected after.
   */
  leaveDraft(): Promise<void>
  /**
   * Starts a new picture at `at`, or the nearest place there clear of the cards on the canvas, with `inputs`, from a
   * fresh recipe unless given one, with what `of` says of the picture it was asked of, and selects nothing. Without words
   * of its own or of a shot, one whose model takes words takes those of the draft closed last, or of the one it takes the
   * place of, else `suggested`; those of the draft closed last wait for such a draft. One with `textMode`, a picture made
   * the same as another (做同款), has that one's words, none too, and its text joins them as it joins that picture's.
   */
  startDraft(
    at: Point,
    inputs?: act.Draft['inputs'],
    recipe?: act.Draft['recipe'],
    of?: Pick<act.Draft, 'feeds' | 'moves' | 'cast' | 'castOut' | 'boardChoice' | 'keepSampling' | 'sameSeed'>,
    suggested?: string,
    textMode?: act.Draft['textMode'],
    exact?: boolean,
  ): void
  /**
   * Makes the drafted picture. Leaving a draft with words, a layout or lines, for another view or project too, keeps it as
   * a picture not run yet, which then waits on the start the draft waited on (`awaitingStart`) and runs once something
   * can; an empty one goes, and the start with it. Words typed for another model before one that takes none was
   * picked stay out of the picture and come back in the next draft, as a closed draft's do. One the kernel does not make,
   * as with the connection lost, is a draft again as it was, its start with it unless it was to run, in the place of one
   * begun meanwhile with nothing in it yet; once that has something, it comes after that one. Where it was made after
   * all, its answer lost, it goes on as if answered once its picture shows. A page that loads before the kernel answers
   * goes on with it too (`hearDrafts`).
   */
  finishDraft(start: boolean, others?: act.ModelPick[], cost?: SaidCost): Promise<void>
  /**
   * The other models picked in a picture's bar to make its recipe with too, by picture; kept here, since the bar goes
   * away while the picture is dragged or the canvas moves.
   */
  picks: Record<string, act.ModelPick[]>
  setPicks: Dispatch<SetStateAction<Record<string, act.ModelPick[]>>>
  /**
   * Makes picture `id` with its own model and with each of `others`, each into a picture of its own, and selects them.
   * A picture's picks are spent once it runs with them.
   */
  runModels(id: string, others: act.ModelPick[]): Promise<void>
  /**
   * Runs picture `id` as its run button does, Ctrl+Enter too: with the other models picked in its bar, when it has any,
   * or to what fixes what keeps it from running (`runOrFix`). One held after a restart goes on; one already queued or
   * under way is not queued again, and says so. One refused for a model picked in 对比 that needs words it lacks opens
   * alone in the inspector at 对比模型, whose 对比 marks that model.
   */
  runPicture(id: string): void
  /**
   * Asks for the words picture `id`, which has none, is made from, as a new picture's 生成 does: says so, and the text it
   * takes them from flashes, or its card does and the inspector's prompt field, unfolded, takes the keys.
   */
  askPrompt(id: string): void
}

/** The new picture being written, and pictures made from one recipe with several models until they are compared. */
export function useDraft({ store, byId, selection, setSelection, elsewhere, compare, pulse }: Drafting): DraftState {
  const [draft, setDraftState] = useState(() => unmade(store.state))
  const draftRef = useRef(draft)
  /**
   * The words of the draft last closed, or those one left out as its model takes none, which the next draft without
   * words of its own starts with.
   */
  const kept = useRef('')
  const draftRun = useRef<(() => void) | null>(null)
  /** The names of the cards that feed the draft, to say which one was deleted. */
  const names = useRef(new Map<string, string>())
  const doc = useStore(store, (s) => s.doc)
  const sent = useStore(store, (s) => s.making)
  const making = useMemo(
    () => (elsewhere ? [] : sent.filter((d) => d !== draft && !act.draftPicture({ doc }, d))),
    [sent, doc, draft, elsewhere],
  )
  const setDraft = useCallback((next: act.Draft | null) => {
    draftRef.current = next
    setDraftState(next)
  }, [])
  const keepWords = useCallback(
    (d: act.Draft | null) => {
      if (d?.recipe.prompt.trim() && ownWordsShown(store, d)) kept.current = d.recipe.prompt
    },
    [store],
  )
  // What the one before was writing goes with them as someone else signs in: it is not the next one's to read, or to
  // run. First of what listens here, as the next one's own drafts are in the list by then.
  useEffect(() => {
    let person = personOf(store.state)
    return store.subscribe(() => {
      if (personOf(store.state) === person) return
      person = personOf(store.state)
      kept.current = ''
      setDraft(null)
    })
  }, [store, setDraft])
  const free = draft === null
  // A draft that is no picture yet and shows nowhere (`unmade`) goes on here once the canvas alone shows, with no other
  // on it. In a picture opened over it, it waits: there it would take each press and Escape for its own.
  useEffect(() => {
    if (elsewhere) {
      if (!draftRef.current) return
      leaveField()
      store.set({ drafts: [...store.state.drafts, draftRef.current] })
      setDraft(null)
      return
    }
    const take = () => {
      const left = unmade(store.state)
      if (!left) return
      const { drafts, awaitingStart: asked } = store.state
      const here = draftRef.current
      const fits = !here || here === left || !(written(here) || typed()?.trim())
      // The start it waited on, no card's while the kernel was asked for its picture, is its own again. It goes where
      // this one waits on, or another does too, as either may have asked for it.
      const own = fits && drafts.length === 1
      const answered = !drafts.some((d) => asking.has(d))
      const start = asked?.picture === '' && answered && { awaitingStart: own ? { ...asked, picture: undefined } : null }
      if (fits) setDraft(left)
      if (fits || start) store.set({ ...(fits && { drafts: drafts.filter((d) => d !== left) }), ...start })
    }
    take()
    return store.subscribe(() => {
      // The one being written here is kept too, as the page goes.
      if (unmade(store.state) !== draftRef.current) take()
    })
  }, [store, elsewhere, free, setDraft])
  /** Drops the start the new picture waits on, as it goes without becoming a picture, or is made and run. */
  const dropStart = useCallback(() => {
    const asked = store.state.awaitingStart
    if (asked && asked.picture === undefined) store.set({ awaitingStart: null })
  }, [store])
  const changeDraft = useCallback(
    (update: (d: act.Draft) => act.Draft) => {
      if (!draftRef.current) return
      const before = draftRef.current
      const next = update(before)
      if (next === before) return
      // An answer to the original request may still arrive. Translation alone does not make it a different picture.
      const english = next.recipe.english
      if (before.ask && english?.length && equal(next, { ...before, recipe: { ...before.recipe, english } })) {
        setDraft(keepAs(store, before, next))
        return
      }
      const { ask: _asked, ...rest } = next
      setDraft(rest)
    },
    [store, setDraft],
  )
  const feedDraft = useCallback(
    (from: string, role: Socket) => {
      const d = draftRef.current
      if (!d) return
      const { doc, backend } = store.state
      const blocker = connectBlocker(withDraft(doc, d), from, DRAFT, role, backend)
      if (blocker) return toast(blocker)
      // A port that takes one line has the new one in its place, as a picture's does, and a text's joins as drawn now.
      const inputs = [...d.inputs.filter((i) => role === 'reference' || i.role !== role), { from, role }]
      const recipe = role === 'control' && !d.inputs.some((i) => i.role === role) ? withLayout(d.recipe) : d.recipe
      const { textMode: _kept, ...rest } = d
      changeDraft(() => ({ ...(role === PROMPT ? rest : d), inputs, recipe }))
    },
    [store, changeDraft],
  )
  /** The pictures a recipe is being made into with several models, until they are compared or the user moves on. */
  const [awaiting, setAwaiting] = useState<Awaiting | null>(null)
  const [picks, setPicks] = useState<Record<string, act.ModelPick[]>>({})
  // Counts the drafts started and the selections made. What is made comes back from the kernel a moment after it is
  // asked for; by then the person may have started another draft or selected something else, which it must not undo.
  // Counted as the selection is set, not once React renders it: one set when a promise settles, such as a variant's,
  // renders later, and the kernel's answer can come back in between.
  const moves = useRef(0)
  const select = useCallback(
    (ids: ReadonlySet<string>) => {
      moves.current += 1
      setSelection(ids)
    },
    [setSelection],
  )
  /** Selects `ids` unless a draft is written on, or something was selected since `mark` was read from `moves`. */
  const selectUnmoved = useCallback(
    (mark: number, ids: string[]) => {
      if (moves.current === mark && !draftRef.current) select(new Set(ids))
    },
    [select],
  )
  const selectLater = useCallback(() => {
    const mark = ++moves.current
    return (ids: string[]) => {
      if (ids.length) selectUnmoved(mark, ids)
    }
  }, [selectUnmoved])
  const withModels = useCallback(
    async (id: string, others: act.ModelPick[], mark: number, said?: SaidCosts) => {
      // Pressed again after a lost answer, its own result may have come from the press before.
      const { had } = act.unansweredSet(store, act.comparisonOf(id)) ?? {}
      const before = had ?? readImage(store.state.doc.nodes[id])?.results.length ?? 0
      const ids = await act.runWithModels(store, id, others, said)
      if (!ids.length) {
        // Nothing ran: the picture stays selected with its picks, as a new picture's draft had them, to try again.
        setPicks((p) => ({ ...p, [id]: others }))
        selectUnmoved(mark, [id])
        return
      }
      setPicks((p) => Object.fromEntries(Object.entries(p).filter(([key]) => key !== id)))
      selectUnmoved(mark, ids)
      if (ids.length > 1) setAwaiting({ ids, before: ids.map((i) => (i === id ? before : 0)), seen: new Set() })
    },
    [store, selectUnmoved],
  )
  const runModels = useCallback((id: string, others: act.ModelPick[]) => withModels(id, others, moves.current), [withModels])
  const start = (id: string) => {
    const { doc, backend } = store.state
    const recipe = readImage(doc.nodes[id])?.recipe
    const taking = inputEdges(doc, id).map((e) => e.role)
    const others = recipe ? othersOf(picks[id], recipe, backend, taking) : []
    // Each copy gets the picture's words joined with its text's, as it gets the picture's lines and how the text joins.
    if (recipe && wantsWords(store, id, recipe, others, runRecipe(doc, id, recipe).prompt)) {
      // Its 对比 control is in the inspector, which shows it for the picture alone selected, as for its prompt field.
      select(new Set([id]))
      store.set({ inspectorFolded: false, foldedSections: store.state.foldedSections.filter((n) => n !== '对比与网格') })
      return
    }
    if (others.length) void runModels(id, others)
    else void act.run(store, [id])
  }
  const askPrompt = (id: string) => {
    // Only a text whose words leave the picture's own prompt out is where they are written; others add to it.
    const source = promptSource(store.state.doc, id)
    const text = source && replacesOwn(source.text.text, source.mode) ? source.edge.from.node : undefined
    toast(text ? '先写提示词片段' : '先输入提示词')
    if (text !== undefined) {
      pulse(text)
      return
    }
    pulse(id)
    // The field shows only for the picture alone selected; a card's button or the keys may ask for one that is not, and
    // the ask would wait for it to be selected some time later.
    select(new Set([id]))
    store.set({
      pageFolded: false,
      foldedSections: store.state.foldedSections.filter((n) => n !== '提示词'),
      writePrompt: id,
    })
  }
  const runPicture = (id: string) => {
    const run = store.state.runs.get(id)
    // One held after a restart goes on, as its card's 继续 does; of someone else's, the kernel says whose it is.
    if (run && isPaused(run)) return void act.continueRuns(store, [id])
    const state = run?.state
    if (state === 'queued' || state === 'running') return toast(state === 'queued' ? '已在排队' : '正在生成')
    // Reached by the keys, as a card's run button stops before it: what it lacks opens in the menu its click opens.
    runOrFix(store, id, { run: start, askPrompt }, { choose: () => choosePlace(store, id), lacking: () => askNeeds(store, id) })
  }
  // A deleted picture's picks go with it.
  useEffect(
    () =>
      setPicks((p) => {
        const kept = Object.entries(p).filter(([id]) => byId.has(id))
        return kept.length === Object.keys(p).length ? p : Object.fromEntries(kept)
      }),
    [byId],
  )
  /**
   * Asks the kernel for draft `draft`, after those it is asked for already, and goes on with its picture: run, with
   * `others` too, at the `cost` its button showed, none where it starts by itself, or left as one not run. `isCut` tells
   * whether the connection was lost since the person asked for it.
   */
  const ask = useCallback(
    async (draft: act.Draft, start: boolean, others: act.ModelPick[], cost?: SaidCost, isCut = act.watchConnection(store)) => {
      // Not the canvas's draft but one kept in the list, whose picture had been made after all.
      const listed = store.state.drafts.includes(draft)
      /** It as it is kept. One to run is made whole: asked for less an input before, it is another. */
      let d = start && act.askedForLess(draft) ? { ...draft, ask: undefined } : draft
      const again = d.ask !== undefined
      /** What is written on where no picture is made of it, unless that is `d`. */
      let instead: act.Draft | undefined
      const several = start && others.length > 0
      const said = (id: string): SaidCosts => (cost ? { [id]: cost } : {})
      const hidden = act.hiddenWords(store.state, d)
      /** Still this person's to go on with: the drafts go as someone else signs in. */
      const theirs = () => store.state.drafts.includes(d)
      /** Its picture was on the canvas before the kernel answered and is gone again, as undo takes it away. */
      const undone = (id: string) => !store.state.making.includes(d) && !store.state.doc.nodes[id]
      // A click away saves the draft without running it. Keep the answer with this draft, not the next one being written.
      const { current } = store.operation()
      const pending = store.state.translating.get(draftKey(d))
      const recovered = pending && again ? followRecovery(store, d, pending) : undefined
      let generate = start
      const create = async () => {
        if (pending) {
          const words = await pending.answer
          if (!current() || !theirs()) return null
          if (!words) generate = false
        }
        const id =
          recovered?.() ??
          (await act.createPicture(store, hidden ? { ...d, recipe: { ...d.recipe, prompt: '' } } : d, {
            whole: start,
            refused: (why) => refusals.set(d, { ...why, start, others, cost, isCut }),
            asks: (ask) => (d = keepAs(store, d, { ...d, ask })),
          }))
        if (!id) return null
        // Its answer may be that of the first time, or another person be signed in once the page has caught up, as after
        // the connection was lost.
        if (again || several) await store.caughtUp()
        if (again && !store.state.doc.nodes[id] && !undone(id)) {
          instead = { ...d, ask: undefined }
          refusals.set(instead, { message: '图片已被删除，请重试', start, others, cost, isCut })
          return null
        }
        if (again && (pending || !equal(d.ask?.kept.english, d.recipe.english))) {
          if (!current() || !theirs() || undone(id)) return id
          if (!(await act.once(store, id, false, () => translateRecovered(store, id, d)))) generate = false
        }
        // Not waited for: the kernel may ask the person first, for as long as they take, and the picture is there already.
        if (generate && !several && current() && theirs() && !undone(id) && !isCut()) {
          if (again) void act.run(store, [id], said(id))
          else void act.runDraft(store, id, d, said(id))
        }
        return id
      }
      refusals.delete(d)
      const { drafts, making, awaitingStart: asked } = store.state
      const before = drafts.map((other) => asking.get(other)?.made).findLast((answer) => answer !== undefined)
      const made = before ? before.then((id) => (id && current() && theirs() ? create() : null)) : create()
      asking.set(d, { made, update: (next) => (d = keepAs(store, d, next)) })
      // Run, it spends the start it waited on; kept as a picture not run, that picture waits on it in its place, shown
      // on no card while it is being made.
      const own = asked && asked.picture === (listed ? '' : undefined) ? asked : null
      const carried = start ? null : own
      if (!listed) {
        kept.current = hidden
        setDraft(null)
      }
      store.set({
        drafts: [...drafts.filter((other) => other !== draft), d],
        making: [...making, d],
        ...(own && {
          awaitingStart: carried && { ...carried, picture: '', ...(draftKeepsModel(d) && { keepModel: true as const }) },
        }),
      })
      const mark = moves.current
      const id = await made
      const settled = () => store.set({ making: store.state.making.filter((other) => other !== d) })
      if (id) void store.caughtUp().then(settled)
      const left = instead ?? d
      const answered = asking.get(d)?.made === made
      if (answered) asking.delete(d)
      const now = store.state
      const waiting = theirs()
      if (id && waiting)
        store.set({
          drafts: now.drafts.filter((other) => other !== d),
          // What was written on the empty canvas is used: emptied again, it begins anew.
          ...(d.fromStart && !hidden && { start: {} }),
          ...(carried && now.awaitingStart?.ask === carried.ask && { awaitingStart: { ...now.awaitingStart, picture: id } }),
        })
      else if (waiting && answered) {
        // Not made, it is written on as it was, on this canvas or, gone by now as with its project, on the next. So are
        // those that waited for this answer, the one written last first.
        for (const other of now.drafts) asking.delete(other)
        store.set({ drafts: now.drafts.map((other) => (other === d ? left : other)) })
      }
      if (!id) settled()
      // Written on again, its card says why. A toast does while that is not seen: it waits for another, or for a canvas, or
      // something is over the canvas.
      const why = refusals.get(left)
      if (why && waiting && (store.state.drafts.includes(left) || covered())) act.tell(why)
      if (!id || !waiting || !current() || undone(id)) return
      if (several && generate && !isCut()) return withModels(id, others, mark, said(id))
      if (several) setPicks((p) => ({ ...p, [id]: others }))
      selectUnmoved(mark, [id])
    },
    [store, setDraft, withModels, selectUnmoved],
  )
  const makeDraft = useCallback(
    async (start: boolean, others: act.ModelPick[] = [], cost?: SaidCost) => {
      const d = draftRef.current
      if (!d) return
      const { doc, backend } = store.state
      if (start) {
        if (translating(store, [draftKey(d)])) return
        const inputs = d.inputs.map((input) => input.role)
        // Setting pictures can satisfy required reference slots without any input lines.
        const planned = d.boardChoice || d.cast?.length || d.recipe.creation || inputs.includes('control') ? withDraft(doc, d) : undefined
        const issue =
          act.goneInputs(doc, d, names.current) ??
          [d.recipe, ...others.map((other) => fitChange(d.recipe, other, backend))]
            .map((recipe) =>
              planned ? pictureInputIssue(planned, DRAFT, recipe, backend) : inputIssue(backend, recipe.model, recipe.output, inputs),
            )
            .find((reason): reason is string => reason !== null)
        if (issue) {
          toast(issue)
          return
        }
      }
      // A text it takes words from joins them, as they are now, to its own (`draftTextMode`).
      const text = d.inputs.find((i) => i.role === PROMPT)?.from
      // A model that takes no prompt runs without one (`wordsTaken`), as a workflow that marks none does. Words hidden by
      // it go to the next draft whose model takes words, as a closed draft's do.
      const prompted = text !== undefined || takes(backend, d.recipe).prompt
      const own = act.draftPrompt(doc, d)
      const words = text ? composePrompt(own, wordsOf(store, text), act.draftTextMode(d)) : prompted ? own : ''
      if (!words.trim()) {
        if (start && prompted) {
          // Words a text puts in place of the draft's own are written in that text, which flashes, as for a picture.
          if (text !== undefined && !ownWordsShown(store, d)) {
            toast('先写提示词片段')
            pulse(text)
          } else toast('先输入提示词')
          return
        }
        // Lines and drawn regions keep a wordless picture on the canvas without running it.
        if (!start && !d.inputs.length && !d.feeds && !drawn(d)) {
          const hidden = act.hiddenWords(store.state, d)
          if (hidden) kept.current = hidden
          setDraft(null)
          dropStart()
          return
        }
      }
      // Each copy for another model picked in 对比 gets the draft's recipe, its words included, and its lines.
      if (start && wantsWords(store, DRAFT, d.recipe, others, words)) return
      // It stays as it is written: made now, it would only be a picture not run.
      if (start && !store.state.online) {
        toast('未连接，未生成')
        return
      }
      await ask(d, start, others, cost)
    },
    [store, setDraft, dropStart, ask, pulse],
  )
  // One the kernel had made after all, its answer lost, goes on by itself once its picture shows, as if answered.
  useEffect(() => {
    const hear = () => {
      const { doc, drafts, making } = store.state
      const stands = (d: act.Draft) => act.draftPicture(store.state, d) !== undefined
      // Seen once, a picture gone again is not still being made, as one undone before the kernel answered.
      if (making.some(stands)) {
        store.set({ making: making.filter((d) => !stands(d)) })
        return
      }
      const here = draftRef.current
      const heard = [...drafts, ...(here ? [here] : [])].find((d) => !asking.has(d) && stands(d))
      const retyped = heard && heard === here && (typed() ?? act.draftPrompt(doc, heard)) !== act.draftPrompt(doc, heard)
      if (heard && !retyped) {
        const why = refusals.get(heard)
        void ask(heard, why?.start ?? false, why?.others ?? [], why?.cost, why?.isCut)
      } else if (here && act.picturesAt(doc, draftRect(here)).length) {
        // Written otherwise since, it is another picture, beside that one.
        changeDraft((d) => ({ ...d, at: clearSpot(d.at, draftSize(d.recipe), act.allRects(store)) }))
      }
    }
    hear()
    return store.subscribe(hear)
  }, [store, ask, changeDraft])
  const finishDraft = useCallback(
    (start: boolean, others?: act.ModelPick[], cost?: SaidCost) => {
      leaveField()
      return makeDraft(start, others, cost)
    },
    [makeDraft],
  )
  // The canvas goes as another view or the project page takes its place: the draft is left as a press away leaves it.
  // Its field sends what was typed as it goes too, which is after this hook does; the keys are the next view's by then.
  const leaving = useRef(makeDraft)
  leaving.current = makeDraft
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      // Not as StrictMode runs an effect twice, which is over by then.
      queueMicrotask(() => {
        if (!mounted.current) void leaving.current(false)
      })
    }
  }, [])
  // Another project opened from the canvas loads the page anew without that.
  useEffect(
    () =>
      act.beforeOpening(async () => {
        if (draftRef.current) await finishDraft(false)
      }),
    [finishDraft],
  )
  useLayoutEffect(() => {
    const editor = { draft: () => draftRef.current, leave: () => finishDraft(false), change: changeDraft }
    writing.set(store, editor)
    return () => {
      if (writing.get(store) === editor) writing.delete(store)
    }
  }, [store, finishDraft, changeDraft])
  // Loaded anew by anything else, as when another window opens another project, this window keeps the draft for when the
  // project is open in it again, and as someone else signs in, for when the person is back; one with no words and no
  // line goes, as a press away drops it.
  useEffect(() => {
    const keep = () => {
      if (!draftRef.current) return
      leaveField()
      if (written(draftRef.current)) store.set({ drafts: [...store.state.drafts, draftRef.current] })
    }
    // Come back to with the browser's Back, the page is as it was, the draft on its canvas still.
    const back = ({ persisted }: PageTransitionEvent) => {
      if (persisted) store.set({ drafts: store.state.drafts.filter((d) => d !== draftRef.current) })
    }
    window.addEventListener('pagehide', keep)
    window.addEventListener('pageshow', back)
    const stay = store.beforeHandover(keep)
    return () => {
      stay()
      window.removeEventListener('pagehide', keep)
      window.removeEventListener('pageshow', back)
    }
  }, [store])
  const startDraft = useCallback(
    (
      at: Point,
      inputs: act.Draft['inputs'] = [],
      recipe: act.Draft['recipe'] = act.newRecipe(store),
      of?: Pick<act.Draft, 'feeds' | 'moves' | 'cast' | 'castOut' | 'boardChoice' | 'keepSampling' | 'sameSeed'>,
      suggested = '',
      textMode?: act.Draft['textMode'],
      exact = false,
    ) => {
      select(NOTHING)
      keepWords(draftRef.current)
      // What a run of the draft before was refused for is not this one's.
      if (store.state.refusedPick?.id === DRAFT) store.set({ refusedPick: null })
      // Words go only to a draft that shows them: one whose model takes none would hide them, run with them and be named
      // after them, and they would not come back to the next draft. A text's words go after them. A copy of a picture
      // keeps that picture's own words, none too, which its text's words join, and a video of a shot says the shot's.
      const follows = !recipe.prompt.trim() && act.draftPrompt(store.state.doc, { at, recipe, inputs, ...of }) !== recipe.prompt
      const shown = takes(store.state.backend, recipe).prompt && !follows
      // A copy is never a continuation of a previous request, even when that request is still installing a model.
      const copied = of?.sameSeed !== undefined
      if (copied) dropStart()
      const words = shown && !recipe.prompt && textMode === undefined && !copied ? kept.current || suggested : ''
      if (shown) kept.current = ''
      const own = words ? { ...recipe, prompt: words } : recipe
      const spot = exact ? at : clearSpot(at, draftSize(own), act.allRects(store))
      const fromStart = !copied && !!own.prompt.trim() && own.prompt === store.state.start.recipe?.prompt
      setDraft({ at: spot, recipe: own, inputs, ...of, ...(textMode !== undefined && { textMode }), ...(fromStart && { fromStart }) })
      // The download can be started while the words on the empty canvas are being translated.
      const pending = fromStart && store.state.translating.get('start')
      if (pending) {
        const { current } = store.operation()
        void pending.answer.then((words) => {
          if (words && current()) keepDraftEnglish(store, spot, own, words, changeDraft)
        })
      }
    },
    [store, setDraft, select, keepWords, dropStart, changeDraft],
  )

  // Pictures made with several models compare side by side once all are done. This runs again whenever a picture is
  // opened, edited or compared or a new one started, and on every run's progress, which is when a panel open over the
  // canvas is seen; any of these while they wait drops them for good, as does selecting something else.
  const runs = useStore(store, (s) => awaiting && s.runs)
  useEffect(() => {
    if (!awaiting || !runs) return
    const now = settle(awaiting, {
      selection,
      runs,
      results: (id) => byId.get(id)?.p.results.length ?? 0,
      elsewhere: elsewhere || !!draft || covered(),
    })
    if (!now) setAwaiting(null)
    else if ('compare' in now) {
      setAwaiting(null)
      compare(now.compare)
    } else if (now.wait !== awaiting) setAwaiting(now.wait)
  }, [awaiting, selection, runs, byId, elsewhere, draft, compare])

  // As its run button would, so what still keeps the picture from running opens where that is fixed.
  useAwaitedStart(store, runPicture)

  const why = draft && refusals.get(draft)
  for (const { from } of draft?.inputs ?? []) {
    const name = titleAt(doc, from) ?? readText(doc.nodes[from])?.name
    if (name) names.current.set(from, name)
  }
  const gone = draft ? act.goneInputs(doc, draft, names.current) : undefined
  return {
    draft,
    draftRef,
    draftRun,
    setSelection: select,
    selectLater,
    ghost: draft ? draftRect(draft) : null,
    notMade: gone
      ? { message: gone, disconnect: () => changeDraft((d) => ({ ...d, inputs: d.inputs.filter((i) => store.state.doc.nodes[i.from]) })) }
      : why
        ? { ...why, retry: () => void finishDraft(why.start, why.others, why.cost) }
        : undefined,
    making,
    changeDraft,
    feedDraft,
    cancelDraft: () => {
      const pending = draftRef.current && store.state.translating.get(draftKey(draftRef.current))
      if (pending) stopTranslation(pending)
      keepWords(draftRef.current)
      setDraft(null)
      dropStart()
    },
    leaveDraft: async () => {
      // What is still being typed into the draft decides whether it stays.
      leaveField()
      const d = draftRef.current
      if (!d) return
      // Words typed for another model before one that takes none was picked are not shown, so they do not keep the
      // draft: finishDraft passes them on to the next draft (`kept`). Nor do a copy's own words that a text's take the
      // place of.
      const prompted = takes(store.state.backend, d.recipe).prompt
      const typed = prompted && ownWordsShown(store, d) && !!d.recipe.prompt.trim()
      if (prompted && !typed && !drawn(d)) {
        setDraft(null)
        dropStart()
        return
      }
      const left = finishDraft(false)
      // At once, so that neither its picture is selected once made nor what the person selects meanwhile let go.
      select(NOTHING)
      await left
    },
    startDraft,
    finishDraft,
    picks,
    setPicks,
    runModels,
    runPicture,
    askPrompt,
  }
}
