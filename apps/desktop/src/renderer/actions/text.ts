/**
 * Texts on the canvas, which people know as 提示词片段: words written once, which pictures add to their prompt at their
 * 文本 port. And notes, words people leave for each other, which feed nothing.
 */
import type { NodeRecord } from '@picreation/core'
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
import type { Store } from '../store'
import { register } from '../unsaved'
import { withAdded, type Added } from './added'
import { send, type Refusal } from './commands'
import { allRects } from './image'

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
  return add(store, text, 'canvas.paste', {
    nodes: [{ key: 'text', ...text }],
    edges: [{ from: 'text', to: id, port: PROMPT, fromPort: TEXT_OUT, mode: NEW_TEXT_MODE, ...(replace && { replace }) }],
  })
}

/** Has `node`, a text or a note, stand on the canvas at once, and asks the kernel for it by `command`. */
function add(store: Store, node: Omit<NodeRecord, 'id'>, command: string, args: unknown): string {
  const key = randomId()
  const { nodes } = store.state.doc
  store.set({ added: [...store.state.added, { key, asks: { command, args, id: randomId() }, node: { ...node, id: key } }] })
  const card = () => store.state.added.find((a) => a.key === key)
  // The page going, or another project opening, would leave behind what is written on it.
  const kept = register({
    left: () =>
      readWords(card()?.node)?.text.trim() ? `${String(node.params.name)}：${store.state.online ? '未保存' : '未连接'}` : undefined,
    save: async () => {
      if (card()?.notMade) void ask(store, key)
      await store.until(() => !card()?.node || !!card()?.notMade)
      return !card()?.node
    },
  })
  // The document may show it before the answer comes, or where none does.
  const heard = store.subscribe(() => {
    const { doc, added } = store.state
    const { id, node: drawn } = card() ?? {}
    if (drawn && id === undefined) {
      const { x, y } = node.position
      const made = Object.values(doc.nodes).find(
        (n) => n.type === node.type && n.position.x === x && n.position.y === y && !nodes[n.id] && !added.some((a) => a.id === n.id),
      )
      if (made) settle(store, key, made.id)
    } else if (drawn && id !== undefined && !doc.nodes[id]) change(store, key, { node: undefined, notMade: undefined })
    else if (!drawn) {
      heard()
      kept()
    }
  })
  void ask(store, key)
  return key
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
  if (id === undefined) return void (await send(asks.command, asks.args, undefined, undefined, undefined, asks.id, refused))
  if (!(await setText(store, id, readWords(node)?.text ?? '', refused))) return
  await store.caughtUp()
  // Written on since, it waits for the newer words.
  if (card()?.node === node) change(store, key, { node: undefined, notMade: undefined })
}

const change = (store: Store, key: string, patch: Partial<Added>) =>
  store.set({ added: store.state.added.map((a) => (a.key === key ? { ...a, ...patch } : a)) })

/** The document has what was added as `key`, as node `id`: it goes on by that, and what was written on it is sent. */
function settle(store: Store, key: string, id: string): void {
  const { added, growing, writeText } = store.state
  const node = added.find((a) => a.key === key)?.node
  const written = !!readWords(node)?.text
  store.set({
    added: added.map((a) => (a.key === key ? { ...a, id, node: written ? node : undefined, notMade: undefined } : a)),
    growing: growing?.id === key ? { ...growing, id } : growing,
    writeText: writeText === key ? id : writeText,
  })
  if (written) void ask(store, key)
}

/** Takes the words written on what was added as `key` and the document does not have as its card shows it. */
export function writeAdded(store: Store, key: string, text: string): void {
  const { id, node } = store.state.added.find((a) => a.key === key) ?? {}
  if (node) change(store, key, { node: { ...node, params: { ...node.params, text } } })
  if (id !== undefined) void (node ? ask(store, key) : setText(store, id, text))
}

/** Gives up what was added as `key` and not made. */
export const dropAdded = (store: Store, key: string): void => store.set({ added: store.state.added.filter((a) => a.key !== key) })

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
