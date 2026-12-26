/** Media shared by cards, edit steps and films. A file knows neither its owners nor how it was made. */
import type { MediaKind } from '@picreation/plugin-api'
import { z } from 'zod'
import { MEDIA_ID, PICTURE_ID, VISUAL_ID } from './mediaId'

export const mediaKinds = ['image', 'video', 'audio'] as const satisfies readonly MediaKind[]
const asset = z.string().regex(MEDIA_ID)

/** The stored display size of sound is the size of its strip. A still need not spell out its kind. */
export const mediaAssetSchema = z.object({
  kind: z.enum(mediaKinds).optional(),
  asset,
  width: z.int().positive(),
  height: z.int().positive(),
  duration: z.number().positive().optional(),
  fps: z.number().positive().optional(),
  poster: asset.optional(),
})
export type MediaAsset = Readonly<z.infer<typeof mediaAssetSchema>>

/** A step reads or makes a still or a video, and only a still can be its poster. */
export const visualAssetSchema = mediaAssetSchema.extend({
  asset: z.string().regex(VISUAL_ID),
  kind: z.literal('video').optional(),
  poster: z.string().regex(PICTURE_ID).optional(),
})
export type VisualAsset = Readonly<z.infer<typeof visualAssetSchema>>

export const kindOf = (media: Pick<MediaAsset, 'kind'>): MediaKind => media.kind ?? 'image'

/** The still shown in a thumbnail or when playback stops. */
export const stillOf = (media: Pick<MediaAsset, 'asset' | 'kind' | 'poster'>): string | undefined =>
  kindOf(media) === 'image' ? media.asset : media.poster

/** Project only playback fields. A source may cross into another project or a peer's view. */
export function mediaOf(name: string, media: MediaAsset, nodeId?: string) {
  const { asset, width, height, duration, fps, poster } = media
  return {
    asset,
    kind: kindOf(media),
    name,
    width,
    height,
    ...(duration !== undefined && { duration }),
    ...(fps !== undefined && { fps }),
    ...(poster !== undefined && { poster }),
    ...(nodeId !== undefined && { nodeId }),
  }
}
