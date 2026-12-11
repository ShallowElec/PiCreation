import { afterEach, expect, it } from 'vitest'
import { covered, holdModal, ownsKeys } from './modal'

const releases: (() => void)[] = []
const hold = (name: string, above?: boolean) => {
  const release = holdModal(name, { above })
  releases.push(release)
  return release
}
afterEach(() => releases.splice(0).forEach((release) => release()))

it('releasing one holder keeps the canvas covered while another holds it', () => {
  const settings = hold('settings')
  const ask = hold('ask', true)
  settings()
  settings()
  expect(covered()).toBe(true)
  ask()
  expect(covered()).toBe(false)
})

it.each([
  ['the last opened card has Escape', [['settings'], ['files']], [], 'files'],
  ['a question above keeps Escape from a card opened after it', [['ask', true], ['settings']], [], 'ask'],
  ['a card has Escape back once the question above it is answered', [['settings'], ['ask', true]], ['ask'], 'settings'],
] as const)('%s', (_, opened, closed, owner) => {
  const release = new Map(opened.map(([name, above]) => [name, hold(name, above)]))
  for (const name of closed) release.get(name)?.()
  expect(['settings', 'files', 'ask'].filter(ownsKeys)).toEqual([owner])
})
