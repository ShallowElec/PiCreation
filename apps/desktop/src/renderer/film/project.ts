import { equal, type NodeRecord, type ProjectDocument } from '@picreation/core'
import {
  activeCut,
  activeEpisode,
  emptyEpisode,
  filmId,
  filmPlace,
  filmRecords,
  openFilm,
  readFilm,
  replaceEpisode,
  type Episode,
  type JoinedShot,
  type OpenFilm,
} from '@picreation/kernel/shared/film'
import type { FilmType } from '@picreation/kernel/shared/nodeTypes'
import type { Worded } from '@picreation/kernel/shared/reason'
import { filmChange } from '@picreation/kernel/shared/reviews'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { joinsFollowed } from '@picreation/kernel/shared/shots'
import { placeAfter, stepsOf, type Step } from '@picreation/kernel/shared/steps'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { wordsOf } from '../../shared/failure'
import { cardOf, commandFor, commandOf, partsOf, stepsIn, withParts } from '../actions/cards'
import { explain, isOutdated } from '../actions/refusal'
import { api, randomId } from '../bridge'
import { isReloading } from '../reload'
import { browserStorage } from '../state/persistence'
import { drafterOf, holds, personOf, projectKey, wroteLast, type State, type Store } from '../store'
import { toast } from '../toast'
import { changed, dropFiles, letGo, lostSoFar, register } from '../unsaved'
import { keepCaret } from './caret'
import { bringUpToDate, canGo, isTyping, join, lay, madeOn, olderIn, paramsOf, settle, shownIn, withRecords } from './edits'
import type { Asked, Edit, Held, Nodes, Write } from './edits'
import { clashName, recordName, takeTheirs, writtenIn } from './names'

/** How long typing waits for the next key, and at most, before it is saved, in ms. */
const [PAUSE, LONGEST_PAUSE] = [350, 2000]
/** How long a save that failed waits to be tried again, at first and at most, in ms: each time twice as long. */
const [RETRY, LONGEST_RETRY] = [1000, 60_000]
const afterTries = (failed: number) => Date.now() + Math.min(RETRY * 2 ** failed, LONGEST_RETRY)
/** How long the toast that offers what was given up shows, in ms. */
const GIVEN_UP_MS = 10_000
const HANDOVER_FAILED = '浏览器无法暂存改动，仅在此页保留。请勿刷新，切回原账号保存'

/** Lets go of an edit of something someone deleted, which a toast says; its `words` the person can still copy. */
function letGoOf(deleted: '卡片' | '步骤', words: readonly string[]): void {
  letGo()
  if (words.length) toast(`${deleted}已删除，未保存的文字可在详情中复制`, GIVEN_UP_MS, undefined, words.join('\n\n'))
  else toast(`${deleted}已删除，未保存的改动已丢弃`)
}

/** Nothing was heard of the project, or what it says keeps it from saving. */
type Trouble = 'offline' | Worded

const troubleOf = (error: unknown): Trouble => {
  if (!(error instanceof KernelError)) return 'offline'
  const why = wordsOf(error)
  return { ...why, message: `保存失败：${why.message}` }
}

interface Work {
  /** The project's film with the edits not saved yet made on it, and what this page has open. */
  film: OpenFilm
  /** The records it was read from, so what an edit of it was made on is known. */
  nodes: Nodes
  /** The project with those, for what a shot shows and how long it is. */
  doc: ProjectDocument
  status: 'saved' | 'saving' | 'offline' | 'failed' | 'conflict'
  error: string
  /** What the system said of it, behind 「详情」. */
  detail?: string | undefined
  /** Where someone else changed the same as an edit that waits: the person is to say what stands there. */
  asked: readonly Asked[]
  /** The records that take no edit, as the page cannot read them. */
  closed: ReadonlySet<string>
}

/** The names of records in a message, the first few of many; a card is named once for all its parts. */
function listed(nodes: Nodes, ids: readonly string[]): string {
  const names = [...new Set(ids.map((id) => recordName(nodes, id)))]
  return names.slice(0, 3).join('、') + (names.length > 3 ? `等 ${names.length} 项` : '')
}

/** Whether two sessions are of one project: its kernel names it by a folder, or a server's by its owner and its name. */
const sameProject = (a: State['project'], b: State['project']) =>
  a.dir || b.dir ? a.dir === b.dir : a.owner === b.owner && a.name === b.name

/** Under which name a window keeps what waits: it stays the person's who made it, as another may sign in here next. */
const keptUnder = (state: State) => projectKey(`unsaved:${personOf(state)}`, state)

/** What a person sets on a card: the params that are others now, and what stood in their place as they began. */
export interface CardChange {
  id: string
  params: Record<string, unknown>
  was?: Record<string, unknown> | undefined
}

/** What waits as a page keeps it for the next one, and by which kernel those on their way were sent. */
interface Kept {
  documentId: string
  edits: (Omit<Edit, 'writes' | 'met' | 'clashes'> & { writes: [string, Write][] })[]
}

/** How an edit is made, but for the records it writes. A visit has it wait for the next key, as typing does. */
type How = Pick<Edit, 'joined' | 'visit' | 'set' | 'older' | 'yields'>

/** A record an edit made `mine` of `on`, which the page showed then. */
interface Made {
  id: string
  on: Held
  mine: Held
}

