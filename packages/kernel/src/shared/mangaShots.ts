import type { StudioData } from '@picreation/plugin-api'
import { linesOf } from './shotLength'
import { storyShot } from './shotTable'

export type MangaPage = NonNullable<StudioData['pages']>[number]
type Box = MangaPage['panels'][number]
const whole: Box = [0, 0, 1, 1]

/** The same half-open pixel rectangle on the upright original in both the page and the agent. */
export function panelPixels([l, t, r, b]: Box, { width, height }: { width: number; height: number }) {
  const left = Math.floor(l * width)
  const top = Math.floor(t * height)
  return { left, top, width: Math.ceil(r * width) - left, height: Math.ceil(b * height) - top }
}

/** A portrait may extend outside its panel. Do not name a person in a panel the portrait doesn't touch. */
export function characterPanel(panels: Box[], [l, t, r, b]: Box) {
  let largest = 0
  let panel: number | undefined
  for (const [i, [x, y, right, bottom]] of panels.entries()) {
    const area = Math.max(0, Math.min(r, right) - Math.max(l, x)) * Math.max(0, Math.min(b, bottom) - Math.max(t, y))
    if (area > largest) {
      largest = area
      panel = i
    }
  }
  return panel
}

/** A name that the board would read as a sound effect or split at a colon still belongs in the cast. */
export function dialogueName(name?: string): string {
  const speaker = name?.trim()
  return speaker && linesOf(`${speaker}：…`)[0]?.speaker === speaker ? speaker : '对白'
}

export const withWholePage = (page: MangaPage) => !page.panels.length || page.dialogue.some((line) => line.panel === undefined)

/** Keep reading order, including silent panels. Unplaced bubbles go on the page, never onto a guessed speaker or panel. */
export function mangaFrames(pages: MangaPage[], newId: () => string) {
  return pages.flatMap((data, page) => {
    const { panels, characters, dialogue } = data
    const cast = Map.groupBy(characters, ({ box }) => characterPanel(panels, box))
    const bubbles = Map.groupBy(dialogue, (line) => line.panel)
    const boxes = withWholePage(data) ? [...panels, whole] : panels
    return boxes.map((box, i) => {
      const panel = i === panels.length ? undefined : i
      const names = new Set<string>()
      for (const { name } of cast.get(panel) ?? []) if (name?.trim()) names.add(name.trim())
      const lines: string[] = []
      for (const { speaker, text } of bubbles.get(panel) ?? []) {
        if (speaker?.trim()) names.add(speaker.trim())
        // A line wrap in one speech bubble must not introduce a second speaker in the storyboard.
        const words = text.trim().replace(/[\r\n\p{Zl}\p{Zp}]+/gu, ' ')
        if (words) lines.push(`${dialogueName(speaker)}：${words}`)
      }
      const label = panel !== undefined ? `第 ${panel + 1} 格` : panels.length ? '未分格对白' : '整页'
      const shot = storyShot(newId(), {
        action: `漫画第 ${page + 1} 页 · ${label}`,
        people: [...names].join('、'),
        sound: lines.join('\n'),
      })
      return { shot, page, box }
    })
  })
}
