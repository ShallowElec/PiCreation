/**
 * Texts on the canvas, which people know as 提示词片段: words written once, which pictures add to their prompt at their
 * 文本 port. And notes, words people leave for each other, which feed nothing.
 */
import { equal, type NodeRecord, type ProjectDocument } from '@picreation/core'
import { nodeRect, PROMPT, readImage, replacedLine } from '@picreation/kernel/shared/image'
import type { Worded } from '@picreation/kernel/shared/reason'
import {
  NEW_TEXT_MODE,
  nextNoteName,
  nextTextName,
  NOTE,
  readWords,
  TEXT,
  TEXT_ROOM,
  textBox,
  TEXT_OUT,
  type TextParams,
} from '@picreation/kernel/shared/text'
import { randomId } from '../bridge'
import type { Rect } from '../canvas/camera'
import { clearSpot, seenIn } from '../canvas/geometry'
import { cardsSaved, changeCards, leftOfCards } from '../film/project'
import { personOf, type Store } from '../store'
import { toast } from '../toast'
import { register } from '../unsaved'
import { allRects, awaitedBy, begin, came, withAdded, type Added } from './added'
import { remove, send, undoStep } from './commands'
import type { Press } from './image'

/**
 * Adds an empty text with its middle at `at`, or the nearest place there where the room its words may grow into
 * (`TEXT_ROOM`) is clear of the cards on the canvas, inside world box `view` when there is room there. It stands there at
 * once; one that has to go where `view` does not reach is brought into sight, so its field takes the keys in view. What
 * it goes by until the kernel has made it (`Added`).
 */
export const createText = (store: Store, at: { x: number; y: number }, view?: Rect): string =>
  createWords(store, TEXT, nextTextName(drawn(store)), at, view)

/** Adds an empty note where `createText` would add a text. */
export const createNote = (store: Store, at: { x: number; y: number }, view?: Rect): string =>
  createWords(store, NOTE, nextNoteName(drawn(store)), at, view)

const drawn = ({ state: { doc, added } }: Store) => withAdded(doc, added)

function createWords(store: Store, type: string, name: string, at: { x: number; y: number }, view?: Rect): string {
  const node = emptyAt(store, type, name, at, view)
  const key = add(store, node)
  if (view && !seenIn({ ...node.position, ...TEXT_ROOM }, view)) store.set({ bringIntoSight: { ids: [key], clear: null } })
  return key
}

function emptyAt(store: Store, type: string, name: string, at: { x: number; y: number }, view?: Rect) {
  const params: TextParams = { name, text: '' }
  const box = textBox(params.text)
  // The room hangs below the card, so its middle is that far below the card's for the card to be centred on `at`.
  const middle = clearSpot({ x: at.x, y: at.y + (TEXT_ROOM.h - box.h) / 2 }, TEXT_ROOM, allRects(store), view)
  return { type, position: { x: middle.x - box.w / 2, y: middle.y - TEXT_ROOM.h / 2 }, params }
}

/**
 * Adds an empty text left of picture `id`, or the nearest place there that is clear, whose words go after the picture's
 * own prompt, in place of the text there if there is one, as one undo step: the words to write once and add to other
 * pictures too. What the new text goes by, as `createText` says it, or null where the picture takes none.
 */
export function textFor(store: Store, id: string): string | null {
  const node = store.state.doc.nodes[id]
  const p = readImage(node)
  if (!node || !p?.recipe) return null
  const r = nodeRect(node, p)
  const at = { x: r.x - 120 - TEXT_ROOM.w / 2, y: r.y + r.h / 2 }
  return add(store, emptyAt(store, TEXT, nextTextName(drawn(store)), at), id)
}

/** The keys of what this page goes on with. What else is in `State.added` was left before (`keepStart`). */
const followed = new Set<string>()

/** Has `node`, a text or a note, stand on the canvas at once, and asks the kernel for it; it `feeds` that picture. */
function add(store: Store, node: Omit<NodeRecord, 'id'>, feeds?: string): string {
  const key = randomId()
  followed.add(key)
  store.set({ added: [...store.state.added, { key, feeds, begun: begin(store), node: { ...node, id: key } }] })
  follow(store, key)
  void ask(store, key)
  return key
}

/** Goes on with what was added as `key` until the document has it with the words written on it. */
function follow(store: Store, key: string): void {
  followed.add(key)
  const card = () => store.state.added.find((a) => a.key === key)
  // The page going, or another project opening, would leave behind what is written on it.
  const kept = register({
    left: () => {
      const { id, node } = card() ?? {}
      const words = readWords(node)
      if (words?.text.trim()) return `${words.name}：${store.state.online ? '未保存' : '未连接'}`
      return id === undefined ? undefined : leftOfCards(store, [id])
    },
    words: () => {
      const words = readWords(card()?.node)
      return words?.text.trim() ? [`「${words.name}」的文字\n${words.text}`] : []
    },
    save: async () => {
      if (card()?.notMade) void ask(store, key)
      await store.until(() => !card()?.node || !!card()?.notMade)
      const { id, node } = card() ?? {}
      // Its words wait with what else is set on cards since (`settle`), which may have been saved before them.
      if (!node && id !== undefined) await cardsSaved(store, [id])
      return !node
    },
  })
  const heard = store.subscribe(() => {
    const { doc } = store.state
    const { id, node, notMade } = card() ?? {}
    if (!node) {
      heard()
      kept()
      followed.delete(key)
    } else if (id === undefined) {
      // The answer tells which node it is; where none came, the document may show it all the same.
      const made = notMade && madeOf(doc, node)
      if (made) settle(store, key, made.id)
    } else if (!doc.nodes[id]) settle(store, key, id)
  })
}