/**
 * The page's one writer of the film, script and shots among it, and of what people set on cards, which outlives the
 * page's parts. What a person does shows at once and is kept as a change (`edits.ts`): it is made on whatever the
 * project holds by now, and saved as such. So nothing others do, no lost answer and no kernel that starts again is a
 * reason to refuse it. Only where someone else changed the same, that part of it waits for the person.
 */
class Writer {
  private readonly store: Store
  private readonly listeners = new Set<() => void>()
  private views = 0
  private unregister?: () => void
  /** What is not known to be in the project, the oldest first. */
  private readonly edits: Edit[] = []
  /** A handover can fail even when the browser allows reads. Only the original person may resume these edits. */
  private readonly parked = new Map<string, string>()
  /** The records those write, with them made on them. */
  private over: ReadonlyMap<string, Held> = new Map()
  /** The cards that show edits, and of each such node the one the project has in its place. */
  private shown: readonly string[] = []
  private readonly told = new WeakMap<NodeRecord, NodeRecord>()
  /** The page's copy of the project as far as it is taken in: not while text is being composed, which it would tear apart. */
  private seen: State
  /** The nodes it held before those, which still name a card just deleted. */
  before: Nodes = {}
  private value?: Work
  private composition?: { field: Node; ended?: true }
  /** Has the answer to a save taken in, which waits for text that is being composed. */
  private goOn?: () => void
  /** Even the same person signing back in must not inherit an earlier sender or its retry timer. */
  private login = 0
  private saving?: Promise<void>
  private timer?: ReturnType<typeof setTimeout>
  /** How often in a row nothing could be saved, and why. */
  private failed = 0
  private trouble?: Trouble
  /** Why the last edit was not taken. */
  private refused = ''

  constructor(store: Store) {
    this.store = store
    this.seen = store.state
    store.subscribe(this.sync)
  }

  private readonly startComposition = ({ target }: CompositionEvent) => {
    this.composition = { field: target as Node }
  }

  private readonly endComposition = () => {
    const { composition } = this
    if (!composition) return
    composition.ended = true
    // What was composed can come after this event.
    setTimeout(() => this.composition === composition && this.composed())
  }

  /** A closed view can still have edits to flush, including ones waiting for the connection. */
  private trackUnsaved() {
    if (this.views || this.edits.length || this.parked.size) {
      this.unregister ??= register({
        left: this.left,
        save: this.flush,
        keep: this.keep,
        beforeReload: () => (this.parked.size ? HANDOVER_FAILED : undefined),
        words: this.words,
        hasFailed: () => !['saved', 'saving'].includes(this.snapshot().status),
      })
    } else if (this.unregister) {
      clearTimeout(this.timer)
      this.unregister()
      delete this.unregister
    }
  }

  /** The page and its mounted views share one pair of listeners. Waiting for a save needs neither. */
  attach() {
    const page = window
    if (++this.views === 1) {
      page.addEventListener('compositionstart', this.startComposition)
      page.addEventListener('compositionend', this.endComposition)
      this.trackUnsaved()
    }
    return () => {
      if (--this.views === 0) {
        page.removeEventListener('compositionstart', this.startComposition)
        page.removeEventListener('compositionend', this.endComposition)
        this.trackUnsaved()
      }
      if (this.composition && (!this.views || !this.composing)) this.composed()
    }
  }

  listen(notify: () => void) {
    this.listeners.add(notify)
    this.keepOpen()
    return () => void this.listeners.delete(notify)
  }

  subscribe = (notify: () => void) => {
    const detach = this.attach()
    const stop = this.listen(notify)
    return () => {
      stop()
      detach()
    }
  }

  snapshot = (): Work => (this.value ??= this.read())

  private read(): Work {
    const { doc, opened, online } = this.seen
    const laid = withRecords(doc.nodes, this.over) as ProjectDocument['nodes']
    const followed = joinsFollowed({ ...doc, nodes: laid }, Date.now())
    const nodes = followed.length ? { ...laid, ...Object.fromEntries(followed.map((node) => [node.id, node])) } : laid
    const { film, unreadable } = readFilm(nodes)
    const asked = this.edits.flatMap(({ clashes }) => clashes ?? [])
    const status = asked.length ? 'conflict' : !this.edits.length ? 'saved' : !online ? 'offline' : this.waiting()
    const why = status === 'failed' && typeof this.trouble === 'object' ? this.trouble : undefined
    const says = {
      conflict: () => (asked.length > 1 ? `${asked.length} 处两边都改了` : `${clashName(nodes, asked[0]!)} 两边都改了`),
      offline: () => '未连接，改动已保留',
      failed: () => why?.message ?? '保存失败，请重试',
      saving: () => '',
      saved: () => '',
    }
    return {
      film: openFilm(film, opened),
      nodes,
      doc: { ...doc, nodes },
      status,
      error: says[status]() || this.refused || (unreadable.length ? `无法读取${listed(nodes, unreadable)}` : ''),
      detail: why?.detail,
      asked,
      closed: new Set(unreadable),
    }
  }

  /** What saving is at while the page is connected. */
  private waiting() {
    if (this.trouble === 'offline') return 'offline'
    return this.trouble || this.edits.some((edit) => edit.refused !== undefined) ? 'failed' : 'saving'
  }

