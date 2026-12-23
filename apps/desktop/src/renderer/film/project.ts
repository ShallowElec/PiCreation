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
import { filmChange } from '@picreation/kernel/shared/reviews'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { joinsFollowed } from '@picreation/kernel/shared/shots'
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import { cardOf, commandFor, commandOf, partsOf, withParts } from '../actions/cards'
import { explain } from '../actions/refusal'
import { api, randomId } from '../bridge'
import { isReloading } from '../reload'
import { holds, noteSending, personOf, projectKey, type State, type Store } from '../store'
import { toast } from '../toast'
import { changed, letGo, lostSoFar, register } from '../unsaved'
import { keepCaret } from './caret'
import { canGo, isTyping, join, lay, madeOn, paramsOf, settle, shownIn, withRecords } from './edits'
import type { Asked, Edit, Held, Nodes, Write } from './edits'
import { clashName, recordName, writtenIn } from './names'

/** How long typing waits for the next key, and at most, before it is saved, in ms. */
const [PAUSE, LONGEST_PAUSE] = [350, 2000]
/** How long a save that failed waits to be tried again, at first and at most, in ms: each time twice as long. */
const [RETRY, LONGEST_RETRY] = [1000, 60_000]
/** How long the toast that offers what was given up shows, in ms. */
const GIVEN_UP_MS = 10_000

