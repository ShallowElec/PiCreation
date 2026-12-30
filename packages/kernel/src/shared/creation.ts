import type { Cost } from '@picreation/plugin-api'
import { z } from 'zod'
import type { FilmIssue } from './filmExport'

/** A rented machine is still the person's GPU, not a generation provider. */
const compute = z.enum(['local', 'remote', 'owned', 'cloud'])
export type ComputeTarget = z.infer<typeof compute>

const reviewPoint = z.object({ frame: z.int().nonnegative(), reason: z.string() })
const reviewFinding = z.object({
  scope: z.string(),
  reason: z.string(),
  points: z.array(reviewPoint.extend({ caption: z.string().optional(), transition: z.enum(['colour', 'light']).optional() })).optional(),
})

const filmGoal = z.object({
  episode: z.string().optional(),
  cut: z.string().optional(),
  /** An explicitly named but missing or ambiguous cut is not an unrestricted target. */
  unresolvedCut: z.literal(true).optional(),
  /** The requested version is not a delivery until the saved copy itself has been exported. */
  awaitingCopy: z.object({ source: z.string().optional(), name: z.string().optional(), cut: z.string().optional() }).optional(),
  /** A later request may go back to the original. Only a copy-only edit requires a preservation check. */
  original: z.object({ cut: z.string(), stamp: z.string().optional(), touched: z.literal(true).optional() }).optional(),
  format: z.enum(['mp4', 'webm']).optional(),
  shots: z.int().positive().optional(),
  seconds: z.number().positive().optional(),
  captions: z.boolean().optional(),
  chineseCaptions: z.boolean().optional(),
  music: z.boolean().optional(),
  orientation: z.enum(['landscape', 'portrait']).optional(),
  silent: z.boolean().optional(),
  /** Keep each unresolved range with its edit, even if the render finishes after the turn. */
  review: z
    .object({
      episodeId: z.string(),
      cutId: z.string(),
      stamp: z.string(),
      findings: z.array(reviewFinding).nonempty(),
    })
    .optional(),
})
export type FilmGoal = z.infer<typeof filmGoal>

/** Only objective constraints survive a restart. Never replay a prompt, a grant or a generation request. */
export const briefSchema = z.object({
  title: z.string(),
  goal: filmGoal,
  awaitingEpisode: z.literal(true).optional(),
  compute: compute.optional(),
  downloadLimit: z.number().nonnegative().optional(),
})
export type CreationBrief = z.infer<typeof briefSchema>

const delivery = z.object({
  episodeId: z.string(),
  exportId: z.string(),
  asset: z.string(),
  reviewPoints: z.array(reviewPoint.extend({ intentKey: z.string().optional() })).optional(),
  /** A missing measurement is not an intentional cut, even after all visible points are confirmed. */
  reviewBlocker: z.string().optional(),
})

export interface FilmAssessment {
  shots: number
  ready: number
  captions: number
  seconds: number
  script: boolean
  delivered: boolean
  /** The record that passed the file and cut checks, not the latest job on the page. */
  delivery?: z.infer<typeof delivery>
  exporting?: boolean
  preflight?: FilmIssue['code']
  reason?: string
  next: string
}

/** The facts as they stood at the end of a turn. Costs are personal and come from the ledger, never the shared log. */
export const progressSchema = z.object({
  turn: z.string(),
  title: z.string(),
  state: z.enum(['running', 'waiting', 'blocked', 'partial', 'delivered', 'interrupted']),
  action: z.string(),
  next: z.string(),
  reason: z.string().optional(),
  steps: z.array(
    z.object({
      label: z.string(),
      done: z.boolean(),
      at: z.enum(['canvas', 'script', 'board', 'cut', 'engines']),
      delivery: delivery.optional(),
    }),
  ),
  shots: z.int().nonnegative(),
  ready: z.int().nonnegative(),
  captions: z.int().nonnegative(),
  seconds: z.number().nonnegative(),
  compute: compute.optional(),
  reads: z.int().nonnegative(),
  checksOnly: z.boolean().optional(),
})
export type CreationSnapshot = z.infer<typeof progressSchema>
export interface CreationProgress extends CreationSnapshot {
  spent: Cost[]
}
