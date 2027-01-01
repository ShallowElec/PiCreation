/** The conversation with 小派 in a project, as one person's pages show it: their words and its own, turn by turn. */
import type { Receipt } from './agent'
import type { Pointed } from './pointed'

export type TalkPart =
  /** What the person wrote, also while the turn ran, and what it pointed at, as they read it then. */
  | { is: 'asked'; text: string; with?: string[] }
  /** What 小派 said, word for word. */
  | { is: 'said'; text: string }
  /** A step it took, by the title of its tool. */
  | { is: 'did'; title: string; failed?: true }
  /** The person answered a question it had asked. */
  | { is: 'answered'; text: string }

/** How a turn ended. What it made, changed and spent is in 活动 and the ledger under the same turn. */
export type TalkEnd = { at: number } & Pick<
  Receipt,
  'outcome' | 'message' | 'notes' | 'detail' | 'failure' | 'recommendation' | 'exportId' | 'step'
>

export interface TalkTurn {
  turn: string
  at: number
  parts: TalkPart[]
  ended?: TalkEnd
  /** What its first words pointed at, to ask them again; of the last turn alone, once it ended. */
  pointed?: Pointed
  /** It was longer than is kept: the oldest of what it said and did is gone. */
  trimmed?: true
  /** A question it asked still waited when the project closed, and nobody can answer it any more. */
  lapsed?: true
  /** A private turn of another device of the same person, whose words stay there. */
  hidden?: true
}

/** One turn as it stands now, or with null that the conversation was cleared but for the turns in `kept`. */
export type TalkNews = { documentId: string; account: string } & ({ turn: TalkTurn } | { turn: null; kept: string[] })

/** The marks the model puts before its last words to say how the work stands; the page shows the state, not the mark. */
const MARK = /^\s*\[(?:waiting|partial|unverified)\]\s*/i
const PART_OF_MARK = /^\s*\[[a-z]*$/i

/** `text` of the model as the person reads it; also while it still arrives, when only part of a mark may be there. */
export const spoken = (text: string): string => (PART_OF_MARK.test(text) ? '' : text.replace(MARK, ''))
