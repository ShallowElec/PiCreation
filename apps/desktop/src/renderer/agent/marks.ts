/**
 * Where on the pages an agent is at work: each at one place at a time, which wears its colour and name (AgentMark.tsx).
 * It is kept beside the store, with listeners by place, so an agent that moves ten times a second has the two marks
 * drawn that changed and never a card, a page or the canvas. The cards of the question the person has open wear what a yes
 * would have done to them in place of that.
 */
import type { ProjectDocument } from '@picreation/core'
import { filmPlace } from '@picreation/kernel/shared/film'
import { readImage } from '@picreation/kernel/shared/image'
import type { AgentAtWork } from '@picreation/kernel/shared/live'
import type { Store } from '../store'

/** How long a place stays marked after the call there is over, so a quick one is seen, and how long it then fades. */
export const LINGER_MS = 1500
export const FADE_MS = 300

interface Mark {
  agent: string
  name: string
  hue: string | undefined
  /** What it does there. */
  word: string
  more?: number | undefined
  fading?: true
}

/**
 * What agents at work are told apart by, in the order they are handed out (`AgentAtWork.colour`), as `oklch` takes them:
 * apart from each other on the dark ground, the first the most, and stronger than the states' colours (`tokens.css`).
 */
const HUES = ['0.86 0.13 195', '0.72 0.17 350', '0.86 0.17 125', '0.72 0.17 308', '0.74 0.15 52', '0.68 0.16 258']
export const agentHue = ({ colour }: { colour?: number }): string | undefined => (colour === undefined ? undefined : HUES[colour])

/** What the person at the page calls it; on a server, another's by whose it is. */
export const agentName = ({ name = '小派', person }: Pick<AgentAtWork, 'name' | 'person'>): string =>
  person === undefined ? name : `${person}的${/^\w/.test(name) ? ' ' : ''}${name}`

/** What a shot, clip or sound of a film is marked by: its own id, as the pages that show it know no more of its record. */
export const filmPiece = (id: string): string => `film:${id}`
/** Where the pages show card or record `id`: a card made for a shot on the canvas, and as that shot on the film's pages. */
const placesOf = (id: string, doc: ProjectDocument, piece?: string): string[] => {
  if (filmPlace(id)) return [filmPiece(piece ?? id.slice(id.lastIndexOf('/') + 1))]
  const shot = readImage(doc.nodes[id])?.shotId
  return shot === undefined ? [id] : [id, filmPiece(shot)]
}

const same = (a: Mark | undefined, b: Mark | undefined) =>
  a === b || (!!a && !!b && (Object.keys({ ...a, ...b }) as (keyof Mark)[]).every((k) => a[k] === b[k]))

class Marks {
  /** Each agent's one mark, and the places that show it; the newest last. */
  readonly #at = new Map<string, { places: readonly string[]; mark: Mark }>()
  readonly #shown = new Map<string, Mark>()
  /** What would happen to the cards of the question that is open. */
  #asked = new Map<string, Mark>()
  readonly #listeners = new Map<string, Set<() => void>>()
  /** The step of each agent that is over and was seen, which a later list only repeats. */
  readonly #over = new Map<string, string>()
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>()
  #agents: readonly AgentAtWork[] | undefined

  take(agents: readonly AgentAtWork[], doc: ProjectDocument): void {
    if (agents === this.#agents) return
    // What was over before the page looked is no news.
    const first = this.#agents === undefined
    this.#agents = agents
    for (const id of [...this.#at.keys(), ...this.#over.keys()]) if (!agents.some((a) => a.id === id)) this.#drop(id)
    for (const agent of agents) {
      const { id, step, stopped } = agent
      if (!step?.target || stopped) {
        this.#clear(id)
        continue
      }
      if (step.over && (first || this.#over.get(id) === step.id)) {
        this.#over.set(id, step.id)
        // The mark of what it had made since, which is over too, goes as that step's own did.
        if (this.#at.has(id) && !this.#timers.has(id)) this.#fade(id)
        continue
      }
      clearTimeout(this.#timers.get(id))
      this.#timers.delete(id)
      this.#put(id, placesOf(step.target.id, doc, step.target.piece), {
        agent: id,
        name: agentName(agent),
        hue: agentHue(agent),
        word: agent.waiting ? '等你回答' : step.title,
        more: step.more,
      })
      if (!step.over) continue
      this.#over.set(id, step.id)
      this.#fade(id)
    }
  }

  /** Has `cards`, by their ids, wear what agent `name` asks to do to them, and no others; `hue` is the agent's. */
  ask(name: string, hue: string | undefined, cards: ReadonlyMap<string, string>, doc: ProjectDocument): void {
    const was = this.#asked
    this.#asked = new Map(
      [...cards].flatMap(([id, word]) =>
        placesOf(id, doc).map((place) => [place, { agent: '', name, hue: hue ?? HUES[0], word }] as const),
      ),
    )
    for (const place of new Set([...was.keys(), ...this.#asked.keys()])) this.#show(place)
  }

  /** Lets the mark of agent `id` go once it was seen. */
  #fade(id: string): void {
    this.#later(id, LINGER_MS, () => {
      const now = this.#at.get(id)
      if (!now) return
      this.#put(id, now.places, { ...now.mark, fading: true })
      this.#later(id, FADE_MS, () => this.#clear(id))
    })
  }

  of(place: string): Mark | undefined {
    return this.#shown.get(place)
  }

  listen(place: string, listener: () => void): () => void {
    const listeners = this.#listeners.get(place) ?? new Set()
    this.#listeners.set(place, listeners.add(listener))
    return () => {
      listeners.delete(listener)
      if (!listeners.size && this.#listeners.get(place) === listeners) this.#listeners.delete(place)
    }
  }

  #later(id: string, ms: number, then: () => void): void {
    this.#timers.set(id, setTimeout(then, ms))
  }

  #drop(id: string): void {
    this.#over.delete(id)
    this.#clear(id)
  }

  #clear(id: string): void {
    clearTimeout(this.#timers.get(id))
    this.#timers.delete(id)
    const was = this.#at.get(id)
    this.#at.delete(id)
    for (const place of was?.places ?? []) this.#show(place)
  }

  #put(id: string, places: readonly string[], mark: Mark): void {
    const was = this.#at.get(id)
    this.#at.delete(id)
    this.#at.set(id, { places, mark })
    for (const place of new Set([...(was?.places ?? []), ...places])) this.#show(place)
  }

  /** What is asked before what is done, and of several agents at one place the one that came last. */
  #show(place: string): void {
    const mark = this.#asked.get(place) ?? [...this.#at.values()].findLast((at) => at.places.includes(place))?.mark
    if (same(mark, this.#shown.get(place))) return
    if (mark) this.#shown.set(place, mark)
    else this.#shown.delete(place)
    for (const listener of this.#listeners.get(place) ?? []) listener()
  }
}

const kept = new WeakMap<Store, Marks>()

/** The marks of `store`'s pages, which follow its agents from the first time they are asked for. */
export function marksOf(store: Store): Marks {
  const had = kept.get(store)
  if (had) return had
  const marks = new Marks()
  kept.set(store, marks)
  const take = () => marks.take(store.state.agents, store.state.doc)
  take()
  store.subscribe(take)
  return marks
}