  private publish() {
    this.trackUnsaved()
    this.show()
    delete this.value
    keepCaret(() => {
      for (const notify of [...this.listeners]) notify()
      changed()
    })
    this.keepOpen()
  }

  /**
   * Someone's undo can take away what is open. The first is what is open from then on, so that bringing the other back
   * does not turn the page under the person's hands.
   */
  private keepOpen() {
    if (!this.listeners.size) return
    const { opened } = this.seen
    const { id, activeCut } = activeEpisode(this.snapshot().film)
    if ((opened.episode ?? id) !== id || (opened.cuts[id] ?? activeCut) !== activeCut) this.turnTo(id, activeCut)
  }

  private turnTo(episode: string, cut?: string) {
    this.store.set({ opened: { episode, cuts: { ...this.store.state.opened.cuts, ...(cut !== undefined && { [episode]: cut }) } } })
  }

  /** Goes on with what the page's copy of the project holds by now. */
  private readonly sync = () => {
    if (this.composition && personOf(this.store.state) === personOf(this.seen)) {
      if (!this.composing) return this.composed()
      this.show()
    } else this.takeIn()
    if (this.edits.length > 0) void this.save()
  }

  private takeIn() {
    const [before, now] = [this.seen, this.store.state]
    const signedIn = personOf(now) !== personOf(before)
    if (signedIn) {
      this.login++
      clearTimeout(this.timer)
      delete this.saving
      delete this.composition
      this.goOn?.()
      delete this.goOn
      this.refused = ''
      if (this.edits.length) {
        const key = keptUnder(before)
        const data = this.serialized()
        try {
          sessionStorage.setItem(key, data)
        } catch {
          this.parked.set(key, data)
          toast(HANDOVER_FAILED, GIVEN_UP_MS)
        }
        this.edits.length = 0
        letGo()
      }
    }
    this.seen = now
    if (signedIn) this.before = {}
    else if (now.doc !== before.doc) this.before = before.doc.nodes
    const anew = now.documentId !== before.documentId || signedIn
    if (anew && !sameProject(now.project, before.project) && dropFiles() + this.edits.length > 0) {
      this.edits.length = 0
      letGo()
      toast('项目已切换，未保存的改动已丢弃')
    }
    if (anew) {
      // What was wrong was with the kernel before, or with what someone else did here.
      delete this.trouble
      for (const { flight } of this.edits) if (flight) flight.over = true
    }
    if (anew || (now.online && !before.online)) this.hurry()
    if (anew || now.doc !== before.doc) {
      this.lay()
      this.publish()
    } else if (now.opened !== before.opened || now.online !== before.online) this.publish()
    if (signedIn) this.resume()
  }

  private lay() {
    this.dropDeleted()
    this.over = lay(this.edits, this.records(), this.seen.rev)
  }

  /**
   * Card `id` as the project has it, as far as that is taken in, or as it came in since: a text the kernel makes while one
   * is being composed takes the words written on it all the same.
   */
  private card(id: string): NodeRecord | undefined {
    const node = this.seen.doc.nodes[id] ?? this.store.state.doc.nodes[id]
    return node && (this.told.get(node) ?? node)
  }

  /** The page's copy of the project without the edits its cards show. */
  saved(): ProjectDocument {
    const { doc } = this.store.state
    const nodes = { ...doc.nodes }
    for (const id of this.shown) if (nodes[id]) nodes[id] = this.told.get(nodes[id]) ?? nodes[id]
    return { ...doc, nodes }
  }

  /** What the project has, with the parts of the cards that edits write as records of their own. */
  private records(): Nodes {
    const { nodes } = this.seen.doc
    const cards = new Set(this.edits.flatMap(({ writes }) => [...writes.keys()].flatMap((id) => cardOf(id) ?? [])))
    const who = drafterOf(this.seen)
    const parts = [...cards].flatMap((id) => Object.entries(partsOf(id, this.card(id)?.params ?? {}, who)))
    return parts.length ? { ...nodes, ...Object.fromEntries(parts.map(([id, params]) => [id, { params }])) } : nodes
  }

  /** The record `id` with the edits made on it. */
  private now(id: string): Held {
    const card = cardOf(id)
    if (!card) return paramsOf(this.snapshot().nodes, id)
    return this.over.get(id) ?? partsOf(card, this.card(card)?.params ?? {}, drafterOf(this.seen))[id]
  }

  /** Lets go of what waits of cards that are gone, which a toast says; its words the person can still copy. */
  private dropDeleted() {
    const words: string[] = []
    let isLost = false
    for (const { flight, writes } of this.edits)
      for (const [id, { base, mine }] of writes) {
        const card = cardOf(id)
        if (!card || this.card(card)) continue
        writes.delete(id)
        if (flight?.stored || equal(base, mine)) continue
        isLost = true
        words.push(...writtenIn(this.before, id, base, mine))
      }
    if (isLost) letGoOf('卡片', words)
  }

