import type { NodeRecord } from '@picreation/core'
import { expect, it } from 'vitest'
import { atMost, briefly, changesOf } from './activityChanges'

/** What an entry keeps of a card's text that was `was` and is `is`. */
function kept(was: string, is: string) {
  const card = (text: string): NodeRecord => ({ id: 't', type: 'text', position: { x: 0, y: 0 }, params: { text } })
  const document = { nodes: { t: card(is) }, edges: {} }
  const [change] = changesOf([{ table: 'nodes', id: 't', before: card(was), after: card(is) }], document, (text) => text).changes ?? []
  return [change?.before, change?.after]
}

it('keeps both sides of a changed prompt whole', () => {
  const [was, is] = ['白天', '夜景'].map((word) => `${'海'.repeat(200)}${word}${'浪'.repeat(200)}`) as [string, string]
  expect(kept(was, is)).toEqual([{ text: was }, { text: is }])
})

it('keeps of a text too long for that what differs, wherever in it that is', () => {
  const [was, is] = ['白天', '夜景'].map((word) => `${'海'.repeat(9000)}${word}${'浪'.repeat(9000)}`) as [string, string]
  const part = (word: string) => ({ text: `…${'海'.repeat(100)}${word}${'浪'.repeat(1898)}…`, length: 18_002 })
  expect(kept(was, is)).toEqual([part('白天'), part('夜景')])
})

it('cuts what is kept of a text down to where it differs for whoever is given many, with the length it had', () => {
  const [was, is] = ['白天', '夜景'].map((word) => `${'海'.repeat(1000)}${word}${'浪'.repeat(900)}`) as [string, string]
  const [before, after] = kept(was, is)
  const other = { field: 'picture', after: { asset: 'x' } }
  const part = (word: string) => ({ text: `…${'海'.repeat(100)}${word}${'浪'.repeat(58)}…`, length: 1902 })
  expect(briefly({ changes: [{ field: 'text', before: before!, after: after! }, other] })).toEqual({
    changes: [{ field: 'text', before: part('白天'), after: part('夜景') }, other],
  })
})

it('leaves moves out of an entry before any other change', () => {
  const moves = Array.from({ length: 60 }, (_, i) => ({ node: `n${i}`, field: 'position' }))
  const words = Array.from({ length: 5 }, (_, i) => ({ node: `n${i}`, field: 'text' }))
  const { changes = [], more } = atMost([...moves, ...words])
  expect([changes.length, changes.slice(-5), more]).toEqual([40, words, 25])
})
