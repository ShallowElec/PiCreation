import { z } from 'zod'
import { audioTracks } from './timeline'

const range = z
  .strictObject({ start: z.int().nonnegative(), end: z.int().positive() })
  .refine(({ start, end }) => start < end, '预渲染出点必须晚于入点')
const rebuild = z.boolean().optional()
const unique = (items: string[]) => new Set(items).size === items.length
export const cacheActionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('status') }),
  z.strictObject({
    type: z.literal('proxy'),
    assets: z.array(z.string().min(1).max(128)).min(1).max(500).refine(unique).optional(),
    rebuild,
  }),
  z.strictObject({ type: z.literal('render'), range, rebuild }),
  z.strictObject({ type: z.literal('clear') }),
  z.strictObject({
    type: z.literal('limit'),
    bytes: z
      .int()
      .min(64 * 1024 * 1024)
      .max(128 * 1024 ** 3),
  }),
])
export type CacheAction = z.infer<typeof cacheActionSchema>
export interface CacheStatus {
  bytes: number
  limit: number
  proxies: { asset: string; url: string; bytes: number }[]
  renders: { range: z.infer<typeof range>; url: string; bytes: number }[]
}
export const handoffOptionsSchema = z.strictObject({
  project: z.boolean().optional(),
  otio: z.boolean().optional(),
  subtitles: z.boolean().optional(),
  stems: z.array(z.enum(audioTracks)).max(audioTracks.length).refine(unique).optional(),
  reference: z.boolean().optional(),
})
export type HandoffOptions = z.infer<typeof handoffOptionsSchema>
export interface HandoffReport {
  warnings: string[]
  errors: string[]
  files: number
  bytes: number
  missing: string[]
}
export interface HandoffResult {
  name: string
  path?: string
  download?: string
}
