/** Turns an approved text shot list into ordinary, unrun canvas cards. */
import type { NodeRecord, ProjectDocument } from '@picreation/core'
import { FRAME, frameAround, membersOf, readFrame } from '@picreation/kernel/shared/frame'
import { IMAGE, OUT, nodeRect, readImage, shownResult, type ImageParams } from '@picreation/kernel/shared/image'
import { kindOf } from '@picreation/kernel/shared/media'
import { CARD_CHROME, CAST_ROW, CONTROL_ROW, NODE_SIZE, cardFootprint, pictureFootprint } from '@picreation/kernel/shared/layout'
import { shotRuns } from '@picreation/kernel/shared/followCut'
import { lengthText } from '@picreation/kernel/shared/shotLength'
import { shotAt } from '@picreation/kernel/shared/shotPlaces'
import { shotRecipe } from '@picreation/kernel/shared/shotRecipe'
import type { StoryDraft } from '@picreation/kernel/shared/story'
import { NOTE, textBox, type TextParams } from '@picreation/kernel/shared/text'
import type { Point } from '../canvas/camera'
import { clearSpot } from '../canvas/geometry'
import { allRects } from '../actions/added'
import * as image from '../actions/image'
import { send } from '../actions/commands'
import type { Store } from '../store'
import type { Shot } from './plan'

export type StoryPlan = StoryDraft

/** Existing generated stills that can safely feed a shot's reference socket. */
export function referenceChoices(doc: ProjectDocument): { id: string; name: string }[] {
  return Object.values(doc.nodes).flatMap((node) => {
    const picture = readImage(node)
    const result = picture && shownResult(picture)
    return result && kindOf(result) === 'image' ? [{ id: node.id, name: picture.name }] : []
  })
}

/**
 * What of the canvas shows the boards that pictures `ids` stand in: the innermost frame round each, whose name, script
 * and notes show with it, or the picture itself where no frame holds it.
 */
export function boardsOf(doc: ProjectDocument, ids: readonly string[]): string[] {
  const rectOf = (node: NodeRecord) => {
    const picture = readImage(node)
    return picture && nodeRect(node, picture)
  }
  const frames = Object.values(doc.nodes)
    .flatMap((node) => {
      const f = readFrame(node)
      return f ? [{ id: node.id, area: f.w * f.h, holds: new Set(membersOf(doc, node.id, rectOf)) }] : []
    })
    .sort((a, b) => a.area - b.area)
  return [...new Set(ids.map((id) => frames.find(({ holds }) => holds.has(id))?.id ?? id))]
}

/** What the note beside a shot's card says; `seconds` is how long the shot is, as its page has it. */
const detail = (shot: Shot, seconds: number): string =>
  [
    shot.size && `景别：${shot.size}`,
    shot.camera && `运镜：${shot.camera}`,
    shot.people && `角色：${shot.people}`,
    shot.scene && `场景：${shot.scene}`,
    shot.sound && `声音：${shot.sound}`,
    shot.duration && `时长：${lengthText(seconds)}`,
    shot.references && `参考图：${shot.references}`,
    shot.source && `来源：${shot.source}`,
  ]
    .filter(Boolean)
    .join('\n')

/**
 * Adds one horizontal row of ordinary image cards, its notes and its enclosing frame in one undoable canvas edit.
 * Cards are deliberately left unrun, each saying what its shot does (kernel shared/image.ts `promptOf`) until it is given
 * a prompt of its own. It tells the frame and the pictures it added.
 */
