/**
 * The conversation with 小派 in the open project, as the kernel keeps it (`agentTalk`): read once, then told turn by turn,
 * so that every page and window of the person shows the same one. Also what 小派 says while it is closed: how its last
 * task came out, and the few things it brings up unasked.
 */
import { useEffect } from 'react'
import { CANCELLED, type ActivityNews } from '@picreation/kernel/shared/activity'
import { builtinAgent, type AgentTurn } from '@picreation/kernel/shared/agent'
import type { TalkNews, TalkTurn } from '@picreation/kernel/shared/talk'
import { wordsOf } from '../../shared/failure'
import { visibleAsks } from '../ask/asks'
import { api, client } from '../bridge'
import { drafterOf, holds, useStore, type State, type Store } from '../store'
import { pageTurn } from './follow'
import type { Mood } from './pia'

export interface Talk {
  documentId: string
  /** The oldest first. */
  turns: readonly TalkTurn[]
}

/** Something 小派 brings up unasked, a line in the conversation once for each time it comes to that. */
export interface Nudge {
  id: string
  at: number
  text: string
  /** The picture that failed twice and its name; without one it is about the project's budget. */
  node?: string
  name?: string
}

/** What shows beside its button for a moment while the conversation is closed. */
export interface Peek {
  text: string
  mood: Mood
}

const isOwn = (state: State, actor: string) => actor === builtinAgent(state.principal.account)

/** The turn that goes on: this page's, else one of another window of the person. */
export const runningTurn = (state: State): AgentTurn | undefined => pageTurn(state) ?? state.agent?.running.at(-1)

/** Why another task has to wait while that one goes on. */
export const BUSY = '等小派做完这一轮'

/** What 小派 waits for the person to decide, asked in the conversation. */
export const ownQuestions = (state: State) =>
  state.questions.filter(({ actor, account }) => isOwn(state, actor) && account === drafterOf(state))
export const ownAsks = (state: State) => visibleAsks(state.asks, client).filter(({ origin }) => origin.kind === 'agent')

export const asksInTalk = (state: State): boolean => ownQuestions(state).length > 0 || ownAsks(state).length > 0

/** Whether 小派 cannot go on without the person: a question, or a cut to look at, be it in another window of theirs. */
export const asksPerson = (state: State): boolean => asksInTalk(state) || !!state.agent?.running.some(({ desk }) => desk?.pending)

/** Shows the conversation at what 小派 asks. */
export const openTalk = (store: Store, question?: string): void =>
  store.set({ openAgent: true, ...(question !== undefined && { talkQuestion: question }) })

