/**
 * Texts on the canvas, which people know as 提示词片段: words written once, which pictures add to their prompt at their
 * 文本 port. And notes, words people leave for each other, which feed nothing.
 */
import type { NodeRecord, ProjectDocument } from '@picreation/core'
import { nodeRect, PROMPT, readImage, replacedLine } from '@picreation/kernel/shared/image'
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
import { personOf, type Store } from '../store'
import { toast } from '../toast'
import { register } from '../unsaved'
import { allRects, awaitedBy, begin, came, withAdded, type Added } from './added'
import { remove, send, undoStep, type Refusal } from './commands'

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
  const params: TextParams = { name, text: '' }
  const box = textBox(params.text)
  // The room hangs below the card, so its middle is that far below the card's for the card to be centred on `at`.
  const middle = clearSpot({ x: at.x, y: at.y + (TEXT_ROOM.h - box.h) / 2 }, TEXT_ROOM, allRects(store), view)
  const node = { type, position: { x: middle.x - box.w / 2, y: middle.y - TEXT_ROOM.h / 2 }, params }
  const key = add(store, node, 'node.create', node)
  if (view && !seenIn({ ...node.position, ...TEXT_ROOM }, view)) store.set({ bringIntoSight: { ids: [key], clear: null } })
  return key
}

/**
 * Adds an empty text left of picture `id` whose words go after the picture's own prompt, in place of the text there if
 * there is one, as one undo step: the words to write once and add to other pictures too. What the new text goes by, as
 * `createText` says it, or null where the picture takes none.
 */
export function textFor(store: Store, id: string): string | null {
  const node = store.state.doc.nodes[id]
  const p = readImage(node)
  if (!node || !p?.recipe) return null
  const r = nodeRect(node, p)
  const params: TextParams = { name: nextTextName(drawn(store)), text: '' }
  const box = textBox(params.text)
  const text = { type: TEXT, position: { x: r.x - box.w - 120, y: r.y + r.h / 2 - box.h / 2 }, params }
  const replace = replacedLine(store.state.doc, id, PROMPT)?.id
  const edges = [{ from: 'text', to: id, port: PROMPT, fromPort: TEXT_OUT, mode: NEW_TEXT_MODE, ...(replace && { replace }) }]
  return add(store, text, 'canvas.paste', { nodes: [{ key: 'text', ...text }], edges }, id)
}

/** The keys of what this page goes on with. What else is in `State.added` was left before (`keepStart`). */
const followed = new Set<string>()

/** Has `node`, a text or a note, stand on the canvas at once, and asks the kernel for it by `command`; it `feeds` that picture. */
function add(store: Store, node: Omit<NodeRecord, 'id'>, command: string, args: unknown, feeds?: string): string {
  const key = randomId()
  followed.add(key)
  store.set({
    added: [...store.state.added, { key, asks: { command, args, id: randomId() }, feeds, begun: begin(store), node: { ...node, id: key } }],
  })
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
      const words = readWords(card()?.node)
      return words?.text.trim() ? `${words.name}：${store.state.online ? '未保存' : '未连接'}` : undefined
    },
    save: async () => {
      if (card()?.notMade) void ask(store, key)
      await store.until(() => !card()?.node || !!card()?.notMade)
      return !card()?.node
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
    } else if (!doc.nodes[id]) change(store, key, { node: undefined, notMade: undefined })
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
    else change(store, key, { ...(made && { id: made.id }), notMade: { said: '文字未保存，请重试', retry: () => void ask(store, key) } })
    hear()
  }
  hear()
  store.subscribe(hear)
}

/**
 * Asks the kernel for what was added as `key`, in the same words and under the same id each time, so that it is made
 * once though an answer was lost; or once it is made, to take the words written on it.
 */
async function ask(store: Store, key: string): Promise<void> {
  const card = () => store.state.added.find((a) => a.key === key)
  const { asks, id, node } = card() ?? {}
  if (!asks || !node) return
  change(store, key, { notMade: undefined })
  const refused = (why: Refusal) => {
    const now = card()
    if (now?.node && now.id === id) change(store, key, { notMade: { ...why, retry: () => void ask(store, key) } })
  }
  if (id === undefined) {
    const outcome = await send(asks.command, asks.args, undefined, undefined, undefined, asks.id, refused)
    if (!outcome.ok) return card()?.closing ? drop(store, key) : undefined
    const { id: one, ids } = outcome.result as { id?: string; ids?: string[] }
    const made = one ?? ids?.[0] ?? ''
    await store.caughtUp()
    const words = readWords(store.state.doc.nodes[made])?.text
    const now = card()
    if (now?.closing) {
      // Its step may have put it in the place of a text that fed the picture, which only comes back with the step.
      const { edges = [] } = asks.args as { edges?: { replace?: string }[] }
      const isNewest = store.state.history.undoRev === outcome.rev
      if (words === '') await (isNewest || edges.some((e) => e.replace) ? undoStep(store, outcome.rev) : remove([made]))
      await store.caughtUp()
      // Someone may have written on it, or a later step be in the way.
      return store.state.doc.nodes[made] ? change(store, key, { id: made, closing: undefined }) : drop(store, key)
    }
    // None as someone else signs in: it is its person's to come back to.
    if (!now?.node || now.id !== undefined) return
    if (words === '' || (words !== undefined && words === readWords(now.node)?.text)) return settle(store, key, made)
    // Deleted or written on by the time the page heard: asked for again, it is another.
    change(store, key, { asks: { ...asks, id: randomId() } })
    return refused({ said: words === undefined ? '内容已被删除，请重试' : '内容已被修改，请重试' })
  }
  if (!(await setText(store, id, readWords(node)?.text ?? '', refused))) return
  await store.caughtUp()
  // Written on since, it waits for the newer words.
  if (card()?.node === node) change(store, key, { node: undefined, notMade: undefined })
}

