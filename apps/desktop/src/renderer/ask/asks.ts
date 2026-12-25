/**
 * What the page makes of the kernel's questions (`asks`), apart from drawing them: which this tab shows and in what
 * order, what a key press answers, the values typed into a question's fields as its answer, and where the answer goes.
 * On a server a device asking to join the person's account is asked the same way, by the gateway (`joinAsk`).
 */
import type { AskField, AskReply, AskValues, PendingAsk } from '@picreation/kernel/shared/ask'
import { validateAnswer } from '@picreation/kernel/shared/ask'
import type { DeviceKind, JoinInfo } from '@picreation/kernel/shared/gateway'
import type { AgentQuestion, QuestionLine } from '@picreation/kernel/shared/question'
import { api } from '../bridge'
import { gateway } from '../gateway'
import { SERVER_RAISE_VERSION } from '../../shared/shell'
import { serverShell } from '../shell'
import type { State } from '../store'

const NONE: ReadonlySet<string> = new Set()

/**
 * The questions tab `client` shows, oldest first: those put to it or to any page, less those it has `answered` already,
 * which the kernel takes off the list a moment after the answer arrives.
 */
export function visibleAsks<A extends PendingAsk>(asks: readonly A[], client: string, answered: ReadonlySet<string> = NONE): A[] {
  return asks.filter((a) => (a.client === undefined || a.client === client) && !answered.has(a.id)).sort((a, b) => a.at - b.at)
}

/** The ids of joins' questions start so, which no id of the kernel's does. */
const JOIN = 'join:'

/** Whether `ask` is a device asking to join the person's account (`joinAsk`). */
export const isJoin = (ask: PendingAsk): boolean => ask.id.startsWith(JOIN)

const KIND_NAMES: Record<DeviceKind, string> = { browser: '浏览器', desktop: '桌面应用', extension: '浏览器扩展' }

/**
 * What letting each kind of device in gives it: a browser or the desktop app signs in as the person, while an extension's
 * token reaches the sites calls alone, finding models and sending their downloads, and never a project.
 */
const KIND_GETS: Record<DeviceKind, string> = {
  browser: '它能打开你的全部项目',
  desktop: '它能打开你的全部项目',
  extension: '它能查找模型，并把模型发送到你的下载',
}

/**
 * A device asking to join the person's account, as a question: letting it in gives it the account, so 拒绝 comes first
 * and is what a key press without reading gives.
 */
export const joinAsk = (join: JoinInfo): PageAsk => ({
  id: `${JOIN}${join.id}`,
  title: `${join.name} 想加入`,
  message: `一个${KIND_NAMES[join.kind]}用配对码请求登录你的账号。允许后，${KIND_GETS[join.kind]}。`,
  details: [{ type: 'fact', label: '地址', value: join.address }],
  accept: '允许',
  decline: '拒绝',
  danger: true,
  origin: { kind: 'login', label: '新设备' },
  joins: join.kind,
  at: join.at,
  expiresAt: join.expiresAt,
})

export interface PageAsk extends PendingAsk {
  /** What kind of device asks to join (`joinAsk`). */
  joins?: DeviceKind
  /** The lines of an agent's question, which an answer names: those shown alone, as one that came since was not read. */
  rows?: QuestionLine[]
  /** What the agent says it does it for, which is its own word and none of the app's. */
  says?: string
}

/** What an agent wants, by the lines of its question that are shown. */
export const wants = (agent: string, lines: readonly QuestionLine[]) =>
  `${agent}想${[...new Set(lines.map((line) => line.title))].join('、')}`

/** What an agent waits for the person to decide, as a question whose answer is for the lines of it that are shown. */
export const agentAsk = ({ id, at, agent, task, summary, node, lines }: AgentQuestion): PageAsk => ({
  id,
  rows: lines,
  title: wants(agent, lines),
  ...((summary ?? task) === undefined ? {} : { says: summary ?? task }),
  accept: '允许',
  decline: '不允许',
  danger: true,
  origin: { kind: 'external', label: agent, ...(node === undefined ? {} : { node }) },
  at,
  // It waits as long as it takes.
  expiresAt: Number.MAX_SAFE_INTEGER,
})

/**
 * The questions waiting on the page: the kernel's, its agents' without the lines `answered` here already, and on a server
 * the joins of the person's account.
 */
export const pageAsks = (
  { asks, questions, joins }: Pick<State, 'asks' | 'questions' | 'joins'>,
  answered: ReadonlySet<string> = NONE,
): PageAsk[] => [
  ...asks,
  ...questions.flatMap((question) => {
    const lines = question.lines.filter((line) => !answered.has(line.id))
    return lines.length ? [agentAsk({ ...question, lines })] : []
  }),
  ...joins.map(joinAsk),
]

/**
 * Sends `reply` to whoever asked: a join's to the gateway, which lets the device in or turns it away, the rest to the
 * kernel. In the desktop app the system's dialog asks before another desktop app is let in, as that may then do what such
 * a dialog confirms; false when the person cancels there, and the question waits on.
 */