/**
 * The node the kernel made of `node`, by the place and the name it was asked for with: empty, or with the words of `node`
 * where it took those too. One with other words is someone else's, or theirs by now.
 */
function madeOf(doc: ProjectDocument, { type, position: { x, y }, params }: NodeRecord): NodeRecord | undefined {
  return Object.values(doc.nodes).find(
    (n) =>
      n.type === type &&
      n.position.x === x &&
      n.position.y === y &&
      n.params.name === params.name &&
      (n.params.text === '' || n.params.text === params.text),
  )
}

/**
 * Has the words on texts and notes that `keepStart` brings back, on the page that loads or as their person signs in
 * again, stand on their cards as not saved. They are sent only as the person asks: they may have been given up, or the
 * text be written on by someone else since.
 */
export function hearAdded(store: Store): void {
  const hear = () => {
    const left = store.state.added.find((a) => a.node && !followed.has(a.key))
    if (!left?.node) return
    const { key, id, node } = left
    const made = id === undefined ? madeOf(store.state.doc, node) : store.state.doc.nodes[id]
    follow(store, key)
    if (made && made.params.text === node.params.text) change(store, key, { id: made.id, node: undefined })
    else change(store, key, { ...(made && { id: made.id }), notMade: { message: '文字未保存，请重试', retry: () => void ask(store, key) } })
    hear()
  }
  hear()
  store.subscribe(hear)
}

/** The last ask under way at each picture, which the next there waits for: it takes the place of the line that one brings. */
const turns = new WeakMap<Store, Map<string, Promise<unknown>>>()

/** Asks the kernel for what was added as `key`; or once it is made, has the words written on it saved. */
async function ask(store: Store, key: string): Promise<void> {
  const { id, node, feeds } = store.state.added.find((a) => a.key === key) ?? {}
  if (!node) return
  if (id !== undefined) return settle(store, key, id)
  change(store, key, { notMade: undefined })
  if (feeds === undefined) return askNow(store, key)
  const here = turns.get(store) ?? new Map<string, Promise<unknown>>()
  turns.set(store, here)
  const ahead = here.get(feeds)
  const turn = ahead ? Promise.allSettled([ahead]).then(() => askNow(store, key)) : askNow(store, key)
  here.set(feeds, turn)
  await turn
  if (here.get(feeds) === turn) here.delete(feeds)
}

/**
 * What asks for `node`, a text or a note, by what the project holds now: one that `feeds` a picture still there comes
 * with its line, in place of the one at the picture's 文本 port, which holds one.
 */
function asking(doc: ProjectDocument, { type, position, params }: NodeRecord, feeds: string | undefined): NonNullable<Added['asks']> {
  const [id, empty] = [randomId(), { type, position, params: { ...params, text: '' } }]
  if (feeds === undefined || !doc.nodes[feeds]) return { command: 'node.create', args: empty, id }
  const replace = replacedLine(doc, feeds, PROMPT)?.id
  const edges = [{ from: 'text', to: feeds, port: PROMPT, fromPort: TEXT_OUT, mode: NEW_TEXT_MODE, ...(replace && { replace }) }]
  return { command: 'canvas.paste', args: { nodes: [{ key: 'text', ...empty }], edges }, id }
}

/**
 * Asks in the same words and under the same id each time, so that it is made once though an answer was lost, until the
 * kernel refuses those: what they name can be gone. Where it is, it asks once more by what is there now.
 */