/** Lets go of an edit of something someone deleted, which a toast says; its `words` the person can still copy. */
export function letGoOf(deleted: '卡片' | '步骤', words: readonly string[]): void {
  letGo()
  if (words.length) toast(`${deleted}已删除，未保存的文字可在详情中复制`, GIVEN_UP_MS, undefined, words.join('\n\n'))
  else toast(`${deleted}已删除，未保存的改动已丢弃`)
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
  edits: (Pick<Edit, 'due' | 'since' | 'joined' | 'flight' | 'refused' | 'goes'> & { writes: [string, Write][] })[]
}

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
  /** What is not known to be in the project, the oldest first. */
  private readonly edits: Edit[] = []
  /** The records those write, with them made on them. */
  private over: ReadonlyMap<string, Held> = new Map()
  /** The cards that show edits, and of each such node the one the project has in its place. */
  private shown: readonly string[] = []
  private readonly told = new WeakMap<NodeRecord, NodeRecord>()
  /** The page's copy of the project as far as it is taken in: not while text is being composed, which it would tear apart. */
  private seen: State
  private value?: Work
  private composition?: { field: Node; ended?: true }
  /** Has the answer to a save taken in, which waits for text that is being composed. */
  private goOn?: () => void
  private saving?: Promise<void>
  private timer?: ReturnType<typeof setTimeout>
  /** How often in a row nothing could be saved, and whether the project said so or nothing was heard of it. */
  private failed = 0
  private trouble?: 'failed' | 'offline'
  /** Why the last edit was not taken. */
  private refused = ''

  constructor(store: Store) {
    this.store = store
    this.seen = store.state
    store.subscribe(this.sync)
    window.addEventListener('compositionstart', ({ target }) => {
      this.composition = { field: target as Node }
    })
    window.addEventListener('compositionend', () => {
      const { composition } = this
      if (composition) composition.ended = true
      // What was composed can come after this event.
      setTimeout(() => this.composition === composition && this.composed())
    })
    const hasFailed = () => !['saved', 'saving'].includes(this.snapshot().status)
    register({ left: this.left, save: this.flush, keep: this.keep, words: this.words, hasFailed })
  }

  subscribe = (notify: () => void) => {
    this.listeners.add(notify)
    this.keepOpen()
    return () => void this.listeners.delete(notify)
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
    const says = {
      conflict: () => (asked.length > 1 ? `${asked.length} 处两边都改了` : `${clashName(nodes, asked[0]!)} 两边都改了`),
      offline: () => '未连接，改动已保留',
      failed: () => '保存失败，请重试',
      saving: () => '',
      saved: () => '',
    }
    return {
      film: openFilm(film, opened),
      nodes,
      doc: { ...doc, nodes },
      status,
      error: says[status]() || this.refused || (unreadable.length ? `无法读取${listed(nodes, unreadable)}` : ''),
      asked,
      closed: new Set(unreadable),
    }
  }

  /** What saving is at while the page is connected. */
  private waiting() {
    return this.trouble ?? (this.edits.some((edit) => edit.refused !== undefined) ? 'failed' : 'saving')
  }

  private publish() {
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

  private turnTo(episode: string, cut: string) {
    this.store.set({ opened: { episode, cuts: { ...this.store.state.opened.cuts, [episode]: cut } } })
  }

  /** Goes on with what the page's copy of the project holds by now. */
  private readonly sync = () => {
    if (this.composing && personOf(this.store.state) === personOf(this.seen)) this.show()
    else this.takeIn()
    if (this.edits.length > 0) void this.save()
  }

  private takeIn() {
    const [before, now] = [this.seen, this.store.state]
    const signedIn = personOf(now) !== personOf(before)
    if (signedIn && this.edits.length) {
      this.keep()
      this.edits.length = 0
      letGo()
    }
    this.seen = now
    const anew = now.documentId !== before.documentId || signedIn
    if (anew && !sameProject(now.project, before.project) && this.edits.length) {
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

  /** Card `id` as the project has it, as far as that is taken in. */
  private card(id: string): NodeRecord | undefined {
    const node = this.seen.doc.nodes[id]
    return node && (this.told.get(node) ?? node)
  }

  /** What the project has, with the parts of the cards that edits write as records of their own. */
  private records(): Nodes {
    const { nodes } = this.seen.doc
    const cards = new Set(this.edits.flatMap(({ writes }) => [...writes.keys()].flatMap((id) => cardOf(id) ?? [])))
    const parts = [...cards].flatMap((id) => Object.entries(partsOf(id, this.card(id)?.params ?? {})))
    return parts.length ? { ...nodes, ...Object.fromEntries(parts.map(([id, params]) => [id, { params }])) } : nodes
  }

  /** The record `id` with the edits made on it. */
  private now(id: string): Held {
    const card = cardOf(id)
    if (!card) return paramsOf(this.snapshot().nodes, id)
    return this.over.get(id) ?? partsOf(card, this.card(card)?.params ?? {})[id]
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
        words.push(...writtenIn(this.seen.doc.nodes, id, base, mine))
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
      const params = withParts(
        told.params,
        (made.get(id) ?? []).map((part) => this.over.get(part)),
      ) as NodeRecord['params']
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
  private async uncomposed(): Promise<void> {
    while (this.composing)
      await new Promise<void>((goOn) => {
        this.goOn = goOn
        setTimeout(goOn, PAUSE)
      })
    delete this.goOn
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
  change = async (next: OpenFilm | ((film: OpenFilm) => OpenFilm), from = this.snapshot(), joined?: JoinedShot[]): Promise<boolean> => {
    if (typeof next === 'function') return this.change(next(this.snapshot().film))
    const { put, remove } = filmChange(from.doc, from.film, next, this.seen.backend, Date.now())
    const records = [...put, ...remove.map((id) => ({ id, params: undefined }))]
    const made = records.map(({ id, params }) => ({ id, on: shownIn(from.nodes, id, params), mine: params }))
    if (made.length && !this.take(made, joined)) return false
    const { id, activeCut } = activeEpisode(next)
    if (id !== from.film.activeEpisode || activeCut !== from.film.episodes.find((e) => e.id === id)?.activeCut) this.turnTo(id, activeCut)
    return true
  }

  /** Takes what `edit` makes of the episode open now, and of the shots it makes one; whatever that refuses, it throws. */
  changeEpisode = (edit: (doc: ProjectDocument, episode: Episode) => { episode: Episode; joined?: JoinedShot[] }): Promise<boolean> => {
    const now = this.snapshot()
    const { episode, joined } = edit(now.doc, activeEpisode(now.film))
    return this.change(replaceEpisode(now.film, episode), now, joined)
  }

  /**
   * Takes what people set on cards, each part one command saves as an edit of its own. A field sends its words as it is
   * left, so none waits for the next key.
   */
  changeCards = (changes: readonly CardChange[]): boolean => {
    const { nodes } = this.store.state.doc
    const made = changes.flatMap(({ id, params, was }): Made[] => {
      const now = { ...nodes[id]?.params, ...was }
      const [on, mine] = [partsOf(id, now), partsOf(id, { ...now, ...params })]
      return Object.keys(mine).flatMap((part) => (equal(on[part], mine[part]) ? [] : [{ id: part, on: on[part], mine: mine[part] }]))
    })
    if (!made.length || this.take(made)) return true
    // Written while they still might, as with the right taken away under their hands.
    const words = made.flatMap(({ id, on, mine }) => writtenIn(nodes, id, on, mine))
    toast('仅查看，未保存的改动已丢弃', GIVEN_UP_MS, undefined, words.join('\n\n') || undefined)
    return false
  }

  /** Takes the records an edit made, and the shots it makes one; whether it may. */
  private take(made: readonly Made[], joined: JoinedShot[] = []): boolean {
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
      const edit: Edit = { writes: new Map(all), due: now, ...(command === 'film' && joined.length && { joined }) }
      if (command === 'film' && isTyping(edit)) Object.assign(edit, { since: now, due: now + PAUSE })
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

  /** The same of cards `ids` alone, and of those with a line into them, whose words a run of them takes. */
  leftOf = (ids: readonly string[]): string | undefined => {
    if (!this.edits.length) return undefined
    const feeds = Object.values(this.seen.doc.edges).flatMap(({ from, to }) => (ids.includes(to.node) ? [from.node] : []))
    const read = new Set([...ids, ...feeds])
    return this.why(this.edits.flatMap(({ writes }) => [...writes.keys()].filter((id) => read.has(cardOf(id) ?? ''))))
  }

  private readonly words = (): string[] => {
    const { nodes } = this.snapshot()
    const bases = new Map<string, Held>()
    for (const [id, { base }] of this.edits.flatMap(({ writes }) => [...writes])) if (!bases.has(id)) bases.set(id, base)
    return [...bases].flatMap(([id, base]) => writtenIn(nodes, id, base, this.now(id)))
  }

  private readonly keep = () => {
    if (!this.edits.length) return
    const edits = this.edits.map(({ writes, met: _met, clashes: _clashes, ...edit }) => ({ ...edit, writes: [...writes] }))
    const kept: Kept = { documentId: this.seen.documentId, edits }
    sessionStorage.setItem(keptUnder(this.seen), JSON.stringify(kept))
  }

  /** Goes on with what was kept of the person signed in, by the page before this one or as another signed in here. */
  resume() {
    const key = keptUnder(this.seen)
    const kept = JSON.parse(sessionStorage.getItem(key) ?? 'null') as Kept | null
    if (!kept) return
    sessionStorage.removeItem(key)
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
    clearTimeout(this.timer)
    // This ends, and clears `saving`, in the very step that finds nothing to send: an edit made after it starts anew.
    await Promise.resolve()
    try {
      for (let edit = this.next(); edit; edit = this.next()) await this.sendOne(edit)
    } finally {
      delete this.saving
      const due = Math.min(...this.ready().map((edit) => edit.due))
      const wait = due - Date.now()
      // What is due and cannot go yet, as while text is being composed, is looked at again.
      if (this.store.state.online && due < Infinity) this.timer = setTimeout(this.sync, wait > 0 ? wait : PAUSE)
    }
  }

  private async sendOne(edit: Edit): Promise<void> {
    const { documentId, rev } = this.seen
    const again = edit.flight !== undefined
    const flight = (edit.flight ??= { id: randomId(), baseRev: rev })
    if (!again) for (const write of edit.writes.values()) write.sent = write.next
    const answer = await noteSending(
      api.execute({ ...commandOf(edit.goes!), id: flight.id, baseRev: flight.baseRev, documentId }).catch((error: unknown) => {
        // Refused before any command ran, as a recipe is whose file the project does not have.
        if (error instanceof KernelError && error.code === 'invalid')
          return { ok: false, code: 'failed', message: error.message, rev: -1 } as const
        console.warn('[film] no answer to a save:', error)
        return { ok: false, code: 'lost', rev: -1 } as const
      }),
    )
    // Nobody remembers what came of it any more: the document tells, once the page has it as it is by now.
    const isOver = !answer.ok && answer.code === 'forgotten' && (await this.store.received(documentId, answer.rev))
    // What the answer tells can change the text, which would tear apart what is being composed in it.
    await this.uncomposed()
    const after = (failed: number) => Date.now() + Math.min(RETRY * 2 ** failed, LONGEST_RETRY)
    if (answer.ok) {
      this.failed = 0
      delete this.trouble
      if (this.seen.documentId === documentId) Object.assign(flight, { rev: answer.rev, stored: true })
    } else if (answer.code === 'stale' && answer.rev >= 0) {
      // Nothing of it was ever done, and the project is ahead of what it was made on.
      delete edit.flight
    } else if (answer.code === 'forgotten') {
      if (isOver) flight.over = true
    } else if (answer.code === 'lost' || answer.code === 'unsaved' || answer.code === 'stale') {
      if (answer.code === 'unsaved') flight.rev = answer.rev
      // The project may have it after no answer, also to an earlier try before another project or kernel answers this one.
      else if (answer.code === 'stale' && !again) delete edit.flight
      // It tells nothing of the kernel the page is joined to since, which gets it at once.
      if (this.seen.documentId === documentId) {
        const due = after(this.failed++)
        for (const edit of this.edits) edit.due = due
        if (answer.code !== 'stale') this.trouble = answer.code === 'lost' ? 'offline' : 'failed'
      }
    } else if (answer.code !== 'declined' && this.edits.includes(edit) && [...edit.writes.keys()].every((id) => cardOf(id))) {
      // It would answer the same again: the card shows what the project has, and its words can still be copied.
      this.edits.splice(this.edits.indexOf(edit), 1)
      letGo()
      const words = [...edit.writes].flatMap(([id, { base, mine }]) => writtenIn(this.seen.doc.nodes, id, base, mine))
      if (edit.writes.size) toast(explain(answer), GIVEN_UP_MS, undefined, words.join('\n\n') || undefined)
    } else {
      // The project does not take this one, which is no reason to keep the others.
      delete edit.flight
      edit.due = after(edit.refused ?? 0)
      edit.refused = (edit.refused ?? 0) + 1
    }
    // The answer can come after the document that has the edit, and one that changed nothing brings none.
    this.takeIn()
    this.lay()
    this.publish()
    if (answer.ok || answer.code === 'stale') await this.store.received(documentId, answer.rev)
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
    if (whose === 'theirs' && given.length) toast('已改用对方的', GIVEN_UP_MS, { label: '撤销', run: () => void this.take(given, parted) })
  }

  /** Opens the episode `id` on this page, making it first when it is given a name; resolves with whether it is open. */
  open = async (id: string, name?: string): Promise<boolean> => {
    const made = name === undefined || (await this.change((film) => ({ ...film, episodes: [...film.episodes, emptyEpisode(id, name)] })))
    if (made) this.store.set({ opened: { ...this.store.state.opened, episode: id } })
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

const writers = new WeakMap<Store, Writer>()
function writerOf(store: Store): Writer {
  const writer = writers.get(store) ?? new Writer(store)
  writers.set(store, writer)
  return writer
}

/** Has the page go on with the edits the one before it could not save. */
export const resumeEdits = (store: Store): void => writerOf(store).resume()

/** Sets params of cards, which show at once and are saved as soon as they can be; whether the person may. */
export const changeCards = (store: Store, changes: readonly CardChange[]): boolean => writerOf(store).changeCards(changes)

/** Resolves once the project has cards `ids`, and what feeds them, as the page shows them: the kernel answers by what it has. */
export async function cardsSaved(store: Store, ids: readonly string[]): Promise<void> {
  const writer = writers.get(store)
  if (!writer?.leftOf(ids)) return
  await new Promise<void>((resolve) => {
    const stop = writer.subscribe(() => {
      if (writer.leftOf(ids)) return
      stop()
      resolve()
    })
  })
}

/** What people set on cards `ids`, or on those that feed them, that the project does not have yet, with why. */
export const leftOfCards = (store: Store, ids: readonly string[]): string | undefined => writers.get(store)?.leftOf(ids)

export function useFilm(store: Store) {
  const writer = writerOf(store)
  const value = useSyncExternalStore(writer.subscribe, writer.snapshot)
  const change = useCallback((next: Parameters<Writer['change']>[0]) => writer.change(next, value), [writer, value])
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
