/** The edit and the canvas share a bin of actual project files, not a list of recipes or of paths to open. */
import type { ProjectDocument } from '@picreation/core'
import type { MediaEntry, MediaMatch } from './filmCreation'
import type { Film } from './film'
import { followCut } from './followCut'
import { cardTitle, currentResult, readImage, shownResult, type Offering, type Result } from './image'
import { mediaOf, type MediaAsset } from './media'
import { MEDIA_ID, mediaKindOf, PICTURE_ID } from './mediaId'
import { sourceAt } from './retime'
import type { SettingRef } from './shotPlaces'
import { shotWords } from './shotWords'
import { shotDisplayNumber } from './storyboard'
import { clipAt, endOf, laidOut, type FilmSource, type PlayedClip, type PlayedSound } from './timeline'

const kinds = { image: '图片', video: '视频', audio: '音频' }

// Only editorial fields are searchable. A pasted path, URL or credential is not a description, even in a name.
export const privateText =
  /[\\/]\S|@\S+\.\S+|\b[0-9a-f]{64}\b|\b(?:bearer\s+|sk-[\w-]{8,})|(?:token|secret|password|authorization|api[-_ ]?key|密钥|密码)["']?\s*[:=：]/iu
const words = (...fields: (string | undefined)[]) =>
  fields
    .filter((field) => field && !privateText.test(field))
    .join(' · ')
    .replace(/\s+/gu, ' ')
    .trim()

/** File ids have a fixed-width digest. Keep every bit and the format, so a new file cannot change an existing ref. */
export const refOf = (asset: string) => `m-${BigInt(`0x${asset.slice(0, 64)}`).toString(36)}-${asset.slice(65)}`

export function creationMedia(doc: ProjectDocument, film: Film, offering: Offering): MediaEntry[] {
  const files = new Map<string, { source: FilmSource; labels: Set<string>; uses: MediaEntry['uses'] }>()
  function add(source: FilmSource, label: string, card?: string) {
    const { asset, kind, duration, poster, width, height } = source
    // An M4A take is stored with the common MP4 suffix after its tracks have been checked.
    if (!MEDIA_ID.test(asset) || (mediaKindOf(asset) !== kind && !(kind === 'audio' && asset.endsWith('.mp4')))) return
    let file = files.get(asset)
    if (!file) {
      file = { source: { asset, kind, name: words(source.name) || kinds[kind] }, labels: new Set(), uses: [] }
      files.set(asset, file)
    }
    // A material or a kept clip can still name a card that no longer has this file, or was deleted.
    if (card) file.source.nodeId ??= card
    if (duration !== undefined) file.source.duration ??= duration
    if (width !== undefined) file.source.width ??= width
    if (height !== undefined) file.source.height ??= height
    if (poster && PICTURE_ID.test(poster)) file.source.poster ??= poster
    if (label) file.labels.add(label)
    return file
  }

  for (const { source, tags, collection } of film.materials) add(source, words('素材', source.name, collection, ...tags))
  const settings = new Map(film.entities.map((entity) => [entity.id, entity]))
  function setting({ entityId, revisionId }: SettingRef) {
    const entity = settings.get(entityId)
    const revision = entity?.revisions.find(({ id }) => id === revisionId)
    return revision && { name: words(entity?.name, revision.variant, revision.notes), sources: revision.references }
  }
  for (const { name, revisions } of film.entities) {
    for (const { variant, notes, references } of revisions) {
      for (const source of references) add(source, words('设定', name, variant, notes, source.name))
    }
  }

  const shots = new Map<string, string>()
  const linked = new Map<string, string[]>()
  for (const { story, name, shots: records } of film.episodes) {
    const pins = new Map(records.map((record) => [record.id, record.references]))
    for (const [i, shot] of story.shots.entries()) {
      const cast = (pins.get(shot.id) ?? []).flatMap((pin) => setting(pin) ?? [])
      const text = words(
        name,
        story.title,
        shotDisplayNumber(shot, i),
        shotWords(shot, [], 'video'),
        shot.source,
        shot.sound,
        shot.references,
      )
      shots.set(shot.id, words(text, ...cast.map((entry) => entry.name)))
      for (const { sources } of cast) for (const source of sources) add(source, words('分镜参考', text))
      for (const id of shot.imageIds) {
        const links = linked.get(id) ?? []
        links.push(words('分镜参考', text))
        linked.set(id, links)
      }
    }
  }

  for (const node of Object.values(doc.nodes)) {
    const card = readImage(node)
    if (!card) continue
    const shown = shownResult(card)
    const { shotId } = card
    const name = cardTitle(doc, card)
    const shot = shotId && shots.get(shotId)
    function take(media: MediaAsset, result: Result | undefined, label: string) {
      const source = mediaOf(name, media)
      const made = result?.made
      const cast = made?.cast?.map((pin) => setting(pin)?.name) ?? []
      const file = add(source, words(label, source.name, made?.recipe.prompt, ...cast), node.id)
      if (!file) return
      if (shot) file.labels.add(words('分镜', shot))
      if (media === shown) for (const text of linked.get(node.id) ?? []) file.labels.add(text)
    }
    if (shown) take(shown, currentResult(card), '画布当前版本')
    for (const [i, result] of card.results.entries()) if (result !== shown) take(result, result, `画布第 ${i + 1} 版`)
  }

  for (const episode of film.episodes) {
    for (const stored of episode.cuts) {
      const cut = followCut(doc, episode, stored, offering)
      const { clips, sounds, captions } = laidOut(cut)
      const playing = [...clips.values()].filter((clip) => !clip.excluded)
      const title = words('剪辑', episode.name, cut.name)
      function use(track: PlayedClip | PlayedSound, text: string, frame = track.start, item = track.id) {
        const { source, start } = track
        if (!source) return
        const file = add(source, words(title, source.name))
        if (!file) return
        const second = sourceAt(track, frame - start) / cut.fps
        file.uses.push({
          episodeId: episode.id,
          cutId: cut.id,
          frame,
          item,
          text,
          ...(source.kind !== 'image' && second < (source.duration ?? Infinity) && { second }),
        })
      }
      // Prefer the words' own time over the start of a longer transcript or shot containing the same words.
      for (const { item, played, start } of captions.values()) {
        if (!played) continue
        const anchor = item.soundId ?? (typeof item.start === 'number' ? undefined : item.start[0])
        const sound = anchor && sounds.get(anchor)?.played
        const frame = sound ? Math.max(sound.start, start + (item.lead ?? 0)) : played.start
        const track = sound || clipAt(playing, frame)
        if (track && frame < endOf(track)) use(track, words(item.lane ? '标题' : '字幕', item.text), frame, item.id)
      }
      for (const clip of clips.values()) {
        if (!clip.source) continue
        const text = words(title, clip.name, clip.shotId && shots.get(clip.shotId))
        if (clip.excluded) add(clip.source, text)
        else use(clip, text)
      }
      for (const layer of cut.overlays ?? []) {
        const text = words(title, layer.name)
        if (layer.excluded) add(layer.source, text)
        else use(layer, text)
      }
      for (const sound of cut.sounds) {
        const played = sounds.get(sound.id)?.played
        const text = words(title, sound.transcript)
        if (played) use(played, text)
        else if (sound.source) add(sound.source, text)
      }
    }
  }
  return Array.from(files.values(), ({ source, labels, uses }) => ({
    ref: refOf(source.asset),
    source,
    description: [...labels].join('\n'),
    uses,
  }))
}

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
const fillers = new Set(
  '请 帮 我 找 找到 找出 一下 的 那 一 个 段 在 有 和 是 了 镜头 画面 素材 find show me the a an of in on with and at to for where shot clip footage'.split(
    ' ',
  ),
)
const generic = new Set(
  '我们 他们 她们 这个 那个 画布 素材 视频 图片 音频 字幕 分镜 剪辑 版本 当前 设定 参考 he she it him her they them this that we you is are was were video image audio scene'.split(
    ' ',
  ),
)
const fold = (text: string) => text.normalize('NFKC').toLowerCase()

/** Segment just the question. Chinese names can occur inside a longer word; English “rain” should not find “train”. */
function termsOf(query: string, focused: boolean) {
  const terms = new Set<string>()
  const single = new Set<string>()
  let previous = ''
  for (const { segment, isWordLike } of segmenter.segment(query)) {
    const last = previous
    previous = ''
    if (!isWordLike || fillers.has(segment) || /^[他她它你我](?:在|的)?$/u.test(segment)) continue
    // Names and compounds outside the dictionary arrive one character at a time. Keep adjacent pairs, not stray letters.
    if (/^\p{Script=Han}$/u.test(segment)) {
      if (last) terms.add(last + segment)
      previous = segment
      single.add(segment)
      continue
    }
    // Automatic placement needs more than a pronoun, a shot number or one shared character.
    if (focused && (generic.has(segment) || !/\p{L}{2}/u.test(segment))) continue
    terms.add(segment)
  }
  if (!terms.size && !focused) return [...single]
  return [...terms].map((word) => {
    if (!/^[a-z]+$/.test(word)) return word
    const stem = word.replace(/^([a-z]{4,}?)(?:s|ed|ing)$/, '$1')
    return new RegExp(`\\b${stem}(?:s|ed|ing)?\\b`)
  })
}

function excerpt(text: string, at: number): string {
  const from = Math.max(0, at - 30)
  const end = from + 100
  return (from ? '…' : '') + text.slice(from, end) + (end < text.length ? '…' : '')
}

/** Rank by distinct evidence across the file, then by how much is together in a single cue or description. */
export function searchMedia(media: readonly MediaEntry[], query: string, { focused = false } = {}): MediaMatch[] {
  const phrase = fold(query.trim())
  if (!phrase && !focused)
    return media.map(({ ref, description, source }) => ({ ref, reason: excerpt(description.split('\n', 1)[0] || source.name, 0) }))
  const terms = termsOf(phrase, focused)
  if (!terms.length && focused) return []
  const hits: { match: MediaMatch; score: number }[] = []
  for (const { ref, source, description, uses } of media) {
    const covered = new Set<string | RegExp>()
    let best = 0
    let match: MediaMatch = { ref, reason: '' }
    function consider(text: string, second?: number) {
      const line = fold(text)
      let score = 0
      let first = Infinity
      for (const term of terms) {
        const at = typeof term === 'string' ? line.indexOf(term) : line.search(term)
        if (at < 0) continue
        covered.add(term)
        first = Math.min(first, at)
        score++
      }
      const exact = !terms.length || score ? line.indexOf(phrase) : -1
      if (exact >= 0) {
        score += 0.5
        first = exact
      }
      if (score <= best) return
      best = score
      match = { ref, reason: excerpt(text, first), ...(second !== undefined && { second }) }
    }
    for (const use of uses) consider(use.text, use.second)
    for (const text of description.split('\n')) consider(text)
    consider(source.name)
    if (best) hits.push({ match, score: covered.size + best })
  }
  return hits.sort((a, b) => b.score - a.score).map(({ match }) => match)
}
