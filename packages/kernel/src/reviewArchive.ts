/** Local to the reviewer. A project or conversation cannot supply a decision or replay one. */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { accountOf, requireScope } from './auth'
import { writeAtomic } from './project'
import { privateProjectFolder } from './projectFiles'
import type { Session } from './session'
import type { CutPreview, CutVisit } from './shared/cutDesk'
import { filmRecords, readFilm, type Episode } from './shared/film'
import { boxSchema } from './shared/finish'
import { followCut } from './shared/followCut'
import { NOTHING_OFFERED, type Offering } from './shared/image'
import { sourceAt } from './shared/retime'
import {
  reviewPrompt,
  type ReviewHistory,
  type ReviewNote,
  type ReviewNoteAction,
  type ReviewSubmission,
  type ReviewTarget,
} from './shared/reviewArchive'
import { reviewFrame, reviewPlace } from './shared/reviews'
import { KernelError, type CallContext } from './shared/rpc'
import { clipAt, cutSchema, endOf, filmLength, playedCut, type Cut, type PlayedCut } from './shared/timeline'

const MAX_RECORDS = 32
const MAX_NOTES = 1000
const number = z.int().nonnegative()
const id = z.string().min(1)
const span = z.strictObject({ start: number, frames: number }).optional()
const mark = z.strictObject({
  item: id,
  track: z.enum(['picture', 'overlay', 'captions', 'sound', 'cut']),
  kind: z.enum(['add', 'remove', 'move', 'replace', 'change']),
  name: z.string(),
  detail: z.string(),
  before: span,
  after: span,
})
const visitSchema = z.strictObject({
  id,
  episodeId: id,
  cutId: id,
  name: id,
  title: z.string(),
  reason: z.string(),
  rev: number,
  state: z.enum(['applied', 'skipped']),
  groups: z.array(z.strictObject({ id, label: z.string(), marks: z.array(mark), linked: z.string().optional() })),
  applied: z.array(id),
  atomic: z.string().optional(),
})
const previewSchema = z.strictObject({ before: cutSchema, after: cutSchema })
const record = z.strictObject({ id: z.uuid(), at: number, turn: id, visit: visitSchema, decision: z.string().optional() })
const note = z.strictObject({
  id: z.uuid(),
  at: number,
  frame: number,
  text: z.string().min(1).max(4000),
  box: boxSchema.optional(),
  sent: z.boolean().optional(),
  place: filmRecords.review.pick({ time: true, clip: true }),
  sample: z.number().optional(),
  layers: z.string().optional(),
})
const history = z.strictObject({ notes: z.array(note).max(MAX_NOTES), records: z.array(record).max(MAX_RECORDS) })
type Book = z.infer<typeof history>
const stale = () => new KernelError('conflict', '项目、剪辑或批注已变更，请刷新后再试')
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function owner({ principal }: CallContext) {
  requireScope(principal, 'edit')
  if (principal?.kind === 'agent') throw new KernelError('forbidden', '请在自己的项目页面批注')
  return JSON.stringify([accountOf(principal), principal?.kind ?? 'owner', principal?.id ?? 'owner'])
}

function locate(session: Session, { episodeId, cutId }: ReviewTarget) {
  const { document } = session.bus
  const episode = readFilm(document.nodes).film.episodes.find((e) => e.id === episodeId)
  const stored = episode?.cuts.find((c) => c.id === cutId)
  if (!episode || !stored) throw stale()
  return { document, episode, stored }
}

/** A caption, sound or overlay can be the only thing at this point, beyond the end of the main picture. */
function anchor(played: PlayedCut, frame: number) {
  const clip = clipAt(played.clips, frame)
  const here = (item: { start: number; frames: number }) => item.start <= frame && frame < endOf(item)
  const layers: [string, string, number?][] = []
  for (const item of played.overlays ?? []) {
    if (here(item))
      layers.push([item.id, item.source.asset, item.source.kind === 'video' ? sourceAt(item, frame - item.start) / played.fps : undefined])
  }
  if (!clip) {
    for (const sound of played.sounds)
      if (here(sound)) layers.push([sound.id, sound.source.asset, sourceAt(sound, frame - sound.start) / played.fps])
    for (const caption of played.captions) if (here(caption)) layers.push([caption.id, caption.text])
  }
  return {
    ...(clip?.source?.kind === 'video' && { sample: sourceAt(clip, frame - clip.start) / played.fps }),
    ...(layers.length && { layers: digest(layers) }),
  }
}

