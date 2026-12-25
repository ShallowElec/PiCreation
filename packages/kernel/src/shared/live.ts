/** Which agents are at work in the open project, as a page shows it: the kernel knows it (`live.ts`), and writes none of it down. */
import type { Actor, Place } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import type { ModeShown } from './agentMode'

/** How many colours there are to tell agents at work apart by; the page has them (`renderer/agent/marks.ts`). */
export const COLOURS = 6

/** What an agent does now, or did last: a call of a tool, or the pictures it has made. */
export interface AgentStep {
  /** Its entry in 活动. */
  id: string
  /** In words for the person. */
  title: string
  /** Where in the app that is; none for a tool of a plugin's. */
  at?: Place
  /** The one card or film record it is at, by its id and name, and how many more it is of. */
  target?: { id: string; name: string; piece?: string }
  more?: number
  over?: true
}

/** What became of the work of a stopped agent, each run and picture counted once. */
export interface AgentStopped {
  /** Runs called off that cost nothing. */
  cancelled: number
  /** Runs a platform had already, and may charge for. */
  submitted: number
  /** Runs it did charge for that no picture came of here; one that came is among those `kept`. */
  charged: number
  /** Runs whose platform has yet to say which of the two it is. */
  unsure: number
  /** Downloads of models it had started. */
  downloads: number
  /** Pictures it had made, those that came in since the stop too. */
  kept: number
  /** It asked to begin a new task since, which waits for 继续. */
  wants?: true
}

export interface AgentAtWork {
  /** What `stopAgent` and `resumeAgent` take: the turn of the built-in agent, or who an external one is. */
  id: string
  actor: Actor
  /** Which of `COLOURS` it is told apart by, on every page. */
  colour: number
  /** An external agent's, as its token is called; none for the built-in one. */
  name?: string
  account?: string
  /** On a server, the name of the person whose agent it is; a page is told it of others' alone. */
  person?: string
  /** How far it goes by itself now; left out for whoever may not set that. */
  mode?: ModeShown
  /** What it was asked for, where it said so. */
  task?: string
  step?: AgentStep
  /** How many pictures and edit steps it has queued or being made. */
  runs: number
  /** The question it waits for a person's answer to, by its id. */
  waiting?: string
  /** When it last did anything, once that was `SILENT_MS` ago and nothing of its is under way. */
  silent?: number
  /** What the task has cost so far; left out for whoever may not see that. */
  spent?: Cost[]
  stopped?: AgentStopped
  /** The one asking may not stop it, as it is another's. */
  locked?: true
}
