import type { WebContents } from 'electron'
import { expect, it } from 'vitest'
import { GESTURE_MS, pasteOnGesture, watchGestures } from './pasteGate'

type Input = 'click' | 'key' | 'mouse move' | 'key let go'

/** A window watched from time 0, given `inputs` at their times, then asked to paste at each of `asks`: which pasted. */
function pastes(inputs: [Input, number][], asks: number[]): boolean[] {
  const listeners = new Map<string, (event: unknown, input: { type: string }) => void>()
  let pasted = 0
  const contents = {
    on: (name: string, listener: (event: unknown, input: { type: string }) => void) => listeners.set(name, listener),
    paste: () => void pasted++,
  } as unknown as WebContents
  let time = 0
  watchGestures(contents, () => time)
  const send: Record<Input, [string, string]> = {
    click: ['before-mouse-event', 'mouseDown'],
    'mouse move': ['before-mouse-event', 'mouseMove'],
    key: ['before-input-event', 'keyDown'],
    'key let go': ['before-input-event', 'keyUp'],
  }
  const events = [...inputs.map(([input, at]) => ({ at, input })), ...asks.map((at) => ({ at, input: null }))]
  const said: boolean[] = []
  for (const { at, input } of events.sort((a, b) => a.at - b.at)) {
    time = at
    if (input) {
      const [name, type] = send[input]
      listeners.get(name)!({}, { type })
    } else {
      const before = pasted
      said.push(pasteOnGesture(contents, () => time))
      expect(pasted - before).toBe(said.at(-1) ? 1 : 0)
    }
  }
  return said
}

it.each<[string, [Input, number][], number[], boolean[]]>([
  ['with no click or key press', [], [10], [false]],
  ['right after a click', [['click', 10]], [20], [true]],
  ['right after a key press', [['key', 10]], [20], [true]],
  ['once for one click', [['click', 10]], [20, 30], [true, false]],
  [
    'again for the next click',
    [
      ['click', 10],
      ['click', 25],
    ],
    [20, 30],
    [true, true],
  ],
  ['not once the click is too old', [['click', 10]], [10 + GESTURE_MS + 1], [false]],
  [
    'not for the mouse moving or a key let go',
    [
      ['mouse move', 10],
      ['key let go', 11],
    ],
    [20],
    [false],
  ],
])('a server’s page pastes %s', (_, inputs, asks, expected) => {
  expect(pastes(inputs, asks)).toEqual(expected)
})