function resolve(notes: Book['notes'], episode: Episode, cut: Cut, played: PlayedCut): ReviewNote[] {
  const length = filmLength(played)
  const clips = new Map(played.clips.map((clip) => [clip.id, clip]))
  return notes.map(({ place, sample, layers, ...item }) => {
    const saved = place.clip
    const clip = saved && clips.get(saved.id)
    // Shared comments can follow a replacement or the nearest surviving picture. A private instruction cannot.
    if (saved && (!clip || saved.file !== clip.source?.asset || saved.shot !== clip.shotId)) return { ...item, stale: true }
    const frame = clip ? clip.start + reviewFrame(place, { fps: cut.fps, clips: [clip] }, episode) : reviewFrame(place, cut, episode)
    if (frame >= length || (!saved && clipAt(played.clips, frame))) return { ...item, stale: true }
    const now = anchor(played, frame)
    const moved =
      sample === undefined || now.sample === undefined ? sample !== now.sample : Math.abs(sample - now.sample) * cut.fps > 0.5 + 1e-6
    if (layers !== now.layers || moved) return { ...item, stale: true }
    return { ...item, frame }
  })
}

async function load(file: string): Promise<Book> {
  try {
    return history.parse(JSON.parse(await readFile(file, 'utf8')))
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return { notes: [], records: [] }
    throw new KernelError('unavailable', '无法读取本机的批注与改动记录，请检查存储和文件权限', { cause })
  }
}

export class ReviewArchive {
  readonly #root: string
  readonly #catalog: (account: string) => Offering
  readonly #checkPage?: (target: ReviewTarget, caller: CallContext) => void
  #tail = Promise.resolve()

  constructor(
    dataDir: string,
    catalog: (account: string) => Offering = () => NOTHING_OFFERED,
    checkPage?: (target: ReviewTarget, caller: CallContext) => void,
  ) {
    this.#root = dataDir
    this.#catalog = catalog
    this.#checkPage = checkPage
  }