  /** Has the cards show the edits made on them, which all of the page reads from its copy of the project. */
  private show() {
    const { doc } = this.store.state
    const made = Map.groupBy(this.over.keys(), (id) => cardOf(id) ?? '')
    made.delete('')
    const nodes = { ...doc.nodes }
    for (const id of new Set([...this.shown, ...made.keys()])) {
      const node = nodes[id]
      if (!node) continue
      const told = this.told.get(node) ?? node
      const parts = (made.get(id) ?? []).map((part) => this.over.get(part))
      const params = withParts(told.params, parts, drafterOf(this.seen)) as NodeRecord['params']
      if (equal(params, told.params)) nodes[id] = told
      else if (told === node || !equal(params, node.params)) {
        nodes[id] = { ...told, params }
        this.told.set(nodes[id], told)
      }
    }
    this.shown = [...made.keys()]
    if (Object.keys(nodes).every((id) => nodes[id] === doc.nodes[id])) return
    const shows = { ...doc, nodes }
    // It came from here, so nothing in it is to be taken in.
    if (this.seen === this.store.state) this.seen = { ...this.seen, doc: shows }
    this.store.set({ doc: shows })
  }

  /** Whether text is being composed. A field that left the page meanwhile says no end to it. */
  private get composing(): boolean {
    return !!this.composition?.field.isConnected
  }

  private composed() {
    delete this.composition
    // An answer that waited is taken in ahead of what others wrote: it tells what that was made of.
    if (this.goOn) this.goOn()
    else {
      this.lay()
      this.publish()
      this.sync()
    }
  }

  /** Resolves once no text is being composed. */
  private async uncomposed(login: number): Promise<void> {
    while (login === this.login && this.composing)
      await new Promise<void>((goOn) => {
        this.goOn = goOn
        setTimeout(goOn, PAUSE)
      })
    if (login === this.login) delete this.goOn
  }

  /** Has everything that waits go now. */
  private hurry() {
    this.failed = 0
    for (const edit of this.edits) {
      edit.due = 0
      if (edit.refused) edit.refused = 0
    }
  }

  /**
   * Takes an edit: the film made of the one `from` shows, or what to make of the film as it is now. What it opens, anyone
   * may; what it changes needs `edit`. Resolves with whether it was taken: then it shows, and is saved as soon as it can be.
   */
  change = async (next: OpenFilm | ((film: OpenFilm) => OpenFilm), from = this.snapshot(), how?: How): Promise<boolean> => {
    if (typeof next === 'function') return this.change(next(this.snapshot().film), undefined, how)
    const { put, remove } = filmChange(from.doc, from.film, next, this.seen.backend, Date.now())
    const records = [...put, ...remove.map((id) => ({ id, params: undefined }))]
    const made = records.map(({ id, params }) => ({ id, on: shownIn(from.nodes, id, params), mine: params }))
    if (made.length && !this.take(made, how)) return false
    const { id, activeCut } = activeEpisode(next)
    if (id !== from.film.activeEpisode || activeCut !== from.film.episodes.find((e) => e.id === id)?.activeCut) this.turnTo(id, activeCut)
    return true
  }

  /** Takes what `edit` makes of the episode open now, and of the shots it makes one; whatever that refuses, it throws. */
  changeEpisode = (
    edit: (doc: ProjectDocument, episode: Episode) => { episode: Episode; joined?: JoinedShot[]; separate?: boolean },
  ): Promise<boolean> => {
    const now = this.snapshot()
    const { episode, joined, separate } = edit(now.doc, activeEpisode(now.film))
    // A finished gesture is a whole visit, even when several of them are waiting for a connection.
    const visit = separate ? randomId() : undefined
    const taken = this.change(replaceEpisode(now.film, episode), now, { joined, visit })
    if (visit) this.endVisit(visit)
    return taken
  }

  /** Takes what people set on cards, each part one command saves as an edit of its own. */
  changeCards = (changes: readonly CardChange[], how?: How): boolean => {
    const { nodes } = this.store.state.doc
    const who = drafterOf(this.store.state)
    const made = changes.flatMap(({ id, params, was }): Made[] => {
      const now = { ...nodes[id]?.params, ...was }
      const [on, mine] = [partsOf(id, now, who), partsOf(id, { ...now, ...params }, who)]
      return Object.keys(mine).flatMap((part) => (equal(on[part], mine[part]) ? [] : [{ id: part, on: on[part], mine: mine[part] }]))
    })
    if (!made.length || this.take(made, how)) return true
    // Written while they still might, as with the right taken away under their hands.
    const words = made.flatMap(({ id, on, mine }) => writtenIn(nodes, id, on, mine))
    toast('仅查看，未保存的改动已丢弃', GIVEN_UP_MS, undefined, words.join('\n\n') || undefined)
    return false
  }

  /** Ends `visit` of a field: what was typed there goes now. */
  endVisit(visit: string): void {
    for (const edit of this.edits) if (edit.visit === visit) edit.due = Math.min(edit.due, Date.now())
    void this.save()
  }

