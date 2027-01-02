import { equal } from '@picreation/core'
import type { RunState } from '@picreation/kernel/shared/api'
import { readImage, stepChain, type ImageParams } from '@picreation/kernel/shared/image'
import type { ShownPlaces } from '@picreation/kernel/shared/places'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { resultsOf, stepsOf, type Step, type StepCheck, type Tool } from '@picreation/kernel/shared/steps'
import { fieldBlocker } from '@picreation/plugin-api'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as act from '../../actions'
import { api, randomId } from '../../bridge'
import { recordName } from '../../film/names'
import { cardsSaved, changeStep, endVisit, type Taken } from '../../film/project'
import { drafterOf, holds, useStore, type Store } from '../../store'
import { dropFile, endsInEdit, isStoring, isUnstored, saveAll, stored } from '../../unsaved'
import {
  frames,
  heldName,
  staleBefore,
  taskBlocker,
  toolIn,
  useStepChecks,
  type EditLook,
  type Frame,
  type FrameLink,
  type StepChecks,
  type StepKinds,
} from '../EditLayer'
import {
  atOnce,
  broughtBack,
  draftOf,
  handOf,
  hasStep,
  kept,
  kindName,
  marksAlone,
  maskIn,
  pageOf,
  sameResult,
  seenOf,
  setOf,
  standing,
  toolsOf,
  unmasked,
  weighed,
  withTool,
  type Draft,
  type Hand,
  type Page,
  type Place,
  type Seen,
  type StepDef,
} from '../editPage'
import { chooseMaskMode, objectFound, objectPending, useWorksAtOnce, type MaskMode } from '../MaskTool'
import { OBJECT_TASK, startOn } from '../objectPlace'
import { costless, useStepsPrice } from '../RecipeBar'
import { isBusy, runMaking, stepName, type RunningState } from '../stepState'
import type { Editing, EditingState } from './useEditMode'

type Settings = Step['settings']

/** The page of the picture being edited, as it is now; editPage.ts has its rules. */
export interface EditPage extends Place {
  node: string
  /** The picture as the document has it. */
  doc: ImageParams
  /** The picture as the page shows it, with the tool in hand as the step it would become. */
  p: ImageParams
  at: Page
  look: EditLook
  /** The step the panel is about, the tool in hand's or the one looked at; none for the picture as made. */
  link: FrameLink | undefined
  /** What contributes it; none when no plugin found does. */
  c: StepDef | undefined
  /** The document has it as a step: it is looked at, or its tool made or changes it. */
  own: boolean
  /** A change to it runs by itself, for free. */
  instant: boolean
  /** A masked pixel edit awaiting the panel's checks of this selection, its input and the cost. */
  preview?: () => void
  /**
   * The tool in hand works on each mark as soon as it is made, for free, as the person has it (`useWorksAtOnce`), and
   * stays in hand for the next one; not while it has a mark from before.
   */
  once: boolean
  /** It is to run by itself once it may (`EditActs.wait`), which nothing has started yet. */
  due: boolean
  /** It is being started by itself, which the kernel has not answered yet: nothing more is marked until then. */
  starting: boolean
  /** The tool in hand was put away for one the person set in another window, and nothing was taken or looked at since. */
  elsewhere: boolean
  /** There is a state before the one the picture shows, to hold up against it. */
  comparable: boolean
  /** Held up to compare, the name of the state the picture shows; null while it is not. */
  held: string | null
  checks: StepChecks
  run: RunState | undefined
  /** That run, while it makes the state the picture shows: no other state shows what is being made. */
  making: RunningState | undefined
  set: StepEdits
  /** What a file its tool makes is stored for, as `unsaved.ts` has it: the mask painted for the step. */
  file: string
  do: EditActs
}

/** Sets the step the panel is about, or the tool in hand, whatever the page shows by then. */
interface StepEdits {
  /**
   * What is set at once, by a press, a drag let go or a stroke. What is stored first, as a mask is, was made on what the
   * page showed as `seen`, which others can have changed since. A mark a person drew on picture `on` is worked on by
   * itself where that is still the one the step works on (`EditPage.once`).
   */
  now(settings: Settings, seen?: Settings, on?: string): void
  /** Continuous changes to a field: all until `left` are one undo step. */
  typed(settings: Settings): void
  left(): void
  /** Counts `work` as a change on its way, as a stroke is until its mask is stored; `again` stores it another time. */
  once(work: Promise<unknown>, again: () => Promise<unknown>): void
}

