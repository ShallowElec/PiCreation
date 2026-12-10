import type { NodeRecord, ProjectDocument } from '@picreation/core'
import { describe, expect, it } from 'vitest'
import { FRAME, frameAround, membersOf, type Box } from './frame'
import { CARD_CHROME, CONTROL_ROW, pictureFootprint } from './layout'

const frame = (id: string, x: number, y: number): NodeRecord => ({
  id,
  type: FRAME,
  position: { x, y },
  params: { name: '分组', w: 1000, h: 1000, collapsed: false },
})
const node = (id: string, type: string, x: number, y: number): NodeRecord => ({ id, type, position: { x, y }, params: {} })
const docOf = (...nodes: NodeRecord[]): ProjectDocument => ({
  nodes: Object.fromEntries(nodes.map((n) => [n.id, n])),
  edges: {},
})
const sized = (n: NodeRecord): Box => ({ ...n.position, w: 200, h: 100 })

describe('membersOf', () => {
  it('counts a node of a type no plugin provides when its middle is inside the frame', () => {
    const doc = docOf(frame('f', 0, 0), node('card', 'someone/thing', 100, 100), node('away', 'someone/thing', 2000, 0))
    expect(membersOf(doc, 'f', sized)).toEqual(['card'])
  })

  it('leaves out a frame that lies inside another', () => {
    const doc = docOf(frame('f', 0, 0), frame('inner', 100, 100))
    expect(membersOf(doc, 'f', sized)).toEqual([])
  })
})

describe('frameAround', () => {
  it('leaves as much room under a picture showing its control row as above its title', () => {
    const media = { x: 100, y: 100, w: 320, h: 240 }
    const { position, params } = frameAround([pictureFootprint(media)], '画框 1')!
    const above = media.y - CARD_CHROME.top - position.y
    const below = position.y + params.h - (media.y + media.h + CARD_CHROME.bottom + CONTROL_ROW)
    expect(below).toBe(above)
  })
})