async function askNow(store: Store, key: string, isAgain = false): Promise<void> {
  const card = () => store.state.added.find((a) => a.key === key)
  const { asks: asked, node, feeds } = card() ?? {}
  const asks = asked ?? (node && asking(store.state.doc, node, feeds))
  if (!asks) return
  change(store, key, { asks })
  const refused = (why: Worded) => {
    if (card()?.node) change(store, key, { notMade: { ...why, retry: () => void ask(store, key) } })
  }
  let why: Worded | undefined
  const outcome = await send(asks.command, asks.args, undefined, undefined, undefined, asks.id, (said) => (why = said))
  if (!outcome.ok) {
    const isRefused = outcome.rev >= 0 && outcome.code !== 'unsaved'
    if (isRefused) {
      change(store, key, { asks: undefined })
      await store.caughtUp()
    }
    const { node: left, closing } = card() ?? {}
    if (closing) return drop(store, key)
    if (left && isRefused && !isAgain) {
      // A kernel started again since it made this one no longer knows the id, and the line is gone as this one took its place.
      const made = madeOf(store.state.doc, left)
      if (made) return settle(store, key, made.id)
      if (!equal(asking(store.state.doc, left, feeds).args, asks.args)) return askNow(store, key, true)
    }
    return why && refused(why)
  }
  const { id: one, ids } = outcome.result as { id?: string; ids?: string[] }
  const made = one ?? ids?.[0] ?? ''
  await store.caughtUp()
  const now = card()
  if (now?.closing) {
    // Its step may have put it in the place of a text that fed the picture, which only comes back with the step.
    const { edges = [] } = asks.args as { edges?: { replace?: string }[] }
    const isNewest = store.state.history.undoRev === outcome.rev
    const isEmpty = readWords(store.state.doc.nodes[made])?.text === ''
    if (isEmpty) await (isNewest || edges.some((e) => e.replace) ? undoStep(store, outcome.rev) : remove([made]))
    await store.caughtUp()
    // Someone may have written on it, or a later step be in the way.
    return store.state.doc.nodes[made] ? change(store, key, { id: made, closing: undefined }) : drop(store, key)
  }
  // None as someone else signs in: it is its person's to come back to.
  if (!now?.node || now.id !== undefined) return
  if (store.state.doc.nodes[made]) return settle(store, key, made)
  // Deleted by the time the page heard: asked for again, it is another.
  change(store, key, { asks: undefined })
  refused({ message: '内容已被删除，请重试' })
}

const drop = (store: Store, key: string) => store.set({ added: store.state.added.filter((a) => a.key !== key) })

const change = (store: Store, key: string, patch: Partial<Added>) =>
  store.set({ added: store.state.added.map((a) => (a.key === key ? { ...a, ...patch } : a)) })

/**
 * The document has what was added as `key`, as node `id`: it goes on by that, and what was written on it is an edit of
 * that card, saved as every other is. What someone else wrote there meanwhile stays beside it.
 */
function settle(store: Store, key: string, id: string): void {
  const { added, growing, writeText } = store.state
  const { node, begun } = added.find((a) => a.key === key) ?? {}
  const words = readWords(node)?.text
  store.set({
    added: added.map((a) => (a.key === key ? { ...a, id, node: undefined, notMade: undefined } : a)),
    growing: growing?.id === key ? { ...growing, id } : growing,
    writeText: writeText === key ? id : writeText,
  })
  if (begun) came(store, begun)
  if (words) setText(store, id, words, '')
}

/** Takes the words written on what was added as `key`, which the person began to make of `was`. */
export function writeAdded(store: Store, key: string, text: string, was: string): void {
  const { id, node } = store.state.added.find((a) => a.key === key) ?? {}
  if (node) change(store, key, { node: { ...node, params: { ...node.params, text } } })
  if (id !== undefined) void (node ? ask(store, key) : setText(store, id, text, was))
}

/**
 * Waits until the kernel has made the texts added here that cards `ids` are made with (`awaitedBy`), so that their words
 * are saved with what else is set on cards, and those closed before are off again; whether it has, and `press` still
 * holds. Where it does not make one, or the person closes one that is waited for, a toast says so and what does not happen
 * then, as nobody pays for a picture without the words that stood there; to someone else who has signed in meanwhile, it
 * is not said.
 */
export async function textsMade(store: Store, ids: readonly string[], then: string, press: Press): Promise<boolean> {
  const card = (key: string) => store.state.added.find((a) => a.key === key)
  const waits = awaitedBy(store.state, ids)
  if (!waits.length) return true
  const person = personOf(store.state)
  const closed = () => waits.find(({ key, closing }) => !closing && (!card(key) || card(key)?.closing))
  const lost = () => waits.find(({ key, closing }) => (closing ? card(key)?.id !== undefined : card(key)?.notMade))
  const isOver = () => !!closed() || !!lost() || waits.every(({ key, closing }) => !(closing ? card(key) : card(key)?.node))
  await Promise.race([store.until(isOver), press.cut])
  if (personOf(store.state) !== person || !press.holds()) return false
  const without = closed() ?? lost()
  if (!without) return true
  const { key, closing, node } = without
  const why = closing ? '未移除' : card(key)?.notMade ? '未保存' : '已关闭'
  toast(`${closing ?? readWords(node)?.name} ${why}，未${then}`)
  return false
}

/** Gives up what was added as `key`, or the words on it the kernel did not take. One asked for is taken off once made. */
export function dropAdded(store: Store, key: string): void {
  const { asks, id, node, notMade } = store.state.added.find((a) => a.key === key) ?? {}
  const name = readWords(node)?.name
  if (name && asks && id === undefined && !notMade) change(store, key, { node: undefined, closing: name, begun: begin(store) })
  else drop(store, key)
}

/** Has text `id` say `text`, which the person began to make of `was`. */
export const setText = (store: Store, id: string, text: string, was: string) =>
  changeCards(store, [{ id, params: { text }, was: { text: was } }])