/** Ends a press that compares: let go of at `at`, or, with none, taken away, as when the window loses the keys. */
type Release = (at?: number) => void

/** A press shorter than this, in ms, is a click. */
const CLICK_MS = 250

/** What can be done on the page. */
interface EditActs {
  /** Takes the tool of `kind` in hand, for the next step on the state looked at. */
  take(kind: string): void
  /** Takes the tool of the step looked at in hand to change that step, or puts it away again. */
  fix(): void
  /** Looks at a state: the one step `step` made, or the picture as made (null). */
  look(step: string | null): void
  /** Opens the ways to mark a part, or folds them and keeps the mark. */
  mark(open: boolean): void
  /** Marks with `mode`, taking the tool that marked last in hand when the one in hand does not. */
  markWith(mode: MaskMode): void
  /**
   * A press at `from`, in ms, of the button or the key that compares: holds up the state before the one shown until it
   * is let go (`Release`), and one short enough for a click until the next press, which this is when it is up already.
   */
  compare(from: number): Release
  /** Shows result `asset` of the state looked at in the picture meanwhile; null shows the one in use again. */
  peek(asset: string | null): void
  /**
   * The bright button: runs the step the panel is about, and what is out of date before it. What a tool made before its
   * press was undone is there still (`outputs`), and comes back without a run. The run carries `shown`, where the button
   * pressed says each step goes and what it costs.
   */
  run(shown?: ShownPlaces): Promise<void>
  /** 全部更新, at what it said each step costs (`shown`): runs all that is out of date once what is being marked is there. */
  update(shown: ShownPlaces | undefined): Promise<void>
  /**
   * Has the step the panel is about run by itself, or no longer: once what it lacks here is fetched, what is marked is
   * stored and its check says it runs for free. The panel, which knows all of that, starts it.
   */
  wait(due: boolean): void
  /** Holds the tool whose `draft` an undo or a redo brought back, on the state it was set on. */
  hold(draft: Draft): void
  /**
   * Goes on from the tool in hand, whose step stands in the picture and has nothing left to run: one that works on each
   * mark is there for the next, on what the step made (`fresh`); any other is put away and its step looked at, unless
   * that is to run again (`EditPage.due`).
   */
  goOn(fresh: boolean): void
  /** The tool in hand has become a step of the picture: by a press of its button here, a redo of one or another window. */
  stands(): void
  /** Puts the tool in hand away and looks at what it made, or says that another window's took its place; false with none in hand. */
  putAway(elsewhere?: boolean): boolean
}

/** Only a change made here can turn a draft into a step, and only once. Undo can still need an unrendered colour. */
interface MaskEdit {
  file: string
  current(): boolean
  visit?: string
  sent?: Pick<FrameLink, 'step' | 'input'>
}

/** One pending run per step, however many changes arrive while the picture is busy. */
async function runFree(store: Store, id: string, step: string, pending: Set<string>): Promise<void> {
  const { current } = store.operation()
  pending.add(step)
  await cardsSaved(store, [id])
  await store.until(() => !current() || !isBusy(store.state.runs.get(id)))
  pending.delete(step)
  if (current() && holds(store.state, 'run')) await act.runSteps(store, id, step, { free: true })
}

/**
 * The settings of step `step` of picture `id`, saved at another version of its plugin, as that brings them up to date;
 * fails with why it cannot. `tool` is the step when it is none of the picture yet.
 */
async function upToDate(id: string, step: string, tool?: Tool): Promise<Settings> {
  const checks = await (tool ? api.checkSteps(id, { tool }) : api.checkSteps(id))
  const check = checks.find((c) => c.id === step)
  if (!check?.settings) throw new KernelError('unavailable', check?.blocker ?? '插件没有更新这一步的设置', { detail: check?.detail })
  return check.settings as Settings
}