  async #access<T>(
    session: Session,
    caller: CallContext,
    target: ReviewTarget,
    mode: 'read' | 'note' | 'record' | 'submit',
    run: (book: Book, folder: string, save: (rollback?: boolean) => Promise<void>, check: () => void) => Promise<T> | T,
  ): Promise<T> {
    const who = owner(caller)
    const { documentId, episodeId, cutId } = target
    const { rev } = session.bus
    if (session.documentId !== documentId) throw stale()
    return session.alongside((ending) => {
      const check = () => {
        if (session.documentId !== documentId || who !== owner(caller)) throw stale()
        if (mode === 'record') return
        if (mode === 'submit') requireScope(caller.principal, 'own')
        if (ending.aborted || session.bus.rev !== rev) throw stale()
        this.#checkPage?.(target, caller)
      }
      // Capture this commit's save synchronously. Once committed, a later edit or page close must not drop its receipt.
      const saved = mode === 'record' ? session.written(rev) : undefined
      const task = Promise.allSettled([this.#tail, saved])
        .then(async ([, write]) => {
          if (write.status === 'rejected')
            throw new KernelError('unavailable', '时间线已更新，但项目保存失败。请检查磁盘和写入权限。', { cause: write.reason })
          check()
          const root = await privateProjectFolder(this.#root, session.project.dir)
          const folder = join(root, 'review-archive', digest([who, episodeId, cutId]))
          const file = join(folder, 'history.json')
          const book = await load(file)
          check()
          const save = async (rollback = false) => {
            if (mode === 'note') await mkdir(folder, { recursive: true, mode: 0o700 })
            if (!rollback) check()
            await writeAtomic(file, JSON.stringify(book), 0o600)
          }
          const result = await run(book, folder, save, check)
          // Submission checks immediately before starting. A later change cannot revoke a turn that already started.
          if (mode !== 'submit') check()
          return result
        })
        .catch((cause: unknown) => {
          if (cause instanceof KernelError) throw cause
          throw new KernelError('unavailable', '无法访问本机的批注与改动记录，请检查磁盘空间和文件权限', { cause })
        })
      this.#tail = task.then(
        () => undefined,
        () => undefined,
      )
      return task
    })
  }

  list(session: Session, caller: CallContext, target: ReviewTarget): Promise<ReviewHistory> {
    return this.#access(session, caller, target, 'read', ({ notes, records }) => {
      const { document, episode, stored } = locate(session, target)
      if (!notes.length) return { notes: [], records }
      const cut = followCut(document, episode, stored, this.#catalog(accountOf(caller.principal)))
      return { notes: resolve(notes, episode, cut, playedCut(cut)), records }
    })
  }

  async note(session: Session, caller: CallContext, action: ReviewNoteAction): Promise<ReviewHistory> {
    if (action.rev !== session.bus.rev) throw stale()
    return this.#access(session, caller, action, 'note', async (book, _folder, save) => {
      const { document, episode, stored } = locate(session, action)
      const cut = followCut(document, episode, stored, this.#catalog(accountOf(caller.principal)))
      const played = playedCut(cut)
      if (action.action === 'add') {
        const { frame, text, box } = action
        if (frame >= filmLength(played)) throw new KernelError('invalid', '请在当前成片范围内添加批注')
        if (book.notes.length >= MAX_NOTES) throw new KernelError('refused', '批注已满，请先移除不再需要的批注')
        book.notes.push({
          id: randomUUID(),
          at: Date.now(),
          frame,
          text,
          ...(box && { box }),
          place: reviewPlace(cut, frame),
          ...anchor(played, frame),
        })
      } else {
        const ids = new Set(action.ids)
        const remaining = book.notes.filter((item) => !ids.has(item.id))
        if (book.notes.length - remaining.length !== action.ids.length) throw stale()
        book.notes = remaining
      }
      await save()
      return { notes: resolve(book.notes, episode, cut, played), records: book.records }
    })
  }

  /** Two pages can confirm the same prompt. Claim its notes durably before either one can start a paid turn. */
  async submit(
    session: Session,
    caller: CallContext,
    request: ReviewSubmission,
    start: () => { turn: string },
  ): Promise<{ turn: string; history: ReviewHistory }> {
    if (request.rev !== session.bus.rev) throw stale()
    return this.#access(session, caller, request, 'submit', async (book, _folder, save, check) => {
      const { document, episode, stored } = locate(session, request)
      const cut = followCut(document, episode, stored, this.#catalog(accountOf(caller.principal)))
      const notes = resolve(book.notes, episode, cut, playedCut(cut))
      const available = new Map(notes.map((item, i) => [item.id, i]))
      const selected = request.ids.map((id) => {
        const i = available.get(id)
        if (i === undefined || notes[i]!.stale || notes[i]!.sent) throw stale()
        available.delete(id)
        return i
      })
      if (
        !selected.length ||
        reviewPrompt(
          request,
          request.rev,
          cut.fps,
          selected.map((i) => notes[i]!),
        ) !== request.text
      )
        throw stale()
      for (const i of selected) book.notes[i]!.sent = notes[i]!.sent = true
      await save()
      try {
        check()
        const { turn } = start()
        return { turn, history: { notes, records: book.records } }
      } catch (error) {
        // Even a page disconnect or a project switch must release this claim in the original private book.
        for (const i of selected) delete book.notes[i]!.sent
        await save(true)
        throw error
      }
    })
  }

  preview(session: Session, caller: CallContext, target: ReviewTarget, id: string): Promise<CutPreview> {
    return this.#access(session, caller, target, 'read', async ({ records }, folder) => {
      locate(session, target)
      const entry = records.find((item) => item.id === id)
      if (!entry) throw new KernelError('not-found', '找不到这条改动记录')
      const preview = previewSchema.parse(JSON.parse(await readFile(join(folder, `${entry.id}.json`), 'utf8')))
      if (preview.before.id !== target.cutId || preview.after.id !== target.cutId) throw stale()
      return preview
    })
  }

  async record(
    session: Session,
    caller: CallContext,
    turn: string,
    visit: CutVisit,
    preview: CutPreview,
    decision?: string,
  ): Promise<void> {
    const { episodeId, cutId, rev } = visit
    if (rev !== session.bus.rev || visit.state === 'pending' || preview.before.id !== cutId || preview.after.id !== cutId) throw stale()
    const target = { documentId: session.documentId, episodeId, cutId }
    const receipt = visitSchema.parse(visit)
    return this.#access(session, caller, target, 'record', async (book, folder, save) => {
      const index = book.records.findIndex((item) => item.turn === turn && item.visit.id === receipt.id)
      const previous = index < 0 ? undefined : book.records.splice(index, 1)[0]
      const id = previous?.id ?? randomUUID()
      const reason = [previous?.decision, decision].filter(Boolean).join('\n')
      book.records.unshift({ id, turn, visit: receipt, at: Date.now(), ...(reason && { decision: reason }) })
      const expired = book.records.length > MAX_RECORDS && book.records.pop()
      // Previews are immutable and loaded only on request. A restore changes the decision, not the original comparison.
      const file = join(folder, `${id}.json`)
      if (!previous) {
        const snapshot = previewSchema.parse({ before: preview.before, after: preview.after })
        await mkdir(folder, { recursive: true, mode: 0o700 })
        await writeAtomic(file, JSON.stringify(snapshot), 0o600)
      }
      try {
        await save()
      } catch (error) {
        if (!previous) await rm(file, { force: true })
        throw error
      }
      if (expired) await rm(join(folder, `${expired.id}.json`), { force: true })
    })
  }
}