  /** Takes the records an edit made; whether it may. */
  private take(made: readonly Made[], { joined, ...how }: How = {}): boolean {
    const { nodes, closed } = this.snapshot()
    if (!holds(this.store.state, 'edit') || made.some(({ id }) => closed.has(id))) return false
    this.refused = ''
    const writes: Edit['writes'] = new Map()
    for (const { id, on, mine: params } of made) {
      const place = filmPlace(id)
      const issues = params && place && filmRecords[place.type].safeParse(params).error?.issues
      if (issues) {
        this.refused = issues[0]?.message ?? '请检查影片设置'
        this.publish()
        return false
      }
      // What came in since the page showed `on` stays. A field of a card is written in for long, so there others can have
      // changed the same meanwhile, which the person is asked about.
      const base = place ? shownIn(nodes, id, params) : on
      writes.set(id, { base, mine: place ? madeOn(id, on, params, base) : params, was: base })
    }
    const now = Date.now()
    for (const [command, all] of Map.groupBy(writes, ([id]) => commandFor(id))) {
      const edit: Edit = { writes: new Map(all), due: now, ...how, ...(command === 'film' && joined?.length && { joined }) }
      if (how.visit || (command === 'film' && isTyping(edit))) Object.assign(edit, { since: now, due: now + PAUSE })
      const last = join(this.edits, edit)
      if (last) last.due = last.since === undefined ? now : Math.min(edit.due, last.since + LONGEST_PAUSE)
      else this.edits.push(edit)
    }
    this.lay()
    // A key can end a question, which lets the others' words in: not under text that is being composed.
    if (this.composing) this.over = new Map([...this.over, ...[...writes].map(([id, { mine }]) => [id, mine] as const)])
    this.publish()
    void this.save()
    return true
  }

  /** Saves what waits; whether the project has every edit by then. */
  flush = async (): Promise<boolean> => {
    const { project } = this.seen
    const lost = lostSoFar()
    this.refused = ''
    this.hurry()
    // Whoever asks for this has left the field, which ends what was being composed there.
    if (this.composition?.ended) this.composed()
    await this.save()
    return this.edits.length === 0 && lostSoFar() === lost && sameProject(project, this.seen.project)
  }

  /** What waits and why, as a message says it. */
  private readonly left = (): string | undefined => this.why(this.edits.flatMap(({ writes }) => [...writes.keys()]))

  private why(ids: readonly string[]): string | undefined {
    if (!ids.length) return undefined
    const { nodes, asked } = this.snapshot()
    const isAsked = asked.some(({ id }) => ids.includes(id))
    const why = { offline: '未连接', failed: '保存失败', saving: '正在保存' }[this.seen.online ? this.waiting() : 'offline']
    return `${listed(nodes, ids)}：${isAsked ? '两边都改了' : why}`
  }

  /**
   * The same of cards `ids` alone, and of those with a line into them by now, whose words a run of them takes; `withFilm`
   * also of the shots and the settings, which cards are made with (`goesByFilm`).
   */
  leftOf = (ids: readonly string[], withFilm = false): string | undefined => {
    if (!this.edits.length) return undefined
    const feeds = Object.values(this.store.state.doc.edges).flatMap(({ from, to }) => (ids.includes(to.node) ? [from.node] : []))
    const read = new Set([...ids, ...feeds])
    const isRead = (id: string) => read.has(cardOf(id) ?? '') || (withFilm && MADE_WITH.has(filmPlace(id)?.type))
    return this.why(this.edits.flatMap(({ writes }) => [...writes.keys()].filter(isRead)))
  }

  /** What of step `step` of card `id` waits for its plugin to bring the rest up to date (`Edit.older`). */
  setSince = (id: string, step: string): Step['settings'] =>
    Object.assign({}, ...this.edits.map(({ writes, older }) => writes.has(`${id}#steps`) && older?.[step]?.settings)) as Step['settings']

  private readonly words = (): string[] => {
    const { nodes } = this.snapshot()
    const bases = new Map<string, Held>()
    for (const [id, { base }] of this.edits.flatMap(({ writes }) => [...writes])) if (!bases.has(id)) bases.set(id, base)
    return [...bases].flatMap(([id, base]) => writtenIn(nodes, id, base, this.now(id)))
  }

  private serialized(): string {
    const edits = this.edits.map(({ writes, met: _met, clashes: _clashes, ...edit }) => ({ ...edit, writes: [...writes] }))
    const kept: Kept = { documentId: this.seen.documentId, edits }
    return JSON.stringify(kept)
  }

  private readonly keep = () => {
    for (const [key, data] of this.parked) {
      sessionStorage.setItem(key, data)
      this.parked.delete(key)
    }
    if (this.edits.length) sessionStorage.setItem(keptUnder(this.seen), this.serialized())
    this.trackUnsaved()
  }

  /** Goes on with what was kept of the person signed in, by the page before this one or as another signed in here. */
  resume() {
    const key = keptUnder(this.seen)
    const parked = this.parked.get(key)
    const visit = parked === undefined ? browserStorage('sessionStorage') : undefined
    const kept = JSON.parse(parked ?? visit?.getItem(key) ?? 'null') as Kept | null
    if (!kept) return
    visit?.removeItem(key)
    this.parked.delete(key)
    for (const { writes, ...edit } of kept.edits) {
      if (edit.flight && kept.documentId !== this.seen.documentId) edit.flight.over = true
      this.edits.push({ ...edit, writes: new Map(writes) })
    }
    this.hurry()
    this.lay()
    this.publish()
    void this.save()
  }

  private save(): Promise<void> {
    return (this.saving ??= this.send())
  }

  /** The edit to send now: the oldest that can go, once one of them is due. */
  private next(): Edit | undefined {
    if (!this.store.state.online || isReloading() || this.edits.some(({ flight }) => flight?.stored)) return
    const now = Date.now()
    // One sent before has nothing of what is being composed.
    const ready = this.ready().filter((edit) => (edit.flight || !this.composing) && (!edit.refused || edit.due <= now))
    return ready.some(({ due }) => due <= now) ? ready[0] : undefined
  }

