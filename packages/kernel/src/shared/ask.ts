/**
 * Questions the kernel puts to the person at a page, such as whether to go past the budget: what a question holds,
 * how a page answers it, and the check of the values an answer brings. The kernel's side is `../ask.ts`.
 */
import type { Effect } from '@picreation/core'
import type { Cost, Field } from '@picreation/plugin-api'
import { MUST } from '@picreation/plugin-api/issues'
import { z } from 'zod'
import type { PrincipalKind, Scope } from './auth'

/** What a question asks the user to fill in: the plain field types every renderer can show. */
export type AskField = Extract<Field, { type: 'text' | 'secret' | 'number' | 'boolean' | 'choice' }>

/** What a question shows besides its message. */
export type AskDetail =
  | { type: 'text'; text: string }
  | { type: 'fact'; label: string; value: string }
  | { type: 'link'; url: string; label: string; action?: 'copy' }
  | { type: 'steps'; steps: { text: string; effect: Effect; cost?: Cost[] }[] }
  /** `unpriced`: part of the row has a price nobody knows, which its `cost` and the `total` leave out. */
  | { type: 'costs'; rows: { label: string; cost: Cost[]; unpriced?: boolean }[]; total: Cost[] }
  | { type: 'image'; asset: string }
  | { type: 'diff'; before: string; after: string }

/**
 * Who asks and why, in words for the user; `node` is the picture the question is about, `provider` the Agent's login
 * provider a login's question is for, which the Agent page asks under that provider's row.
 */
export interface AskOrigin {
  kind: 'budget' | 'agent' | 'undo' | 'delete' | 'login' | 'plugin' | 'provider' | 'external' | 'machine' | 'project'
  label: string
  node?: string
  provider?: string
}

export interface AskRequest {
  title: string
  message?: string
  details?: AskDetail[]
  fields?: Record<string, AskField>
  /** The words on the button that says yes. */
  accept: string
  /** The words on the button that says no; 取消 when left out. */
  decline?: string
  /** Saying yes cannot be taken back, such as spending money or deleting, so no key press says it by default. */
  danger?: boolean
  origin: AskOrigin
  /** The page (its tab's id) that must answer; any page when left out. */
  client?: string
  /**
   * The person (their account, `accountOf`) the question is for: only their pages see and answer it. Any person's when
   * left out, which a server's kernel refuses, as there the question would reach people it is not about.
   */
  account?: string
  /**
   * The scope the answering page's token must hold, such as `admin` for a yes that reaches the owner's machine; only
   * such pages are shown the question. Any page that hears questions when left out.
   */
  scope?: Scope
  /** A tab id is self-reported. A private approval also requires the initiating token or device and every listed scope. */
  approver?: { id: string; kind: PrincipalKind; device?: string; scopes: Scope[] }
  /** How long to wait for an answer, in ms; 5 minutes when left out. */
  timeoutMs?: number
}

/** A question waiting for its answer, as pages get it on the `asks` channel. Times are ms since the epoch. */
export interface PendingAsk extends Omit<AskRequest, 'timeoutMs'> {
  id: string
  at: number
  expiresAt: number
}

export type AskValues = Record<string, string | number | boolean>

/**
 * How a question ended. Only `accept` is a yes: whoever asked treats every other answer as no, so a question nobody
 * could see, or nobody answered, never lets anything through.
 */
export type AskAnswer = { action: 'accept'; values: AskValues } | { action: 'decline' | 'cancel' | 'timeout' | 'unavailable' }

/** What a page answers; the values are checked against the question's fields before they count. */
export const askReplySchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('accept'), values: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])) }),
  z.strictObject({ action: z.literal('decline') }),
])

export type AskReply = z.infer<typeof askReplySchema>

/** The problem with one value, in the words `explainIssues` says it in, or null when the field takes it. */
function problem(field: AskField, value: unknown): string | null {
  switch (field.type) {
    case 'text':
    case 'secret':
      return typeof value === 'string' ? null : MUST.text
    case 'boolean':
      return typeof value === 'boolean' ? null : MUST.boolean
    case 'choice':
      return field.options.some((o) => o.value === value) ? null : MUST.choice
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return MUST.number
      if (field.integer && !Number.isInteger(value)) return MUST.integer
      if (field.min !== undefined && value < field.min) return MUST.atLeast(field.min)
      if (field.max !== undefined && value > field.max) return MUST.atMost(field.max)
      return null
  }
}

/**
 * The values an answer gives `fields`, with each left-out one at its default, or the first problem in words for the
 * user. A value for a field the question does not have is a problem: it can only come from a page that got the
 * question wrong.
 */
export function validateAnswer(
  fields: Record<string, AskField>,
  values: Record<string, unknown>,
): { ok: true; values: AskValues } | { ok: false; error: string } {
  const unknown = Object.keys(values).find((key) => !Object.hasOwn(fields, key))
  if (unknown !== undefined) return { ok: false, error: `没有「${unknown}」这一项` }
  const checked: AskValues = {}
  for (const [key, field] of Object.entries(fields)) {
    const value = Object.hasOwn(values, key) ? values[key] : 'default' in field ? field.default : undefined
    if (value === undefined) return { ok: false, error: `「${field.title}」${MUST.fill}` }
    const wrong = problem(field, value)
    if (wrong) return { ok: false, error: `「${field.title}」${wrong}` }
    checked[key] = value as string | number | boolean
  }
  return { ok: true, values: checked }
}