const drop = (store: Store, key: string) => store.set({ added: store.state.added.filter((a) => a.key !== key) })

const change = (store: Store, key: string, patch: Partial<Added>) =>
  store.set({ added: store.state.added.map((a) => (a.key === key ? { ...a, ...patch } : a)) })

/** The document has what was added as `key`, as node `id`: it goes on by that, and what was written on it is sent. */
function settle(store: Store, key: string, id: string): void {
  const { added, growing, writeText } = store.state
  const { node, begun } = added.find((a) => a.key === key) ?? {}
  const written = !!readWords(node)?.text
  store.set({
    added: added.map((a) => (a.key === key ? { ...a, id, node: written ? node : undefined, notMade: undefined } : a)),
    growing: growing?.id === key ? { ...growing, id } : growing,
    writeText: writeText === key ? id : writeText,
  })
  if (begun) came(store, begun)
  if (written) void ask(store, key)
}

/** Takes the words written on what was added as `key` and the document does not have as its card shows it. */
export function writeAdded(store: Store, key: string, text: string): void {
  const { id, node } = store.state.added.find((a) => a.key === key) ?? {}
  if (node) change(store, key, { node: { ...node, params: { ...node.params, text } } })
  if (id !== undefined) void (node ? ask(store, key) : setText(store, id, text))
}

/**
 * Waits until the kernel has the words on the texts added here that cards `ids` are made with (`awaitedBy`); whether it
 * has, and those closed are off again. Where it does not get them, a toast says so and what does not happen then; to
 * someone else who has signed in meanwhile, it is not said.
 */
export async function textsSaved(store: Store, ids: readonly string[], then: string): Promise<boolean> {
  const person = personOf(store.state)
  const card = (key: string) => store.state.added.find((a) => a.key === key)
  for (let waits = awaitedBy(store.state, ids); waits.length; waits = awaitedBy(store.state, ids)) {
    const lost = () =>
      waits.find(({ key, closing }) => {
        const { id = '', node, notMade } = card(key) ?? {}
        if (closing) return !!id
        return node ? notMade : !store.state.doc.nodes[id]
      })
    await store.until(() => !!lost() || waits.every(({ key, closing }) => !(closing ? card(key) : card(key)?.node)))
    if (personOf(store.state) !== person) return false
    const without = lost()
    if (without) {
      const { closing, node } = without
      toast(`${closing ? `${closing} 未移除` : `${readWords(node)?.name} 未保存`}，未${then}`)
      return false
    }
  }
  return true
}

/** Gives up what was added as `key`, or the words on it the kernel did not take. One on its way is taken off once made. */
export function dropAdded(store: Store, key: string): void {
  const { id, node, notMade } = store.state.added.find((a) => a.key === key) ?? {}
  const name = readWords(node)?.name
  if (name && id === undefined && !notMade) change(store, key, { node: undefined, closing: name, begun: begin(store) })
  else drop(store, key)
}

/** The words each text was last sent with, until the page's copy of the document shows them, as `sentPrompts` keeps. */
const sentTexts = new Map<string, string>()

/** Text `id`'s words as last written: a run that takes them, asked for as its field is left, reads them from here. */
export const latestText = (store: Store, id: string): string => sentTexts.get(id) ?? readWords(store.state.doc.nodes[id])?.text ?? ''

/** Gives text `id` the words `text`; whether the kernel took them. Why not is for `refused` to say, else a toast says it. */
export async function setText(store: Store, id: string, text: string, refused?: (why: Refusal) => void): Promise<boolean> {
  sentTexts.set(id, text)
  const { ok } = await send('node.setParams', { id, params: { text } }, undefined, undefined, undefined, undefined, refused)
  void store.caughtUp().then(() => {
    if (sentTexts.get(id) === text) sentTexts.delete(id)
  })
  return ok
}
