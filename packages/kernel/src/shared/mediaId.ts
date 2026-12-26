/** The project's file identities are independent of the cards, films and plugins that use them. */
import type { MediaKind } from '@picreation/plugin-api'

const pictures = 'png|jpg|webp'
const videos = 'mp4|webm'
const sounds = 'wav|mp3'
const visual = `${pictures}|${videos}`
const media = `${visual}|${sounds}`
const id = (formats: string) => new RegExp(`^[0-9a-f]{64}\\.(${formats})$`)

/** A mesh is a project asset, never playable media or a file that can supply a workflow. */
export const ASSET_ID = id(`${media}|json|glb`)
export const SOURCE_ID = id(`${media}|json`)
export const MESH_ID = id('glb')
export const MEDIA_ID = id(media)
export const VISUAL_ID = id(visual)
export const PICTURE_ID = id(pictures)

export const MEDIA_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
} as const

export const ASSET_TYPES = {
  ...MEDIA_TYPES,
  '.json': 'application/json',
  '.glb': 'model/gltf-binary',
} as const

/** The format of a stored file, not a check that a caller may open it. */
export function assetType(asset: string): string {
  const extension = asset.slice(asset.lastIndexOf('.'))
  return ASSET_TYPES[extension as keyof typeof ASSET_TYPES] ?? 'application/octet-stream'
}

export function mediaKindOf(asset: string): MediaKind | undefined {
  const type = assetType(asset)
  if (type.startsWith('image/')) return 'image'
  if (type.startsWith('video/')) return 'video'
  if (type.startsWith('audio/')) return 'audio'
  return undefined
}

export const isPictureAsset = (asset: string): boolean => mediaKindOf(asset) === 'image'