  /** The edits with something to save, but those that write a record one that was refused writes: they have its change too. */
  private ready(): Edit[] {
    const held = new Set<string>()
    return this.edits.filter((edit) => {
      const ids = [...edit.writes.keys()]
      const waits = ids.some((id) => held.has(id))
      if (waits || edit.refused !== undefined) for (const id of ids) held.add(id)
      return !waits && canGo(edit)
    })
  }

  /** Sends what is due, one edit after another. Whatever is due only later, or could not be saved, goes by itself then. */
  private async send(): Promise<void> {
    const login = this.login
    clearTimeout(this.timer)
    // This ends, and clears `saving`, in the very step that finds nothing to send: an edit made after it starts anew.
    await Promise.resolve()
    try {
      while (login === this.login) {
        const edit = this.next()
        if (!edit) break
        const older = edit.flight ? undefined : olderIn(edit)
        await (older ? this.askPlugin(edit, older, login) : this.sendOne(edit, login))
      }
    } finally {
      if (login === this.login) {
        delete this.saving
        const due = Math.min(...this.ready().map((edit) => edit.due))
        const wait = due - Date.now()
        // What is due and cannot go yet, as while text is being composed, is looked at again.
        if (this.store.state.online && due < Infinity) this.timer = setTimeout(this.sync, wait > 0 ? wait : PAUSE)
      }
    }
  }

  /** Has everything wait, longer each time in a row that nothing got through, and says why. */
  private putOff(trouble?: Trouble) {
    const due = afterTries(this.failed++)
    for (const edit of this.edits) edit.due = due
    if (trouble) this.trouble = trouble
  }

  /** Has `edit` alone wait, and what else is of its records. */
  private putBack(edit: Edit) {
    edit.due = afterTries(edit.refused ?? 0)
    edit.refused = (edit.refused ?? 0) + 1
  }

  /** Lets go of `edit` of a card, as trying again would end the same: the person can still copy its words. */
  private drop(edit: Edit, { message, detail }: Worded) {
    this.edits.splice(this.edits.indexOf(edit), 1)
    letGo()
    const words = [...edit.writes].flatMap(([id, { base, mine }]) => writtenIn(this.seen.doc.nodes, id, base, mine))
    if (edit.writes.size) toast(message, GIVEN_UP_MS, undefined, [...words, ...(detail ? [detail] : [])].join('\n\n') || undefined)
  }

  /**
   * Has `step`, of which `edit` sets something, brought up to date by its plugin first, as the settings are those of its
   * version by now. `had` is what the step was set to before.
   */
  private async askPlugin(edit: Edit, { id, step, had }: NonNullable<ReturnType<typeof olderIn>>, login: number): Promise<void> {
    const { documentId } = this.seen
    const card = cardOf(id)!
    const steps = stepsIn(this.card(card)?.params)
    const all = stepsIn(this.now(id))
    const after =
      stepsOf({
        steps: all.slice(
          0,
          all.findIndex((s) => s.id === step.id),
        ),
      }).at(-1)?.id ?? null
    // The project has no such step: it is what the person's tool is set to, or is still to be one.
    const tool = stepsOf({ steps }).some((s) => s.id === step.id) ? undefined : { after, step: { ...step, settings: had } }
    const checks = await api.checkSteps(card, tool && { tool }).catch((error: unknown) => {
      console.warn('[film] no answer to a check:', error)
      return troubleOf(error)
    })
    await this.uncomposed(login)
    if (login !== this.login) return
    if (this.seen.documentId === documentId && this.edits.includes(edit)) {
      const check = Array.isArray(checks) ? checks.find((one) => one.id === step.id) : undefined
      if (check?.settings) bringUpToDate(this.edits, id, step.id, check.settings as Step['settings'])
      else if (!Array.isArray(checks)) this.putOff(checks)
      else if (!check || check.cause === 'starting') this.putBack(edit)
      else this.drop(edit, { message: check.blocker ?? '插件没有更新这一步的设置', detail: check.detail })
    }
    this.takeIn()
    this.lay()
    this.publish()
  }

