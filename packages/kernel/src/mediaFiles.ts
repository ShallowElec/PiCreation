import type { Output, StepMade } from '@picreation/plugin-api'
import { mediaTiming } from './mediaLength'
import type { Project } from './project'
import type { MediaAsset, VisualAsset } from './shared/media'
import { mediaKindOf } from './shared/mediaId'

type Files = Pick<Project, 'putFile'>
type Label = Parameters<Project['putFile']>[1]
type StepFile = StepMade['outputs'][number]
type MediaFile = Output | StepFile

/** Sound has no picture; it shows as a strip of this size. */
export const SOUND_STRIP = { width: 1024, height: 256 }

/** Paid step inputs need only the files. A card also keeps their timing and AI label. */
export async function storeFiles(
  project: Files,
  file: MediaFile,
  card?: { label: Label },
): Promise<Pick<MediaAsset, 'asset' | 'poster' | 'duration'>> {
  const engine = 'file' in file
  const path = engine ? file.file : file.path
  const asset = await project.putFile(path, card?.label)
  // M4A and movies share the project's .mp4 suffix. Use the tracks, not the engine's MIME or the file name.
  const timing =
    asset.endsWith('.mp4') || (card && file.kind !== 'image')
      ? await mediaTiming(path, engine && file.kind === 'video' ? file : undefined)
      : undefined
  if ((timing?.trackKind ?? mediaKindOf(asset)) !== file.kind)
    throw new Error(engine ? '引擎返回的文件类型不对' : '插件给出的文件与它说的类型不符')
  const stored = { asset, ...(card && timing?.duration !== undefined ? { duration: timing.duration } : {}) }
  if (file.kind !== 'video' || !file.poster) return stored
  const still = await project.putFile(file.poster, card?.label)
  if (mediaKindOf(still) !== 'image') throw new Error(engine ? '引擎返回的视频封面不是图片' : '插件给出的视频封面不是图片')
  return { ...stored, poster: still }
}

/** A step reports the length it asked for. Only an engine's timing can account for a missing final frame (`mediaTiming`). */
export function storeMedia(project: Files, file: StepFile, label?: Label): Promise<VisualAsset>
export function storeMedia(project: Files, file: Output, label?: Label): Promise<MediaAsset>
export async function storeMedia(project: Files, file: MediaFile, label?: Label): Promise<MediaAsset> {
  const stored = await storeFiles(project, file, { label })
  const { kind } = file
  const { width, height } = kind === 'audio' ? SOUND_STRIP : file
  return {
    ...stored,
    ...(kind === 'image' ? {} : { kind }),
    width,
    height,
    ...(kind === 'video' && file.fps !== undefined ? { fps: file.fps } : {}),
  }
}
