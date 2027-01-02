/**
 * The conversation each person has with the built-in agent in a project: what they wrote and what it said, as it was
 * said. It is kept beside their private notes in the kernel's data folder, never in the project, so neither a bundle nor
 * a share link carries it, and it goes where the project goes on this machine.
 */
import { createHash } from 'node:crypto'
import { mkdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { privateProjectFolder } from './projectFiles'
import { withoutSecrets } from './said'
import { keyFile, machineVault } from './secrets'
import type { Session } from './session'
import { messageOf } from './shared/reason'
import { KernelError } from './shared/rpc'
import { spoken, type TalkEnd, type TalkNews, type TalkPart, type TalkTurn } from './shared/talk'

/**
 * The turns kept, and the characters and parts of one. The file is written whole, so it may not grow for as long as the
 * project lives: beyond these the oldest go, but never what the person asked.
 */
const TURNS = 200
const TURN_TEXT = 60_000
const TURN_PARTS = 400
/** Live words reach the pages this often at most: faster than anyone reads, and far fewer than the model's tokens. */
const TELL_MS = 100
/** Batch live updates between the question, its sharing decision and the turn's end, as each write derives a key anew. */
const KEEP_MS = 2_000
/** How much of earlier turns a model that was not there is told. */
const RECAP = 6_000
/** What is left of a line cut shorter than this says nothing. */
const SHORTEST = 200
const CUT_SHORT = 'PiCreation 关闭时这一轮还没做完'
const UNREADABLE = '无法读取和小派的对话。清空对话后可以重新开始'
const SET_ASIDE = '之前的对话已损坏，无法读取。直接说话就会重新开始'

/** A turn with what only the kernel knows of it. */
interface Kept extends TalkTurn {
  /** Whose device asked for it (`holderOf`). */
  holder: string
  /** It may read private memories, or that is not known yet, so its words stay with that device. */
  private?: true
  /** Another project can withdraw a personal preference while this conversation is closed. */
  learningRevision?: number
  /** The person took a memory back since; no model is told these words again. */
  forgotten?: true
}

interface Thread {
  turns: Kept[]
  /** What the model is saying right now, by turn. */
  live: Map<string, string>
  loaded: Promise<void>
  /** Why what was kept cannot be shown, in words for the person. */
  lost?: string
  /** The disk or the key failed, not the file, so that is left as it is until the person clears the conversation. */
  unreadable?: true
  saving: Promise<void>
  /** A write is waiting that will take what changes until it starts. */
  waiting?: NodeJS.Timeout
}

const hiddenOf = ({ turn, at, ended }: TalkTurn): TalkTurn => ({
  turn,
  at,
  parts: [],
  hidden: true,
  ...(ended && { ended: { at: ended.at, outcome: ended.outcome } }),
})

/** The private turns behind those in news, which `talkFor` gives to the device that asked alone. */
const privateTurns = new WeakMap<TalkTurn, { holder: string; turn: TalkTurn }>()

/** `news` as `holder` may read it. */
export function talkFor(news: TalkNews, holder: string): TalkNews {
  const held = news.turn && privateTurns.get(news.turn)
  return held && held.holder === holder ? { ...news, turn: held.turn } : news
}

export class AgentTalk {
  readonly #dataDir: string
  /** Beside the files and not of this machine, as a server's data goes on in a new container. */
  readonly #key: () => Promise<string>
  readonly #emit: (news: TalkNews) => void
  readonly #warn: (message: string) => void
  readonly #threads = new WeakMap<Session, Map<string, Thread>>()
  readonly #telling = new Map<string, NodeJS.Timeout>()

  constructor(dataDir: string, emit: (news: TalkNews) => void, warn: (message: string) => void) {
    this.#dataDir = dataDir
    this.#key = keyFile(join(dataDir, 'agent-talk.key'))
    this.#emit = emit
    this.#warn = warn
  }

  /** The conversation of `account`, as their device `holder` may read it. */
  async read(session: Session, account: string, holder: string): Promise<TalkTurn[]> {
    const thread = this.#thread(session, account)
    await thread.loaded
    if (thread.lost && !thread.turns.length) throw new KernelError('unavailable', thread.lost)
    return thread.turns.map((kept) => (kept.private && kept.holder !== holder ? hiddenOf(kept) : this.#shown(thread, kept)))
  }

  /** Answers once what the person said is on disk, or that failed, which is no reason to do nothing. */
  begin(session: Session, account: string, turn: Pick<Kept, 'turn' | 'holder' | 'pointed' | 'forgotten'>, first: TalkPart): Promise<void> {
    const thread = this.#thread(session, account)
    forgetPointed(thread.turns)
    const { pointed, ...rest } = turn
    const isClean = pointed && isDeepStrictEqual(pointed.passage?.text, pointed.passage && withoutSecrets(pointed.passage.text))
    thread.turns.push({
      ...rest,
      ...(isClean && { pointed: { ...pointed, ...(pointed.chips && { chips: pointed.chips.map(withoutSecrets) }) } }),
      at: Date.now(),
      parts: [clean(first)],
      private: true,
    })
    if (thread.turns.length > TURNS) thread.turns.splice(0, thread.turns.length - TURNS)
    this.#tell(session, account, turn.turn)
    return this.#keep(session, account)
  }

  /** The turn reads no private memories, so the person's other devices may show its words too. */
  async share(session: Session, account: string, turn: string): Promise<void> {
    const kept = this.#find(session, account, turn)
    if (!kept) return
    delete kept.private
    await this.#keep(session, account)
    this.#tell(session, account, turn)
  }

  add(session: Session, account: string, turn: string, part: TalkPart): void {
    const kept = this.#find(session, account, turn)
    if (!kept) return
    // What the person adds while it speaks stands before its message, which goes on whole.
    if (part.is === 'did') this.#close(session, account, kept)
    push(kept, part)
    this.#changed(session, account, turn)
  }

  /** The model's current message so far. */
  saying(session: Session, account: string, turn: string, text: string): void {
    const thread = this.#thread(session, account)
    if (!this.#find(session, account, turn)) return
    thread.live.set(turn, text)
    if (this.#telling.has(turn)) return
    this.#telling.set(
      turn,
      setTimeout(() => this.#tell(session, account, turn), TELL_MS),
    )
  }

  /** The message is whole. */
  said(session: Session, account: string, turn: string): void {
    const kept = this.#find(session, account, turn)
    if (!kept) return
    this.#close(session, account, kept)
    this.#changed(session, account, turn)
  }

  /** What it last said in `turn`, where every device of the person may read that. */
  last(session: Session, account: string, turn: string): string | undefined {
    const kept = this.#find(session, account, turn)
    const said = kept?.private ? undefined : kept?.parts.findLast(({ is }) => is === 'said')
    return said && 'text' in said ? said.text : undefined
  }

  /** The message is said anew, as after a broken connection. */
  unsay(session: Session, account: string, turn: string): void {
    this.#thread(session, account).live.delete(turn)
    this.#tell(session, account, turn)
  }

  /** Keeps the words a stopped or failed message had got to; in a project that is `closing`, answers once they are on disk. */
  async settle(session: Session, account: string, turn: string, closing: boolean): Promise<void> {
    const kept = this.#find(session, account, turn)
    if (!kept) return
    this.#close(session, account, kept)
    this.#tell(session, account, turn)
    if (closing) await this.#write(session, account)
  }

  end(session: Session, account: string, turn: string, ended: TalkEnd): void {
    const kept = this.#find(session, account, turn)
    if (!kept) return
    const { message, detail, ...rest } = ended
    kept.ended = {
      ...rest,
      ...(message !== undefined && { message: withoutSecrets(message) }),
      ...(detail !== undefined && { detail: withoutSecrets(detail) }),
    }
    this.#tell(session, account, turn)
    void this.#keep(session, account)
  }

  /** What is known of a turn's end by now, as after the person took the film as it is. */
  correct(session: Session, account: string, turn: string, facts: Pick<TalkEnd, 'outcome' | 'message' | 'notes' | 'exportId'>): void {
    const was = this.#find(session, account, turn)?.ended
    if (!was) return
    const { message: _message, notes: _notes, exportId: _exportId, ...rest } = was
    const now = { ...rest, ...facts }
    if (!isDeepStrictEqual(now, was)) this.end(session, account, turn, now)
  }

  /** Deletes the conversation but for the turns `running` still adds to. */
  async clear(session: Session, account: string, running: ReadonlySet<string>): Promise<void> {
    const thread = this.#thread(session, account)
    await thread.loaded
    thread.turns = thread.turns.filter(({ turn }) => running.has(turn))
    delete thread.lost
    delete thread.unreadable
    const kept = thread.turns.map(({ turn }) => turn)
    this.#emit({ documentId: session.documentId, account, turn: null, kept })
    await this.#write(session, account)
    await rm(asideOf((await this.#file(session, account)).file), { force: true })
  }

  /** A resumed task starts without a recap, but its answer still belongs to the context it used. */
  usedNotes(session: Session, account: string, turn: string, revision: number) {
    const current = this.#find(session, account, turn)
    if (current) current.learningRevision = revision
  }

  /** The words of `holder`'s private turns are told to no model again. */
  async forget(session: Session, account: string, holder: string): Promise<void> {
    const thread = this.#thread(session, account)
    await thread.loaded
    for (const kept of thread.turns) if (kept.private && kept.holder === holder) kept.forgotten = true
    await this.#write(session, account)
  }

  /**
   * What was said in the turns before `turn` that are not in `known`, newest kept, for a model that was not there; and
   * the turns that are not to be told again, those left out for room included, which would come after newer ones. One
   * still running is told again with its end.
   */
  async recap(
    session: Session,
    account: string,
    holder: string,
    turn: string,
    known: ReadonlySet<string>,
    revision?: number,
  ): Promise<{ lines: string[]; told: string[] }> {
    const thread = this.#thread(session, account)
    await thread.loaded
    const lines: string[] = []
    let left = RECAP
    const missed = thread.turns.filter(
      (kept) =>
        kept.turn !== turn &&
        !known.has(kept.turn) &&
        !kept.forgotten &&
        (!kept.private || (kept.holder === holder && revision !== undefined && kept.learningRevision === revision)),
    )
    const told = missed.filter(({ ended }) => ended).map((kept) => kept.turn)
    for (const kept of missed.toReversed()) {
      for (const part of kept.parts.toReversed()) {
        if (!('text' in part)) continue
        const line = `${part.is === 'said' ? 'you' : 'person'}: ${part.text}`
        // The newest may be longer than all there is room for; how it began and ended says more than nothing.
        if (line.length > left) return { lines: [...lines, ...(left > SHORTEST ? [middleCut(line, left)] : [])].toReversed(), told }
        left -= line.length
        lines.push(line)
      }
    }
    return { lines: lines.toReversed(), told }
  }

  #thread(session: Session, account: string): Thread {
    let threads = this.#threads.get(session)
    if (!threads) this.#threads.set(session, (threads = new Map()))
    const known = threads.get(account)
    if (known) return known
    const thread: Thread = { turns: [], live: new Map(), loaded: Promise.resolve(), saving: Promise.resolve() }
    thread.loaded = this.#load(session, account).then(
      (turns) => {
        thread.turns.unshift(...turns)
        forgetPointed(thread.turns.slice(0, -1))
        // The questions that lapsed are forgotten with the next change of theirs.
        if (turns.some(({ lapsed }) => lapsed)) void this.#keep(session, account)
      },
      async (error: unknown) => {
        // A failed read or key is no fault of the file, which may open next time.
        thread.unreadable = true
        thread.lost = UNREADABLE
        if (error instanceof Damaged) {
          const { file } = await this.#file(session, account)
          await rename(file, asideOf(file)).then(
            () => {
              delete thread.unreadable
              thread.lost = SET_ASIDE
            },
            (failed: unknown) => this.#warn(`could not set a damaged conversation aside: ${messageOf(failed)}`),
          )
        }
        // The reason can quote the private text.
        this.#warn(`could not read a conversation with the agent: ${messageOf(error)}`)
      },
    )
    threads.set(account, thread)
    return thread
  }

  #find(session: Session, account: string, turn: string): Kept | undefined {
    return this.#thread(session, account).turns.findLast((kept) => kept.turn === turn)
  }

  /** Ends the message being said, which then stands as it is. */
  #close(session: Session, account: string, kept: Kept): void {
    const { live } = this.#thread(session, account)
    const text = spoken(live.get(kept.turn) ?? '')
    live.delete(kept.turn)
    if (text.trim()) push(kept, { is: 'said', text })
  }

  #shown({ live }: Thread, kept: Kept): TalkTurn {
    const { turn, at, parts, ended, pointed, trimmed, lapsed } = kept
    const text = spoken(live.get(turn) ?? '')
    return {
      turn,
      at,
      parts: text.trim() ? [...parts, clean({ is: 'said', text })] : parts.slice(),
      ...(trimmed && { trimmed }),
      ...(lapsed && { lapsed }),
      ...(ended && { ended, ...(pointed && { pointed }) }),
    }
  }

  #tell(session: Session, account: string, turn: string): void {
    clearTimeout(this.#telling.get(turn))
    this.#telling.delete(turn)
    const kept = this.#find(session, account, turn)
    if (!kept || session.closed) return
    let shown = this.#shown(this.#thread(session, account), kept)
    if (kept.private) {
      const hidden = hiddenOf(kept)
      privateTurns.set(hidden, { holder: kept.holder, turn: shown })
      shown = hidden
    }
    this.#emit({ documentId: session.documentId, account, turn: shown })
  }

  #changed(session: Session, account: string, turn: string): void {
    this.#tell(session, account, turn)
    const thread = this.#thread(session, account)
    if (thread.waiting) return
    thread.waiting = setTimeout(() => void this.#keep(session, account), KEEP_MS)
    thread.waiting.unref()
  }

  /** A project that is closing waits for `settle`; a turn left without its end reads as cut short. */
  #keep(session: Session, account: string): Promise<void> {
    return session
      .alongside(() => this.#write(session, account))
      .catch((error: unknown) => {
        if (!session.closed && !(error instanceof KernelError)) this.#warn(`could not keep a conversation: ${messageOf(error)}`)
      })
  }

  async #file(session: Session, account: string) {
    const folder = join(await privateProjectFolder(this.#dataDir, session.project.dir), 'agent-talk')
    const who = createHash('sha256').update(account).digest('hex')
    return { folder, file: join(folder, `${who}.bin`), who }
  }

  async #load(session: Session, account: string): Promise<Kept[]> {
    const { file, who } = await this.#file(session, account)
    const key = await this.#key()
    const turns = await machineVault(file, async () => key)
      .load()
      .then((kept) => JSON.parse(kept[who]?.['turns'] ?? '[]') as Kept[])
      .catch((error: unknown) => {
        if (error instanceof Error && 'syscall' in error) throw error
        throw new Damaged(error instanceof SyntaxError ? 'not valid JSON' : messageOf(error))
      })
    return turns.map((kept) => ({
      ...kept,
      ...(session.questions?.lapsed.has(kept.turn) && { lapsed: true }),
      ended: kept.ended ?? { at: kept.at, outcome: 'aborted', message: CUT_SHORT },
    }))
  }

  #write(session: Session, account: string): Promise<void> {
    const thread = this.#thread(session, account)
    clearTimeout(thread.waiting)
    delete thread.waiting
    const write = thread.saving.then(async () => {
      await thread.loaded
      if (thread.unreadable) return
      const { folder, file, who } = await this.#file(session, account)
      if (!thread.turns.length) return rm(file, { force: true })
      await mkdir(folder, { recursive: true, mode: 0o700 })
      await machineVault(file, this.#key).save({ [who]: { turns: JSON.stringify(thread.turns) } })
    })
    thread.saving = write.catch(() => undefined)
    return write
  }
}

/** What was read is no conversation: cut short, changed, or made with another key. */
class Damaged extends Error {}

const asideOf = (file: string) => `${file}.damaged`

const middleCut = (text: string, most: number) => {
  const half = Math.floor((most - 1) / 2)
  return `${text.slice(0, half)}…${text.slice(-half)}`
}

/** Nothing is kept or shown with a key in it, whether the person pasted it or the model read it somewhere. */
const clean = <P extends TalkPart>(part: P): P =>
  'text' in part
    ? {
        ...part,
        text: withoutSecrets(part.text),
        ...(part.is === 'asked' && part.with && { with: part.with.map((chip) => withoutSecrets(chip)) }),
      }
    : part

/** What a turn pointed at can hold a long passage, and only the last turn is ever asked again. */
function forgetPointed(earlier: readonly Kept[]): void {
  for (const kept of earlier) delete kept.pointed
}

const sizeOf = (part: TalkPart) => ('text' in part ? part.text.length : 0)

function push(kept: Kept, part: TalkPart): void {
  const last = clean(part)
  // One message alone may be longer than a turn is to be.
  kept.parts.push(sizeOf(last) > TURN_TEXT && 'text' in last ? { ...last, text: `${last.text.slice(0, TURN_TEXT)}…` } : last)
  let size = kept.parts.reduce((sum, one) => sum + sizeOf(one), 0)
  while (kept.parts.length > TURN_PARTS || size > TURN_TEXT) {
    const oldest = kept.parts.findIndex(({ is }) => is === 'said' || is === 'did')
    if (oldest < 0 || oldest === kept.parts.length - 1) return
    size -= sizeOf(kept.parts.splice(oldest, 1)[0]!)
    kept.trimmed = true
  }
}