/** The start of what 小派 last said in `turn`, for a line. */
function lineOf(turn: TalkTurn): string {
  const said = turn.parts.findLast(({ is }) => is === 'said')
  const text = (said && 'text' in said && said.text) || turn.ended?.message || ''
  const plain = text.replace(/\*\*|`/g, '').trim()
  return /^[^。！？!?\n]*[。！？!?]?/.exec(plain)?.[0] ?? plain
}

const hasFailed = ({ ended }: TalkTurn): boolean => ended?.outcome === 'error' || ended?.outcome === 'capped'

const withTurn = (turns: readonly TalkTurn[], turn: TalkTurn): TalkTurn[] =>
  turns.some((t) => t.turn === turn.turn) ? turns.map((t) => (t.turn === turn.turn ? turn : t)) : [...turns, turn]

/** Marks that `turn` came to its end while the conversation is closed. */
export function tellEnded(store: Store, turn: TalkTurn): void {
  if (!turn.ended || turn.hidden || turn.ended.outcome === 'aborted' || store.state.agentLine) return
  store.set({
    unread: true,
    ...(store.state.preferences.agentSpeaks && { peek: { text: lineOf(turn), mood: hasFailed(turn) ? 'stuck' : 'happy' } }),
  })
}

/** Keeps the conversation up while the project is open and the person may ask. */
export function useTalk(store: Store): void {
  const documentId = useStore(store, (s) => s.documentId)
  const on = useStore(store, (s) => s.online && !s.home && !s.closed && !s.paused && !s.signedOut && holds(s, 'edit'))
  const person = useStore(store, drafterOf)
  useEffect(() => {
    if (!on) return
    let nth = 0
    /** What was told since the conversation was asked for is newer than the answer. */
    let told: TalkTurn[] = []
    const load = () => {
      const mine = ++nth
      told = []
      api.agentTalk(documentId).then(
        (turns) => {
          if (mine !== nth) return
          const before = store.state.talk
          store.set({ talk: { documentId, turns: told.reduce(withTurn, turns) }, talkLost: null })
          // What ended while the page was offline is news as much as what it heard end.
          const last = turns.at(-1)
          if (before && last && !before.turns.find(({ turn }) => turn === last.turn)?.ended) tellEnded(store, last)
        },
        (error: unknown) => {
          if (mine !== nth) return
          console.warn('[talk] could not read the conversation:', error)
          store.set({ talkLost: wordsOf(error, '无法读取和小派的对话').message })
        },
      )
    }
    if (store.state.talk?.documentId !== documentId) store.set({ talk: null, nudges: [], unread: false, peek: null })
    const off = api.on('talk', (news: TalkNews) => {
      if (news.documentId !== documentId || news.account !== person) return
      const before = store.state.talk?.documentId === documentId ? store.state.talk.turns : []
      if (!news.turn) {
        const { kept } = news
        store.set({ talk: { documentId, turns: before.filter(({ turn }) => kept.includes(turn)) }, nudges: [], unread: false, peek: null })
        return load()
      }
      const { turn } = news
      told = withTurn(told, turn)
      const wasOver = !!before.find((t) => t.turn === turn.turn)?.ended
      store.set({ talk: { documentId, turns: withTurn(before, turn) } })
      if (!wasOver) tellEnded(store, turn)
    })
    load()
    return () => {
      nth++
      off()
    }
  }, [store, documentId, on, person])
  useNudges(store, on)
}

/** How much of the budget is spent when 小派 says that it runs out. */
const NEARLY = 0.9

const shareOf = ({ spent, preferences: { budget } }: State) =>
  budget ? (spent.find(({ currency }) => currency === budget.currency)?.amount ?? 0) / budget.amount : 0

/** Brings up a picture of the person's that failed twice in a row, and a budget nearly used: once as it comes to that, not at each further failure or cent. */
function useNudges(store: Store, on: boolean): void {
  useEffect(() => {
    if (!on) return
    const nudge = (text: string, about: Pick<Nudge, 'node' | 'name'> = {}) => {
      const { node } = about
      const { preferences, nudges, agentLine } = store.state
      if (!preferences.agentSpeaks) return
      const at = Date.now()
      const one: Nudge = { id: `${node ?? 'budget'} ${at}`, at, text, ...about }
      store.set({
        nudges: [...nudges.filter((n) => n.node !== node), one],
        ...(!agentLine && { unread: true, peek: { text, mood: 'stuck' } }),
      })
    }
    const failed = new Map<string, number>()
    const heard = new Set<string>()
    const off = api.on('activity', ({ own, entry }: ActivityNews) => {
      if (own || entry?.kind !== 'run' || entry.outside || heard.has(entry.id)) return
      if (entry.account !== undefined && entry.account !== drafterOf(store.state)) return
      if (entry.outcome !== 'failed' && entry.outcome !== 'done') return
      heard.add(entry.id)
      if (entry.reason === CANCELLED) return
      for (const { id, name } of entry.targets ?? []) {
        const times = entry.outcome === 'failed' ? (failed.get(id) ?? 0) + 1 : 0
        if (!times) store.set({ nudges: store.state.nudges.filter((one) => one.node !== id) })
        failed.set(id, times)
        if (times === 2) nudge(`「${name}」连着两次没有做成。`, { node: id, name })
      }
    })
    let share = shareOf(store.state)
    const stop = store.subscribe(() => {
      const before = share
      share = shareOf(store.state)
      if (before < NEARLY && share >= NEARLY) nudge('这个项目的预算快用完了。')
    })
    return () => {
      off()
      stop()
    }
  }, [store, on])
}