  private async sendOne(edit: Edit, login: number): Promise<void> {
    const { documentId, rev } = this.seen
    const again = edit.flight !== undefined
    const flight = (edit.flight ??= { id: randomId(), baseRev: rev })
    if (!again) for (const write of edit.writes.values()) write.sent = write.next
    const request = { ...commandOf(edit.goes!), id: flight.id, baseRev: flight.baseRev, documentId }
    const answer = await this.store.noteSending(
      api.execute({ ...request, ...(edit.visit && { visit: edit.visit }) }).catch((error: unknown) => {
        // Refused before any command ran, as a recipe is whose file the project does not have.
        if (error instanceof KernelError && error.code === 'invalid')
          return { ok: false, code: 'failed', ...wordsOf(error), rev: -1 } as const
        console.warn('[film] no answer to a save:', error)
        return { ok: false, code: 'lost', rev: -1, why: troubleOf(error) } as const
      }),
    )
    // Nobody remembers what came of it any more: the document tells, once the page has it as it is by now.
    if (login !== this.login) return
    const isOver = !answer.ok && answer.code === 'forgotten' && (await this.store.received(documentId, answer.rev))
    // What the answer tells can change the text, which would tear apart what is being composed in it.
    await this.uncomposed(login)
    if (login !== this.login) return
    if (answer.ok) {
      this.failed = 0
      delete this.trouble
      if (this.seen.documentId === documentId) Object.assign(flight, { rev: answer.rev, stored: true })
    } else if (answer.rev >= 0 && isOutdated(answer, flight.baseRev)) {
      // Nothing of it was ever done, and the project is ahead of what it was made on: the step a tool stood after may be gone.
      delete edit.flight
    } else if (answer.code === 'forgotten') {
      if (isOver) flight.over = true
    } else if (answer.code === 'lost' || answer.code === 'unsaved' || answer.code === 'stale') {
      if (answer.code === 'unsaved') flight.rev = answer.rev
      // The project may have it after no answer, also to an earlier try before another project or kernel answers this one.
      else if (answer.code === 'stale' && !again) delete edit.flight
      // It tells nothing of the kernel the page is joined to since, which gets it at once.
      if (this.seen.documentId === documentId)
        this.putOff(answer.code === 'stale' ? undefined : answer.code === 'lost' ? answer.why : answer)
    } else if (answer.code !== 'declined' && this.edits.includes(edit) && [...edit.writes.keys()].every((id) => cardOf(id))) {
      this.drop(edit, { message: explain(answer), ...('detail' in answer && answer.detail && { detail: answer.detail }) })
    } else {
      // The project does not take this one, which is no reason to keep the others.
      delete edit.flight
      this.putBack(edit)
    }
    // The answer can come after the document that has the edit, and one that changed nothing brings none.
    this.takeIn()
    this.lay()
    this.publish()
    if (answer.ok || isOutdated(answer, flight.baseRev)) await this.store.received(documentId, answer.rev)
  }

  /**
   * Has one's own or the others' value stand at those of `asked` that still are what is asked: nobody gives up words the
   * question did not show. What one gives up can be brought back for a while.
   */
  answer = (whose: 'mine' | 'theirs', asked: readonly Asked[]) => {
    const { asked: now } = this.snapshot()
    const before = [...this.over.keys()].map((id) => [id, this.now(id)] as const)
    const still = asked.filter((one) => now.some((other) => equal(one, other)))
    const joined = this.edits.flatMap((edit) => edit.joined ?? [])
    this.over = settle(this.edits, this.records(), this.seen.rev, still, whose)
    this.publish()
    void this.save()
    const given = before.map(([id, mine]) => ({ id, on: this.now(id), mine })).filter(({ on, mine }) => !equal(on, mine))
    const parted = joined.filter((one) => !this.edits.some((edit) => edit.joined?.includes(one)))
    if (whose === 'theirs' && given.length)
      toast(`已改${takeTheirs((id) => wroteLast(this.store.state, id), still)}`, GIVEN_UP_MS, {
        label: '撤销',
        run: () => void this.take(given, { joined: parted }),
      })
  }

  /** Opens the episode `id` on this page, making it first when it is given a name; resolves with whether it is open. */
  open = async (id: string, name?: string): Promise<boolean> => {
    const made = name === undefined || (await this.change((film) => ({ ...film, episodes: [...film.episodes, emptyEpisode(id, name)] })))
    if (made) this.turnTo(id)
    return made
  }

  /** Whether the cut open in `film` still is the one open, and the project has it as it is. */
  isCurrent = (film: OpenFilm): boolean => {
    const [now, then] = [activeEpisode(this.snapshot().film), activeEpisode(film)]
    const cut = activeCut(now)
    const id = filmId('cut', now.id, cut.id)
    return now.id === then.id && equal(cut, activeCut(then)) && !this.edits.some((edit) => edit.writes.has(id))
  }
}

/** The records of the film that cards are made with. */
const MADE_WITH: ReadonlySet<string | undefined> = new Set<FilmType>(['story', 'shot', 'entity'])

const writers = new WeakMap<Store, Writer>()
function writerOf(store: Store): Writer {
  const writer = writers.get(store) ?? new Writer(store)
  writers.set(store, writer)
  return writer
}

/** Resume the preceding page's edits and bind this page before its other saves register. */
export function resumeEdits(store: Store): () => void {
  const writer = writerOf(store)
  writer.resume()
  return writer.attach()
}

/** Sets params of cards, which show at once and are saved as soon as they can be; whether the person may. */
export const changeCards = (store: Store, changes: readonly CardChange[]): boolean => writerOf(store).changeCards(changes)

/** Edits the film from outside its pages, as `useFilm`'s `change` does; whether it may. */
export const changeFilm = (store: Store, next: (film: OpenFilm) => OpenFilm, how?: Pick<How, 'visit'>): Promise<boolean> =>
  writerOf(store).change(next, undefined, how)

/**
 * A tool in the person's hand that is no step of its picture yet, as it was taken, to work on step `after`. `over` is the
 * draft it was taken in place of.
 */
export type Taken = Pick<Step, 'kind' | 'version' | 'settings'> & { after: string | null; over?: string | undefined }

/**
 * Sets `settings` of step `step` of picture `id`, or of the tool `taken` that will be that step: the person's draft of it
 * from then on, or with `on` the step. They are of version `version` of its plugin: a step saved at an older one is
 * whole once that brought the rest up to date, which are `updated` where the page has them already. Those of one `visit`
 * of a field are one undo step; the visit `step` is one with its run, whose tool the undo step is named for. A step gone
 * meanwhile stays gone, which a toast says, with the words still to be copied; a tool set in another window meanwhile, as
 * while a mask was stored, is asked about, and so are settings changed since the person saw them as `seen`.
 */
