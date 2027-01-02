/** What is known of a model beyond what it can do, for one picking among many: only what its backend or its card says. */
import type { LibraryItem } from '@picreation/plugin-api'
import { shownSaid } from '../said'
import type { BackendModel } from '../shared/api'
import type { LibraryEntry } from '../shared/models'
import { excerpt } from './read'

const megapixels = (pixels: number) => `${Math.round(pixels / 1e4) / 100} MP`
const said = (text: string, max: number) => excerpt(shownSaid(text, []), max)
/** What a person or a page wrote on a card, in marks it cannot close itself, so that it does not pass for a fact beside it. */
const quoted = (text: string, max = 120) => `「${said(text, max).replace(/[「」]/g, '"')}」`

/** The sizes `m` draws; none for one that takes no size, such as a workflow that sets its own. */
function sizeFacts({ limits, takes }: BackendModel): string[] {
  if (!limits || takes?.includes('size') === false) return []
  const { sizes, pixels, side, grid } = limits
  const masked = pixels?.inpaint === undefined ? '' : `, ${megapixels(pixels.inpaint)} with a mask`
  return [
    ...(sizes?.length ? [`sizes ${excerpt(sizes.map((s) => `${s.width}×${s.height}`).join(', '), 160)}`] : []),
    ...(pixels ? [`best at ${megapixels(pixels.native)}, at most ${megapixels(pixels.max)}${masked}`] : []),
    ...(side === undefined ? [] : [`longest side ${side}`]),
    ...(grid === undefined ? [] : [`width and height in multiples of ${grid}`]),
  ]
}

/** How many pictures `m` takes. */
function pictureFacts({ imageInputs }: BackendModel): string[] {
  if (!imageInputs) return []
  const { mode, references, maxReferences, maxImages, required } = imageInputs
  const most = maxReferences ?? (mode === 'references' ? maxImages : undefined)
  return [
    ...(mode === 'source'
      ? ['takes one source picture, no references']
      : references !== undefined
        ? [`needs ${references} reference pictures`]
        : most === undefined
          ? []
          : [`up to ${most} reference pictures`]),
    ...(maxImages !== undefined && mode === undefined ? [`up to ${maxImages} pictures in all`] : []),
    ...(required?.length ? [`needs a picture as ${required.join(', ')}`] : []),
  ]
}

/** What is said of `m` in words, which a long list has no room for; `card` is that of its file in the library. */
export function modelWords(m: BackendModel, card?: LibraryEntry['card']): string[] {
  return [
    // While parts are missing, the note tells how to get them, which the reason it is not ready says already.
    ...(m.note && !m.lacking?.length ? [`about: ${said(m.note, 120)}`] : []),
    ...(card?.notes ? [`notes: ${quoted(card.notes)}`] : []),
    ...(card?.triggerWords?.length ? [`trigger words: ${quoted(card.triggerWords.join(', '))}`] : []),
  ]
}

/** `card` is that of its file in the library, `item` what its backend offers to download it as; a fact nobody states is left out. */
export function modelFacts(m: BackendModel, card?: LibraryEntry['card'], item?: LibraryItem): string[] {
  const best = m.samplingDefaults?.pixels
  const terms = m.licence ?? item?.licence
  const licence = terms
    ? said(`${terms.name}${terms.commercial ? '' : ' (restricted commercial use)'}`, 80)
    : card?.licence && quoted(card.licence, 80)
  return [
    ...sizeFacts(m),
    ...(best && !m.limits?.pixels ? [`best at ${megapixels(best)}`] : []),
    ...pictureFacts(m),
    // An editing tool's own guide states its terms.
    ...(licence && !(m.creative?.studio && terms) ? [`licence ${licence}`] : []),
  ]
}
