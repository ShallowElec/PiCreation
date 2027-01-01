/** What a question to 小派 points at (shared/pointed.ts), as its model is told it: in words, and the pictures themselves. */
import type { ProjectDocument } from '@picreation/core'
import type { Session } from './session'
import type { RunState } from './shared/api'
import { readFilm } from './shared/film'
import { readImage } from './shared/image'
import { stillOf } from './shared/media'
import { PICTURE_SENT_SIDE, picturesPointedAt, type Pointed } from './shared/pointed'
import { KernelError } from './shared/rpc'
import { resultsOf } from './shared/steps'
import { shotDisplayNumber } from './shared/storyboard'
import { downscale, type AgentPicture } from './tools/picture'

/** How many of the cards selected are named. */
const NAMED = 30

export const named = (handles: readonly string[]): string =>
  `${handles.slice(0, NAMED).join(' ')}${handles.length > NAMED ? ` and ${handles.length - NAMED} more` : ''}`

export interface SentPicture extends AgentPicture {
  card: string
  asset: string
}

/**
 * The pictures that go along, small, and the cards whose picture is not to be had. The page names the file it showed,
 * which goes only when that card has it here, so a question can carry no other file of the project.
 */
export async function picturesSent({ bus, project }: Session, pointed: Pointed): Promise<{ pictures: SentPicture[]; missing: string[] }> {
  const wanted = picturesPointedAt(pointed)
  const sent = wanted.map(async ({ card, asset }): Promise<SentPicture[]> => {
    const p = readImage(bus.document.nodes[card])
    const has = [...(p?.results ?? []), ...Object.values(p?.outputs ?? {}).flatMap(resultsOf)]
    const path = has.some((result) => stillOf(result) === asset) ? project.peekAsset(asset) : null
    if (path === null) return []
    const picture = await downscale(path, PICTURE_SENT_SIDE).catch((cause: unknown) => {
      throw new KernelError('unavailable', '有一张选中的图片无法读取，问题未发送：检查图片，或去掉它再发', { cause })
    })
    return [{ card, asset, ...picture }]
  })
  const pictures = (await Promise.all(sent)).flat()
  return { pictures, missing: wanted.flatMap(({ card }) => (pictures.some((picture) => picture.card === card) ? [] : card)) }
}

/** What counts as selected for a tool: what the person's question points at, or for a caller without one the page's own. */
export const selectedFor = (pointed: Pointed | undefined, live: readonly string[]): readonly string[] =>
  pointed ? (pointed.cards ?? []).map(({ id }) => id) : live

/** Where the person is and what they point at, a line each; `handle` is what the model calls a node by. */
export function pointedLines(
  doc: ProjectDocument,
  pointed: Pointed,
  handle: (node: string) => string | undefined,
  runs: readonly Pick<RunState, 'node' | 'state'>[],
): string[] {
  const { page, cards = [], shot, passage, cut, leftOut, follows } = pointed
  const lines = page ? [`The person is at: ${page === 'board' ? 'storyboard' : page === 'edit' ? 'film editor' : page}.`] : []
  const made = (ids: readonly string[]) => {
    const again = ids.filter((id) => runs.some(({ node, state }) => node === id && state !== 'failed')).flatMap((id) => handle(id) ?? [])
    if (again.length) lines.push(`Still being made, with the last finished picture shown if there is one: ${named(again)}.`)
  }
  if (cards.length) {
    const here = cards.flatMap(({ id }) => handle(id) ?? [])
    const gone = cards.filter(({ id }) => !doc.nodes[id]).length
    const other = cards.length - gone - here.length
    if (here.length) lines.push(`${page === 'picture' ? 'Open on its own page' : 'Selected'}: ${named(here)}.`)
    if (gone) lines.push(`${gone} of what they had selected ${gone === 1 ? 'is' : 'are'} no longer in the project.`)
    // A plugin's own card has no handle.
    if (other) lines.push(`${other} selected ${other === 1 ? 'card is' : 'cards are'} of a kind your tools do not read.`)
    made(cards.map(({ id }) => id).filter((id) => doc.nodes[id]))
  }
  const episodeOf = (id: string) => readFilm(doc.nodes).film.episodes.find((episode) => episode.id === id)
  if (shot) {
    const shots = episodeOf(shot.episodeId)?.story.shots ?? []
    const index = shots.findIndex(({ id }) => id === shot.id)
    const card = shot.card === undefined ? undefined : handle(shot.card)
    lines.push(
      index < 0
        ? 'The shot they had selected is no longer in the project.'
        : `Selected shot: number ${JSON.stringify(shotDisplayNumber(shots[index]!, index))}, shotId ${shot.id}, episodeId ${shot.episodeId}${card ? `, card ${card}` : ''}.`,
    )
    if (index >= 0 && card) made([shot.card!])
  }
  if (passage) {
    const { episodeId, start, end, text } = passage
    const now = episodeOf(episodeId)?.story.script.slice(start, end)
    lines.push(
      `Selected in the script of episodeId ${episodeId}: characters ${start} to ${end}. That passage is what they mean.` +
        (now?.startsWith(text) ? '' : ' The script has changed there since; find the passage again before editing it.'),
    )
  }
  if (cut) {
    const box = cut.box ? ' box is [left, top, right, bottom] of the picture, 0 to 1.' : ''
    const { selectedIds = [] } = cut
    const some = selectedIds.length > NAMED
    const told = some ? { ...cut, selectedIds: selectedIds.slice(0, NAMED) } : cut
    const count = some ? ` These are the first ${NAMED} of ${selectedIds.length} selected items.` : ''
    lines.push(
      `In the film editor: ${JSON.stringify(told)}.${count} Frames count from 0, a range leaves out its end.${box} Check it with read_cut.`,
    )
  }
  if (leftOut?.length)
    lines.push(
      `The person left this out of the question: ${leftOut.join(', ')}. If "this" or "here" turns on it, ask or look for it; do not guess.`,
    )
  if (follows) lines.push('The page was following your own edits, so nothing else it showed is what they point at.')
  if (!leftOut?.length && !follows && page && !cards.length && !shot && !passage && !cut) lines.push('Nothing is selected.')
  return lines
}

/** The pictures the person was told would go and that did not, so the model does not speak as if it had seen them. */
export function notAttached(missing: readonly string[], handle: (node: string) => string | undefined): string[] {
  const cards = missing.flatMap((id) => handle(id) ?? [])
  return cards.length ? [`Not attached, as the picture shown then is no longer to be had: ${cards.join(' ')}.`] : []
}

/** The passage itself, which the script's own tools read by page; in the note it is data like the rest. */
export const quotedPassage = ({ passage }: Pointed): string[] =>
  passage
    ? [`The passage${passage.length ? `, its first ${passage.text.length} of ${passage.length} characters` : ''}:\n${passage.text}`]
    : []