/** What the page of `editing` holds or looks at, everything done there, and what it shows; null while none is open. */
export function useEditPage(store: Store, { editing, editingRef, setEditing }: EditingState, kinds: StepKinds): EditPage | null {
  const id = editing?.node ?? ''
  const node = useStore(store, (s) => s.doc.nodes[id])
  const documentId = useStore(store, (s) => s.documentId)
  const doc = useMemo(() => readImage(node), [node])
  const run = useStore(store, (s) => s.runs.get(id))
  const who = useStore(store, drafterOf)
  /** The steps up to the one looked at, as the picture had them last: with that undone, the page is on the one before it. */
  const trail = useRef<readonly string[]>([])
  if (doc && editing?.step && hasStep(doc, editing.step)) {
    const ids = stepsOf(doc).map((s) => s.id)
    trail.current = ids.slice(0, ids.indexOf(editing.step) + 1)
  }
  const stood = useMemo(() => (editing && doc ? standing(doc, editing, trail.current) : null), [editing, doc])
  const seen = useRef<Seen | null>(null)
  /** The steps this page has seen and those of the tools held on it, by their ids: a draft of one is of no other window. */
  const ours = useRef(new Set<string>())
  /** Those, and the person's drafts this page has seen. */
  const known = useRef(new Set<string>())
  if (doc && stood) {
    seen.current = seenOf(seen.current, doc, who, stood.hand, known.current)
    for (const id of [...stepsOf(doc).map((s) => s.id), ...(stood.hand ? [stood.hand.id] : [])]) {
      ours.current.add(id)
      known.current.add(id)
    }
    const draft = draftOf(doc, who)?.step.id
    if (draft !== undefined) known.current.add(draft)
  }
  const lost = seen.current?.lost && seen.current.draft.id === stood?.hand?.id ? seen.current.draft : undefined
  // Without its draft, which another window of the person's took the place of, a tool is what that was set to until it is
  // put away, so that it is there again when it is taken once more.
  const place = useMemo(() => {
    if (!lost || !stood?.hand) return stood
    return { ...stood, hand: { ...stood.hand, start: lost.settings, version: lost.version } }
  }, [stood, lost])
  const p = useMemo(() => (doc && place ? withTool(doc, place, kinds, who) : null), [doc, place, kinds, who])
  const step = place?.hand?.id ?? place?.step ?? null
  const own = !!doc && !!place && (place.hand === null || hasStep(doc, place.hand.id))
  const tool = useMemo(() => {
    const made = own ? undefined : p?.steps.find((s) => s.id === step)
    return made && place ? { after: place.step, step: made } : undefined
  }, [own, p, step, place])
  const asSteps = useStepChecks(store, id, doc, kinds)
  const asTool = useStepChecks(store, id, tool ? p : null, kinds, tool)
  const links = useMemo(() => (p ? frames(p).links : []), [p])
  const link = links.find((l) => l.step.id === step)
  const c = link && kinds.get(link.step.kind)
  /**
   * The last check of a tool in hand, on what it runs and where. Its step goes on with it until that has one of its own,
   * and so does the next tool of the kind, set the same on what that step made.
   */
  const before = useRef<{ step: Step; check: StepCheck } | undefined>(undefined)
  const answer = tool && asTool.checks.get(tool.step.id)
  if (tool && (answer || before.current?.step.id === tool.step.id)) before.current = answer && { step: tool.step, check: answer }
  const last = before.current
  const lastCheck = last?.check
  const isNext =
    !!last &&
    !!c &&
    tool?.after === last.step.id &&
    tool.step.kind === last.step.kind &&
    equal(kept(c, tool.step.settings), kept(c, last.step.settings))
  const now = own ? asSteps : asTool
  const goesOn = !!last && step !== null && !now.checks.has(step) && (own ? last.step.id === step : isNext && !now.checked)
  // The same map until one of them changes: the canvas lays its pictures out anew for another (`useScene`).
  const told = useMemo(
    () => (goesOn && lastCheck ? new Map(now.checks).set(step, { ...lastCheck, id: step }) : now.checks),
    [goesOn, lastCheck, now.checks, step],
  )
  const checks = { ...now, checks: told, checked: now.checked && !goesOn }
  const check = step === null ? undefined : checks.checks.get(step)
  const current = !!link && !staleBefore(links, link).length
  const toolField = toolIn(c)
  const field = toolField?.key
  const file = `${id}/${step}/${field}`
  const local = !!c?.enabled && atOnce(c)
  const masked = local && toolField?.type === 'mask'
  const maskEdit = useRef<MaskEdit | undefined>(undefined)
  useLayoutEffect(
    () => () => {
      if (maskEdit.current?.file === file) maskEdit.current = undefined
    },
    [file],
  )
  const edit = masked && maskEdit.current?.file === file && maskEdit.current.current() ? maskEdit.current : undefined
  // A move or change downstream is no new request. A different input or settings, including those restored by undo, are.
  useLayoutEffect(() => {
    if (edit?.sent && (!link || link.fresh || link.input !== edit.sent.input || !equal(link.step, edit.sent.step))) delete edit.sent
  }, [edit, link])
  const instant =
    current &&
    link.step.on &&
    local &&
    !check?.waits &&
    !check?.costs.length &&
    (masked ? own && (link.fresh || (!!edit && isBusy(run))) : !check?.blocker)
  /**
   * The step that is to run by itself, until another is held or looked at or someone has it work on another picture:
   * since a `mark` of it was made, or since what it lacks is being fetched (`fetch`). From the `start` of that run on,
   * until it is answered, nothing more is marked.
   */
  const [due, setDue] = useState<{ step: string; since: 'mark' | 'fetch' | 'start' } | null>(null)
  const input = link?.in?.asset
  const since = due?.step === step ? due.since : undefined
  useEffect(() => () => setDue(null), [id, step])
  // A run being started says itself that it is not of the picture seen.
  useEffect(() => setDue((due) => (due?.since === 'start' ? due : null)), [input])
  const price = useStepsPrice(store, [weighed(check)])
  const worksAtOnce = useWorksAtOnce()
  useEffect(() => {
    if (!worksAtOnce) setDue((due) => (due?.since === 'mark' ? null : due))
  }, [worksAtOnce])
  const marked = place?.hand && !place.hand.fix && c && marksAlone(c) ? maskIn(c, link!.step.settings) : undefined
  const mayRun = useStore(store, (s) => holds(s, 'run'))
  const once =
    mayRun &&
    worksAtOnce &&
    current &&
    marked !== undefined &&
    (price ? costless(price) : !check) &&
    (marked === null || since !== undefined || (own && !!link?.fresh) || (!!place?.hand?.ran && isBusy(run)))

  const latest = useRef<{ page: EditPage | null; who: string; kinds: StepKinds }>({ page: null, who, kinds })
  /** The kind that marked a part last, which the keys of the ways to mark take in hand. */
  const markedWith = useRef<string | null>(null)

  /** The tools held on this page, by their steps' ids: what is set of one goes on from what it was taken with. */
  const hands = useRef(new Map<string, Hand>())
  if (place?.hand) hands.current.set(place.hand.id, place.hand)
  /** What this page put into the step last for each file: the mask it stored, or none as 清除 leaves it. */
  const marks = useRef(new Map<string, unknown>())
  /** The steps that wait to run by themselves with what was set last. */
  const running = useRef(new Set<string>())
  const kind = link?.step.kind
  const after = place?.step ?? null
  const set = useMemo((): StepEdits => {
    const change = (settings: Settings, { visit, seen }: { visit?: string; seen?: Settings | undefined } = {}) => {
      const { page, kinds } = latest.current
      const c = kind === undefined ? undefined : kinds.get(kind)
      if (!c || step === null || store.state.documentId !== documentId) return
      const { version } = c.data
      const here = page?.link?.step.id === step ? page : null
      const canRun = holds(store.state, 'run') && holds(store.state, 'edit')
      const on = !masked && !!here?.instant && canRun
      // An uploaded file may be all black. Keep the first mark a draft until the kernel has checked its pixels.
      if (masked && here?.link?.step.on && canRun) {
        if (!here.own) visit ??= step
        maskEdit.current = { file, current: store.operation().here, ...(!here.own && visit && { visit }) }
      }
      const hand = hands.current.get(step)
      const taken: Taken | undefined =
        hand && !hand.fix ? { kind: hand.kind, version: hand.version ?? version, settings: hand.start, after, over: hand.over } : undefined
      const updated = here?.checks.checked ? (here.checks.checks.get(step)?.settings as Settings | undefined) : undefined
      const how = { version, on, seen, ...(taken && { taken }), ...(updated && { updated }), ...(visit && { visit }) }
      changeStep(store, id, step, settings, how)
      if (masked && visit === step) endVisit(store, step)
      if (on && !running.current.has(step)) void runFree(store, id, step, running.current).catch(act.failed)
    }
    let visit: string | undefined
    const left = () => {
      if (visit !== undefined) endVisit(store, visit)
      visit = undefined
    }
    return {
      left,
      typed: (settings) => change(settings, { visit: (visit ??= randomId()) }),
      now(settings, seen, on) {
        left()
        const { page } = latest.current
        // A mark just drawn, which alone has what it was drawn on, is one undo step with the run it starts.
        const isWork = on !== undefined && page?.once && page.link?.step.id === step && page.link.in?.asset === on
        const work = isWork ? step : undefined
        if (work) setDue({ step: work, since: 'mark' })
        if (field !== undefined && field in settings) {
          dropFile(file, !seen)
          marks.current.set(file, settings[field])
        }
        change(settings, { seen, ...(work && { visit: work }) })
        if (work) endVisit(store, work)
      },
      once(work, again) {
        const name = `${recordName(store.state.doc.nodes, `${id}#steps`)}的${stepName(latest.current.kinds, kind ?? '')}`
        void endsInEdit({ name, card: id, place: file, store: again }, work)
      },
    }
  }, [store, documentId, id, step, kind, after, field, file, masked])

  const acts = useMemo((): EditActs => {
    /** The steps whose press of the button is on its way, and null for one of 全部更新. */
    const pressed = new Set<string | null>()
    /** Handlers may act again before React renders, so the ref goes along. */
    const put = (next: Editing) => {
      editingRef.current = next
      setEditing(next)
    }
    const change = (part: Partial<Editing>) => {
      const e = editingRef.current
      if (e) put({ ...e, ...part })
    }
    /** `e` with its tool put away, what that was set to noted for when it is taken in hand again on this visit. */
    const without = (e: Editing, { hand, step, link, c, own }: EditPage): Editing => {
      const next = { ...e, step, hand: null, marking: false, held: false, peek: null, elsewhere: false }
      if (!hand || !link || !c) return next
      const { settings } = link.step
      const had = { settings: own ? kept(c, settings) : settings, after: step }
      const noted = !hand.fix && link.step.version === c.data.version
      return { ...next, step: own ? hand.id : step, had: noted ? new Map(e.had).set(hand.kind, had) : e.had }
    }
    const putAway = (elsewhere = false) => {
      const { page } = latest.current
      const e = editingRef.current
      if (!e || !page?.hand) return false
      put({ ...without(e, page), elsewhere })
      return true
    }
    /** How often a tool was asked for: the last press counts, though one before it still waits for a stroke. */
    let asked = 0
    const take = (kind: string) => {
      const turn = ++asked
      const { page, kinds, who } = latest.current
      const [e, c] = [editingRef.current, kinds.get(kind)]
      if (!e || !page || !c || !holds(store.state, 'edit')) return
      const { doc, hand, own, link, file } = page
      if (hand?.kind === kind && !hand.fix && (!own || atOnce(c))) return
      if (isStoring(file)) {
        // The next tool takes the mask along, with the stroke just painted; one that cannot be stored keeps its tool.
        void stored(file).then((all) => {
          if (all && turn === asked && latest.current.page?.file === file) take(kind)
        })
        return
      }
      const tried =
        hand && !own && link ? { kind: hand.kind, version: link.step.version, settings: link.step.settings, after: page.step } : undefined
      const free = without(e, page)
      const next = handOf(doc, kinds, who, c, free.step, free.had, tried)
      const taken = { ...next, start: startOn(store.state, c, next.start, doc.shotId) }
      put({ ...free, focused: false, hand: taken, marking: maskIn(c, setOf(doc, who, taken)) !== null })
    }
    const goOn = (fresh: boolean) => {
      const { page } = latest.current
      if (fresh && page?.once && page.hand) take(page.hand.kind)
      else if (!page?.due) putAway()
    }
    const look = (step: string | null) => {
      const { page } = latest.current
      const e = editingRef.current
      if (e && page) put({ ...without(e, page), step })
    }
    /** The mask of the step `page` shows, or of the tool in hand there, as the project has it by now. */
    const maskNow = (page: EditPage): unknown => {
      const { who, kinds } = latest.current
      const p = readImage(store.state.doc.nodes[page.node])
      const step = p && withTool(p, page, kinds, who).steps.find((s) => s.id === page.link?.step.id)
      return step?.settings[toolIn(page.c)?.key ?? '']
    }
    /**
     * Waits, however long it takes, until the stroke let go is stored and the object clicked is found and stored, and the
     * project has them; whether `press`, which is to run with them, may go on. Without them it would pay for another part
     * than the one asked for, or for the whole picture.
     */
    const marksIn = async (page: EditPage, press: act.Press): Promise<boolean> => {
      const { file, node } = page
      const says = (why: string) => {
        if (press.holds()) act.tell({ message: `${why}，未运行` })
        return false
      }
      let waited = false
      while ((isStoring(file) || objectFound()) && store.state.online) {
        waited = true
        const [object] = await Promise.race([Promise.all([objectFound(), stored(file)]), press.cut.then(() => [])])
        // Another click looks for it anew.
        if (object === undefined || object === 'drawn' || objectFound()) continue
        return says(object === 'failed' ? '没有选中对象' : '选择对象已取消')
      }
      // One clicked while what looks for it is still being fetched is not in what would be paid for either.
      if (objectPending()) return says('没有选中对象')
      // One that could not be stored is stored anew. Where that fails again, the panel says why, with 重试.
      if (isUnstored(file)) await saveAll(false, [node])
      if (isUnstored(file) || !press.holds() || !(await act.written(store, [node], '运行'))) return false
      if (!waited) return true
      // An undo asked for meanwhile goes once the mask is saved, too.
      await Promise.race([store.settled(), press.cut])
      const mask = maskNow(page)
      return mask && mask === marks.current.get(file) ? press.holds() : says('参数刚有变化')
    }
    /** Runs step `step` of `page`, or the tool in hand it is of, as that step, at what was `shown` of it. */
    const start = async (page: EditPage, step: string, shown: ShownPlaces | undefined) => {
      const { who, kinds } = latest.current
      const read = (doc = store.state.doc) => readImage(doc.nodes[page.node])
      // What a tool is set to is no part of the picture yet, but it is what was pressed.
      const press = act.watchPress(store, '运行', (doc) => [act.runsWith(doc, page.node), read(doc)?.steps.find((s) => s.id === step)])
      try {
        if (!press.holds() || !(await marksIn(page, press))) return
        const { documentId, rev } = store.state
        const p = read()
        const put = p && !hasStep(p, step) && withTool(p, page, kinds, who).steps.find((s) => s.id === step)
        const version = page.c?.data.version
        const made =
          put && version !== undefined && put.version !== version
            ? { ...put, version, settings: await upToDate(page.node, step, { after: page.step, step: put }) }
            : put
        if (!press.holds()) return
        if (made && page.c) {
          const noMask = unmasked(page.c.data, made.settings, act.ownModel(store, page.p.recipe), store.state.backend)
          // What the tool needs was taken away while its press waited: there is no step to make.
          if (fieldBlocker(page.c.data, made.settings, noMask)) return
        }
        if (made) {
          const visit = page.due ? step : undefined
          const { rev: at, why } = await act.putStep(store, page.node, { after: page.step, step: made }, { rev, documentId }, visit)
          if (at >= 0) await store.received(documentId, at)
          if (!press.holds()) return
          if (why) return act.tell(why)
        }
        const now = read()
        const link = now && stepChain(now).find((l) => l.step.id === step)
        if (!link) return
        // The page goes on from a step whose result is there already (`stands`).
        if (link.fresh && page.c) {
          if (made) return
          const check = page.checks.checks.get(step)
          const same = sameResult(page.c, link.used, {
            settings: check?.settings ?? link.step.settings,
            models: store.state.backend,
            own: act.ownModel(store, page.p.recipe),
            check,
          })
          if (same !== undefined) return
        }
        // Left up to compare, the state before would stand over what the run makes.
        const hand = editingRef.current?.hand
        change({ held: false, ...(hand?.id === step && { hand: { ...hand, ran: true } }) })
        await act.runSteps(store, page.node, step, { again: true, shown })
      } finally {
        press.stop()
      }
    }
    return {
      take,
      look,
      fix() {
        const { page } = latest.current
        const step = page?.link?.step
        const e = editingRef.current
        if (!e || !page || !step) return
        if (page.hand) put(without(e, page))
        else
          put({ ...e, focused: false, hand: { kind: step.kind, id: step.id, start: step.settings, fix: true }, marking: true, peek: null })
      },
      mark: (marking) => change({ marking }),
      markWith(mode) {
        const { page, kinds } = latest.current
        if (!page || !holds(store.state, 'edit')) return
        if (!page.hand || toolIn(page.c)?.type !== 'mask') {
          const marks = toolsOf(page.doc, kinds).filter((c) => toolIn(c)?.type === 'mask')
          const c = marks.find((c) => kindName(c) === markedWith.current) ?? marks[0]
          if (!c) return
          take(kindName(c))
        }
        chooseMaskMode(mode, mode === 'object' ? taskBlocker(OBJECT_TASK, store.state.backend, holds(store.state, 'admin')) : undefined)
        change({ marking: true, held: false })
      },
      compare(from) {
        const held = !editingRef.current?.held
        change({ held })
        return (at = Infinity) => held && at - from >= CLICK_MS && change({ held: false })
      },
      peek: (peek) => editingRef.current?.peek !== peek && change({ peek }),
      async run(shown) {
        const { page } = latest.current
        const step = page?.link?.step.id
        if (!page || step === undefined || !holds(store.state, 'run') || pressed.has(step) || pressed.has(null)) return
        pressed.add(step)
        if (page.due) setDue({ step, since: 'start' })
        try {
          await start(page, step, shown)
        } finally {
          pressed.delete(step)
          setDue((due) => (due?.since === 'start' ? null : due))
        }
      },
      async update(shown) {
        const { page } = latest.current
        if (!page || !holds(store.state, 'run') || pressed.size) return
        pressed.add(null)
        const press = act.watchPress(store, '运行', (doc) => [act.runsWith(doc, page.node)])
        try {
          if (press.holds() && (await marksIn(page, press))) await act.runSteps(store, page.node, undefined, { shown })
        } finally {
          press.stop()
          pressed.delete(null)
        }
      },
      wait(due) {
        const step = latest.current.page?.link?.step.id
        setDue(due && step !== undefined ? { step, since: 'fetch' } : null)
      },
      hold({ step, after }) {
        const [e, c] = [editingRef.current, latest.current.kinds.get(step.kind)]
        if (!e || !c) return
        const had = hands.current.get(step.id)
        const { ran: _, ...hand } = had && !had.fix ? had : { kind: step.kind, id: step.id, start: c.data.defaults }
        const marking = e.marking || maskIn(c, step.settings) !== null
        put({ ...e, step: after, hand, marking, held: false, peek: null, elsewhere: false })
      },
      goOn,
      stands() {
        const { page } = latest.current
        if (!page?.hand || !page.link) return
        const { hand, link, run } = page
        if (!link.fresh && pressed.has(hand.id)) return
        // The run under way may be of a press in another window: its end goes on from here.
        if (!link.fresh && isBusy(run)) change({ hand: { ...hand, ran: true } })
        else goOn(link.fresh)
      },
      putAway,
    }
  }, [store, editingRef, setEditing])

  useEffect(() => {
    if (lost) acts.putAway(true)
  }, [lost, acts])

  // Before the page is drawn, so nothing shows a tool that is empty, or a result to mark on, in between.
  const back = doc && stood ? broughtBack(doc, who, stood.hand, ours.current) : undefined
  useLayoutEffect(() => {
    if (back) acts.hold(back)
  }, [back, acts])
  const stands = own && place?.hand && !place.hand.fix && c && !atOnce(c) ? place.hand.id : undefined
  useLayoutEffect(() => {
    if (stands !== undefined) acts.stands()
  }, [stands, acts])

  // Told by the store, not by what React draws: a quick run may begin and end between two of its renders.
  useEffect(() => {
    if (!id) return
    let was = isBusy(store.state.runs.get(id))
    return store.subscribe(() => {
      const busy = isBusy(store.state.runs.get(id))
      const { page } = latest.current
      const p = readImage(store.state.doc.nodes[id])
      // Undone meanwhile, it is a tool to run again, whose button brings back what the run made.
      if (was && !busy && page?.hand?.ran && page.c && !atOnce(page.c) && p && hasStep(p, page.hand.id)) {
        const { id } = page.hand
        acts.goOn(stepChain(p).some((l) => l.step.id === id && l.fresh))
      }
      was = busy
    })
  }, [store, id, acts])

  // The same objects until one of them changes, as the canvas lays its pictures out anew for another here, too.
  const results = useMemo((): readonly Frame[] => (step === null ? (doc?.results ?? []) : resultsOf(link?.output)), [doc, step, link])

  if (!editing || !doc || !place || !p) {
    latest.current = { page: null, who, kinds }
    return null
  }
  const { hand } = place
  const shown = hand && !own ? links.find((l) => l.step.id === place.step) : link
  const peek = editing.peek === null ? undefined : results.find((r) => r.asset === editing.peek)
  // The panel calls this only once the selection and settings are stored and checked. The first check is of the
  // draft; the next is of the step, as for any later change. Never promote the draft an undo brought back.
  const preview =
    edit && c && current && link.step.on && link.input && !link.fresh && (own || edit.visit) && !fieldBlocker(c.data, link.step.settings)
      ? () => {
          if (maskEdit.current !== edit || !edit.current() || store.state.doc.nodes[id] !== node || edit.sent) return
          if (!own) {
            const { visit } = edit
            if (!visit || draftOf(doc, who)?.step.id !== link.step.id) return
            delete edit.visit
            changeStep(store, id, link.step.id, {}, { version: c.data.version, on: true, visit })
            endVisit(store, visit)
          } else {
            edit.sent = { step: link.step, input: link.input }
            void act.runSteps(store, id, link.step.id, { free: true }).catch(act.failed)
          }
        }
      : undefined
  // A result from an older colour or selection is not a preview of this one, even with the brush put away.
  const stale = masked && own && link?.step.on && !link.fresh
  const comparable = !stale && !!shown?.in && (!!shown.used || !own)
  const held = editing.held && comparable
  const painted =
    masked && own && link?.fresh && link.used && link.in && link.used.width === link.in.width && link.used.height === link.in.height
  // Held up to compare, a tool that has made nothing yet leaves the state it works on to be held against the one before.
  const look: EditLook = {
    step: held && !own ? place.step : step,
    held,
    inHand: !!stale || (hand !== null && !painted && (own || !held)),
    ...(peek ? { peek } : {}),
  }
  const at = pageOf(doc, place, kinds, isBusy(run) || since === 'start')
  const page: EditPage = {
    ...place,
    node: id,
    doc,
    p,
    at,
    look,
    link,
    c,
    own,
    instant,
    ...(preview && { preview }),
    once,
    due: since === 'mark' || since === 'fetch',
    starting: since === 'start',
    elsewhere: editing.elsewhere === true,
    comparable,
    held: heldName(p, look, kinds),
    checks,
    run,
    making: held || peek ? undefined : runMaking(run, at.card),
    set,
    file,
    do: acts,
  }
  latest.current = { page, who, kinds }
  if (hand && toolIn(c)?.type === 'mask') markedWith.current = hand.kind
  return page
}
