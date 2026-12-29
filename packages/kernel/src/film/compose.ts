import { checkCreation } from '../shared/applyCreation'
import type { CreateOp, Creation, MediaEntry } from '../shared/filmCreation'
import { storyCut } from '../shared/creationStory'
import { localizeCut } from '../shared/creationVoice'
import { because } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import { filmLength, playedCut } from '../shared/timeline'
import { editTranscript } from '../shared/transcriptEdit'
import { beatCut } from './beatCut'
import type { FinishInput } from './finish'
import { referenceCut } from './reference'
import { matchCut } from './matchCut'
import { trackMask } from './trackMask'

export interface ComposeInput extends FinishInput {
  media: MediaEntry[]
  newId(): string
}

/** Only editorial validation errors are suitable for the caller. Process and filesystem failures stay in the film route. */
function edit<T>(work: () => T): T {
  try {
    return work()
  } catch (error) {
    if (error instanceof Error && error.constructor === Error && !('code' in error)) throw because('无法完成剪辑', error, 'invalid')
    throw error
  }
}

function plan(input: ComposeInput, op: CreateOp): Creation | Promise<Creation> {
  const { cut, episode, newId, media } = input
  switch (op.type) {
    case 'trackMask':
      return trackMask(input, op.id, op.index)
    case 'matchCut':
      return matchCut(input, op.id)
    case 'transcript':
      return edit(() => editTranscript(cut, op, newId))
    case 'beats':
      return beatCut(input, op)
    case 'reference':
      return referenceCut(input, op)
    case 'localize':
      return edit(() => localizeCut(cut, episode, media, op, newId))
    case 'broll':
    case 'trailer':
    case 'pacing':
      return edit(() => storyCut(cut, episode, media, op, newId))
  }
}

/** Propose against the exact revision the person saw. No writes, including for an alternate cut. */
export async function composeCut(input: ComposeInput, operation: CreateOp): Promise<Creation> {
  const { signal, cut, episode } = input
  signal.throwIfAborted()
  if ('range' in operation && operation.range && operation.range.end > filmLength(playedCut(cut)))
    throw new KernelError('invalid', '选段超出剪辑，请重新设置入点和出点')
  const result = await plan(input, operation)
  signal.throwIfAborted()
  const next = result.cut
  if (!next) return result
  if ((operation.type === 'trailer') !== (next.id !== cut.id)) throw new KernelError('conflict', '剪辑版本不符，请重新分析')
  edit(() => checkCreation(episode, cut, next))
  if (operation.type === 'broll' || operation.type === 'localize') {
    const previous = new Set((operation.type === 'broll' ? (cut.overlays ?? []) : cut.sounds).map((item) => item.id))
    const checked = new Set<string>()
    for (const { id, source } of operation.type === 'broll' ? (next.overlays ?? []) : next.sounds) {
      if (!source || previous.has(id) || checked.has(source.asset)) continue
      signal.throwIfAborted()
      if (!(await input.resolve(source.asset))) throw new KernelError('not-found', `找不到「${source.name}」的素材文件，请重新选择`)
      checked.add(source.asset)
    }
  }
  return result
}