export function changeStep(
  store: Store,
  id: string,
  step: string,
  settings: Step['settings'],
  how: { version: number; taken?: Taken; updated?: Step['settings']; seen?: Step['settings'] | undefined; on?: boolean; visit?: string },
): void {
  const { version, taken, updated, seen, on, visit } = how
  const { nodes } = store.state.doc
  const who = drafterOf(store.state)
  const steps = nodes[id] && stepsIn(nodes[id].params)
  const now = steps?.find((s) => s.id === step && (s.draft === undefined || s.draft === who))
  const { after = null, over, ...tool } = taken ?? {}
  const was = now ?? (taken && ({ id: step, on: false, draft: who, ...tool } as Step))
  if (!steps || !was) {
    const [none, all] = [{}, settings].map((set) => ({ steps: [{ id: step, settings: set }] }))
    return letGoOf(steps ? '步骤' : '卡片', writtenIn(steps ? nodes : writerOf(store).before, `${id}#steps`, none, all))
  }
  const { draft, ...own } = was
  const isRun = draft !== undefined && on
  const isOlder = was.version !== version
  const next: Step = {
    ...(isRun ? { ...own, on } : was),
    ...((!isOlder || updated) && { version }),
    settings: { ...(isOlder && updated ? { ...updated, ...setSince(store, id, step) } : was.settings), ...settings },
  }
  const others = steps.filter((s) => s.draft !== who)
  const at = placeAfter(others, after)
  const all = now ? steps.map((s) => (s === now ? next : s)) : others.toSpliced(at < 0 ? others.length : at, 0, next)
  const isUnseen = !now && steps.some((s) => s.draft === who && s.id !== over)
  const isMoved = now && !isOlder && Object.entries(seen ?? {}).some(([key, value]) => !equal(now.settings[key] ?? null, value))
  const made = isMoved && steps.map((s) => (s === now ? { ...s, settings: { ...s.settings, ...seen } } : s))
  const madeOf = isUnseen ? others : made
  writerOf(store).changeCards([{ id, params: { steps: all }, ...(madeOf && { was: { steps: madeOf } }) }], {
    ...(draft !== undefined && !isRun && visit !== step && { set: Object.keys(settings)[0]! }),
    ...(isOlder && !updated && { older: { [step]: { version, settings, had: was.settings } } }),
    ...(visit && { visit }),
  })
}

/** Has what was typed in `visit` of a field, now left, go at once. */
export const endVisit = (store: Store, visit: string): void => writerOf(store).endVisit(visit)

/** What was set of step `step` of card `id` and waits for its plugin to bring the rest of it up to date. */
export const setSince = (store: Store, id: string, step: string): Step['settings'] => writers.get(store)?.setSince(id, step) ?? {}

/**
 * Resolves once the project has cards `ids`, and what feeds them, as the page shows them, and `withFilm` the shots and the
 * settings too: the kernel answers by what it has.
 */
export async function cardsSaved(store: Store, ids: readonly string[], withFilm = false): Promise<void> {
  const writer = writers.get(store)
  if (!writer?.leftOf(ids, withFilm)) return
  await new Promise<void>((resolve) => {
    const stop = writer.listen(() => {
      if (writer.leftOf(ids, withFilm)) return
      stop()
      resolve()
    })
  })
}

/** What people set on cards `ids`, or on those that feed them, that the project does not have yet, with why. */
export const leftOfCards = (store: Store, ids: readonly string[]): string | undefined => writers.get(store)?.leftOf(ids)

/** The page's copy of the project as far as that is known to have it: without what people set on cards that waits. */
export const savedDoc = (store: Store): ProjectDocument => writers.get(store)?.saved() ?? store.state.doc

/** Whether the project lacks something set on card `id`, or on those that feed it. */
export function useIsSaving(store: Store, id: string): boolean {
  const writer = writerOf(store)
  return useSyncExternalStore(writer.subscribe, () => writer.leftOf([id]) !== undefined)
}

export function useFilm(store: Store) {
  const writer = writerOf(store)
  const value = useSyncExternalStore(writer.subscribe, writer.snapshot)
  const change = useCallback(
    (next: Parameters<Writer['change']>[0], how?: Pick<How, 'yields'>) => writer.change(next, value, how),
    [writer, value],
  )
  /** Whether what uses this is still on the page, which `isCurrent` answers for. */
  const here = useRef(false)
  useEffect(() => {
    here.current = true
    return () => {
      here.current = false
    }
  }, [])
  const isCurrent = useCallback((film: OpenFilm) => here.current && writer.isCurrent(film), [writer])
  return { ...value, change, changeEpisode: writer.changeEpisode, open: writer.open, flush: writer.flush, answer: writer.answer, isCurrent }
}
export type FilmEditor = ReturnType<typeof useFilm>

/**
 * A number that moves on when `what`, such as the film and a cut, changes, for what was checked or worked out from that. The
 * project's revision would not do: each picture that finishes on the canvas raises it, whether or not the cut plays it.
 */
export function useSeen(...what: unknown[]): number {
  const [seen, see] = useState({ what, count: 0 })
  if (equal(seen.what, what)) return seen.count
  see({ what, count: seen.count + 1 })
  return seen.count + 1
}