export async function applyShots(store: Store, plan: StoryPlan, at: Point): Promise<{ frame: string; pictures: string[] }> {
  if (!plan.shots.length) throw new Error('请先添加镜头')
  const available = new Set(referenceChoices(store.state.doc).map((choice) => choice.id))
  const invalid = plan.shots.findIndex((shot) => shot.imageIds.some((id) => !available.has(id)))
  if (invalid !== -1) throw new Error(`镜头 ${plan.shots[invalid]?.number || invalid + 1} 的参考图已失效，请重新选择`)

  const gap = 80
  const shots = plan.shots.map((shot) => {
    const { doc, backend } = store.state
    const recipe = shotRecipe(doc, shot.id, image.newRecipe(store), backend)
    const words = detail(shot, shotRuns(doc, shot, backend).seconds)
    const cast = shotAt(doc.nodes, shot.id)?.settings.length ?? 0
    return { shot, recipe, height: (NODE_SIZE * recipe.height) / recipe.width, room: cast * CAST_ROW, words }
  })
  const width = shots.length * NODE_SIZE + Math.max(0, shots.length - 1) * gap
  const imageHeight = Math.max(...shots.map((shot) => shot.height))
  // Each note stands clear of its card's words, of who comes along with it and of the controls it shows while selected, at
  // the height of all the others.
  const below = CARD_CHROME.bottom + CONTROL_ROW + CARD_CHROME.top
  const noteTop = Math.max(...shots.map((shot) => shot.height + shot.room)) + below
  const noteHeight = Math.max(0, ...shots.map((shot) => (shot.words ? textBox(shot.words).h : 0)))
  const script = plan.script
  const scriptBox = script.trim() ? textBox(script) : null
  const contentHeight = (noteHeight ? noteTop + noteHeight : imageHeight) + (scriptBox ? scriptBox.h + 52 : 0)
  const middle = clearSpot(at, { w: width + 80, h: contentHeight + 80 }, allRects(store))
  const left = middle.x - width / 2
  const top = middle.y - contentHeight / 2 + (scriptBox ? scriptBox.h + 52 : 0)
  const nodes: { key: string; type: string; position: Point; params: Record<string, unknown> }[] = []
  const edges: { from: string; to: string; port: string; fromPort: string }[] = []

  for (const [index, item] of shots.entries()) {
    const { shot, recipe, words } = item
    const key = `shot-${index}`
    const picture: ImageParams = {
      name: shot.number ? `镜头 ${shot.number}` : `镜头 ${index + 1}`,
      shotId: shot.id,
      recipe,
      results: [],
      current: 0,
      size: NODE_SIZE,
      steps: [],
      outputs: {},
    }
    const x = left + index * (NODE_SIZE + gap)
    // Under its card, which grows down over it with who comes along.
    if (words)
      nodes.push({
        key: `note-${index}`,
        type: NOTE,
        position: { x, y: top + noteTop },
        params: { name: `镜头 ${shot.number || index + 1}`, text: words } satisfies TextParams,
      })
    nodes.push({ key, type: IMAGE, position: { x, y: top }, params: picture })
    for (const source of new Set(shot.imageIds)) edges.push({ from: source, to: key, port: 'reference', fromPort: OUT })
  }
  if (script && scriptBox)
    nodes.push({
      key: 'script',
      type: NOTE,
      position: { x: left, y: top - scriptBox.h - 52 },
      params: { name: `${plan.title || '分镜'}·剧本`, text: script } satisfies TextParams,
    })

  const pictureHeights = new Map(shots.map((item, index) => [`shot-${index}`, item.height]))
  const boxes = nodes.map((node) =>
    node.type === IMAGE
      ? pictureFootprint({ x: node.position.x, y: node.position.y, w: NODE_SIZE, h: pictureHeights.get(node.key) ?? imageHeight })
      : cardFootprint({ x: node.position.x, y: node.position.y, ...textBox((node.params as TextParams).text) }),
  )
  const frame = frameAround(boxes, plan.title.trim() || '分镜')
  if (!frame) throw new Error('请先添加镜头')
  nodes.unshift({ key: 'frame', type: FRAME, position: frame.position, params: frame.params })
  const outcome = await send('canvas.paste', { nodes, edges }, undefined, store.state.rev, store.state.documentId)
  if (!outcome.ok) throw new Error('添加到画布失败，请重试')
  const { ids } = outcome.result as { ids: [string, ...string[]] }
  // The store can be one broadcast behind immediately after a command. The returned order is the contract here.
  return { frame: ids[0], pictures: ids.filter((_, index) => nodes[index]?.type === IMAGE) }
}
