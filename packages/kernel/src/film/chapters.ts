import { checkCreation } from '../shared/applyCreation'
import { sceneRuns, type ChaptersOp } from '../shared/chapters'
import { privateText } from '../shared/creationMedia'
import type { ProductionResult } from '../shared/production'
import type { Chapter } from '../shared/productionFields'
import { KernelError } from '../shared/rpc'
import { endOf, filmLength, playedCut, type Cut, type PlayedCut } from '../shared/timeline'
import { arrangeRanges } from '../shared/transcriptEdit'
import type { ProductionInput } from './productionInput'

type Input = Pick<ProductionInput, 'episode' | 'cut' | 'signal' | 'newId'>
const earlier = (a: Chapter, b: Chapter) => a.start - b.start || b.frames - a.frames
const point = (entry: Chapter) => ({
  item: entry.id,
  frame: entry.start,
  end: endOf(entry),
  label: `${entry.kind === 'chapter' ? '章节' : '标记'} · ${privateText.test(entry.name) ? `第 ${entry.start} 帧` : entry.name}`,
})

function extract({ episode, newId }: Input, { clips }: PlayedCut, entries: Chapter[]) {
  const runs = sceneRuns(episode, clips)
  if (!runs.length) throw new KernelError('invalid', '请先为剪辑中的分镜填写场景，或手动添加章节')
  const chapters = entries.filter((entry) => entry.kind === 'chapter')
  const added: Chapter[] = []
  let i = 0
  for (const [index, run] of runs.entries()) {
    while (i < chapters.length && endOf(chapters[i]!) <= run.start) i++
    if (i < chapters.length && chapters[i]!.start < endOf(run)) continue
    const name = privateText.test(run.scene) ? `场景 ${index + 1}` : run.scene.slice(0, 128).trimEnd()
    added.push({ kind: 'chapter', id: newId(), start: run.start, frames: run.frames, name })
  }
  return { added, skipped: runs.length - added.length }
}

export async function chapters(input: Input, op: ChaptersOp): Promise<ProductionResult> {
  const { cut, episode, signal, newId } = input
  signal.throwIfAborted()
  const entries = (cut.chapters ?? []).toSorted(earlier)
  if (op.action === 'list') return { points: entries.map(point), notices: [`共 ${entries.length} 个章节和标记`] }
  const save = (next: Cut, message: string, focus: Chapter[]): ProductionResult => {
    checkCreation(episode, cut, next)
    return { cut: next, points: focus.map(point), notices: [message] }
  }
  const edit = (items: Chapter[], message: string, focus: Chapter[]) => save({ ...cut, chapters: items.sort(earlier) }, message, focus)
  const current = 'id' in op ? entries.find(({ id }) => id === op.id) : undefined
  if ('id' in op && !current) throw new KernelError('conflict', '找不到这个章节或标记，请重新选择')
  if (op.action === 'remove')
    return edit(
      entries.filter((entry) => entry !== current),
      '只移除章节或标记，保留全部片段',
      [],
    )

  const played = playedCut(cut)
  const length = filmLength(played)
  if (op.action === 'extract') {
    const { added, skipped } = extract(input, played, entries)
    const message = `按分镜场景新增 ${added.length} 个章节${skipped ? `，跳过与已有章节重叠的 ${skipped} 段` : ''}`
    return added.length ? edit([...entries, ...added], message, added) : { points: [], notices: [message] }
  }
  if (op.action === 'add' || op.action === 'update') {
    const { kind, name, start, frames } = op
    const entry: Chapter = { id: current?.id ?? newId(), kind, name, start, frames }
    if (endOf(entry) > length) throw new KernelError('invalid', '章节或标记必须在剪辑范围内')
    const kept = entries.filter((item) => item !== current)
    for (const item of kept) {
      if (item.kind !== kind) continue
      if (kind === 'chapter' && item.start < endOf(entry) && endOf(item) > start) throw new KernelError('conflict', '章节不能重叠')
      if (item.name === name && item.start === start && item.frames === frames) throw new KernelError('conflict', '该标记已存在')
    }
    return edit([...kept, entry], `${current ? '修改' : '新增'}${point(entry).label}`, [entry])
  }

  const chapter = current!
  const last = endOf(chapter)
  if (last > length) throw new KernelError('conflict', '范围已超出片尾，请先修改章节或标记')
  if (op.action === 'scope') return { points: [point(chapter)], notices: [`第 ${chapter.start} 帧至第 ${last - 1} 帧`] }
  const { start, end } = op
  if (chapter.kind !== 'chapter' || start < chapter.start || start >= end || end > last)
    throw new KernelError('invalid', '请选择章节内要保留的区间，至少保留一帧')
  const removed = chapter.frames - (end - start)
  if (!removed) return { points: [point(chapter)], notices: ['已保留完整章节'] }
  for (const track of [played.clips, played.overlays ?? [], played.sounds, played.captions]) {
    for (const item of track) {
      if (!item.template) continue
      const touches = (from: number, to: number) => from < to && item.start < to && endOf(item) > from
      if (touches(chapter.start, start) || touches(end, last)) throw new KernelError('conflict', '裁剪会修改模板片段，请先解除链接')
    }
  }
  const kept = [
    { start: 0, end: chapter.start },
    { start, end },
    { start: last, end: length },
  ].filter((range) => range.start < range.end)
  const next = arrangeRanges(cut, kept, newId)
  return save(next, `从本章两端共剪去 ${removed} 帧，各轨道及后续章节随之移动`, [{ ...chapter, frames: end - start }])
}