export function sendAnswer(ask: PageAsk, reply: AskReply): Promise<unknown> {
  if (ask.rows) {
    const yes = reply.action === 'accept'
    return api.answerQuestion(ask.id, {
      yes: Object.fromEntries(yes ? ask.rows.map((line) => [line.id, line.as]) : []),
      no: yes ? [] : ask.rows.map(({ id }) => id),
    })
  }
  if (!isJoin(ask)) return api.answerAsk(ask.id, reply)
  const join = ask.id.slice(JOIN.length)
  if (reply.action === 'accept' && ask.joins === 'desktop' && serverShell && serverShell.version >= SERVER_RAISE_VERSION)
    return serverShell.approveJoin(join)
  return reply.action === 'accept' ? gateway['devices.approve'](join) : gateway['devices.reject'](join)
}

export type Answer = 'accept' | 'decline'

/** The answer that is safe to give without reading: no to anything that cannot be taken back, yes to the rest. */
export const safeChoice = (ask: PendingAsk): Answer => (ask.danger ? 'decline' : 'accept')

/** Where a key was pressed while the card is open. */
export interface KeyAt {
  /** In a field outside the card, which keeps its keys. */
  elsewhere: boolean
  /** On one of the card's buttons, by the answer it gives. */
  choice: Answer | null
  /** On a choice in one of the question's fields. */
  radio: boolean
}

/**
 * What a key pressed while the card is open does: give an answer, stay with whatever has the focus ('native'), nothing
 * at all (null), or nothing but a word that only the buttons answer ('click'). Enter says yes to an ordinary question,
 * and a button moved to with Tab answers as itself. Only a click says yes to what cannot be taken back, and Enter there
 * says no neither: pressed to finish a field, it would throw away what was typed. A held key repeats into the next
 * question as it opens, unread.
 */
export function keyAnswer(
  ask: PendingAsk,
  key: Pick<KeyboardEvent, 'key' | 'repeat' | 'isComposing'>,
  at: KeyAt,
): Answer | 'native' | 'click' | null {
  if (at.elsewhere || (key.key === 'Enter' && key.isComposing)) return 'native'
  if (key.key !== 'Escape' && key.key !== 'Enter') return 'native'
  if (key.repeat) return null
  if (key.key === 'Escape') return 'decline'
  if (at.radio || at.choice === 'decline') return 'native'
  if (ask.danger) return 'click'
  return at.choice ? 'native' : 'accept'
}

/** The question's two buttons, the safe one first, each with the key that gives its answer; no key says yes to a danger. */
export function buttons(ask: PendingAsk): { choice: Answer; label: string; key?: string }[] {
  const accept = { choice: 'accept' as const, label: ask.accept, ...(ask.danger ? {} : { key: '↵' }) }
  const decline = { choice: 'decline' as const, label: ask.decline ?? '取消', key: 'Esc' }
  return ask.danger ? [decline, accept] : [accept, decline]
}

/** What the fields hold while the user fills them in: numbers as typed, so a half-typed one is not lost. */
export type Drafts = Record<string, string | boolean>

/** The fields as the card first shows them: each at its default, or empty. */
export function initialDrafts(fields: Record<string, AskField>): Drafts {
  return Object.fromEntries(
    Object.entries(fields).map(([key, field]): [string, string | boolean] => {
      if (field.type === 'boolean') return [key, field.default ?? false]
      if (field.type === 'number') return [key, field.default === undefined ? '' : String(field.default)]
      if (field.type === 'secret') return [key, '']
      return [key, field.default ?? '']
    }),
  )
}

/**
 * The answer's values from what the fields hold, or what is wrong in words for the user, checked as the kernel will
 * check them. A field left empty is left out, so it takes its default; one with no default (any secret, a text without
 * one) is then not filled in, rather than answered with nothing.
 */
export function valuesOf(fields: Record<string, AskField>, drafts: Drafts): { ok: true; values: AskValues } | { ok: false; error: string } {
  const given: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(fields)) {
    const draft = drafts[key]
    if (draft === undefined) continue
    if (typeof draft === 'boolean') given[key] = draft
    else if (field.type === 'number') {
      if (draft.trim() !== '') given[key] = Number(draft)
    } else if (draft !== '' || ('default' in field && field.default !== undefined)) given[key] = draft
  }
  return validateAnswer(fields, given)
}

/** How many seconds to count down before a question ends unanswered. */
export const COUNTDOWN = 30

/** The whole seconds a question has left once it is near its end; null before then. */
export function secondsLeft(ask: PendingAsk, now: number): number | null {
  const left = ask.expiresAt - now
  return left > COUNTDOWN * 1000 ? null : Math.max(0, Math.ceil(left / 1000))
}

/**
 * The address a link detail may open, or null to show it as words only. Anyone who can ask may write the link, and a
 * `javascript:` one would run in the page; the window opens only https addresses anyway.
 */
export const safeLink = (url: string): string | null => (URL.parse(url)?.protocol === 'https:' ? url : null)
