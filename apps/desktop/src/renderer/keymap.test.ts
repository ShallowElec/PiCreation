import { describe, expect, it, vi } from 'vitest'
import { KINDS, when, type Contributes, type Kind } from '@picreation/plugin-api'
import type { Contribution } from '@picreation/kernel/shared/api'
import { APP_COMMANDS, APP_KEYBINDINGS } from '@picreation/kernel/shared/appContributions'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { chordOf, chordText, CONTEXT_PRIORITY, holderOf, keymapOf, matchKey, withKeys, type KeyBinding } from './keymap'
import { EVERY_CONTEXT } from './registry'

// The registry's store reads the page's window and location at import, which unit tests do not have.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

type KeyEvent = Parameters<typeof matchKey>[0]

/** The index entries a manifest's contributions make, as the kernel's index lists them. */
const entriesOf = (plugin: string, contributes: Contributes): Contribution[] =>
  (Object.keys(contributes) as Kind[]).flatMap((kind) =>
    (KINDS[kind].entries as (v: unknown) => { id: string; data: unknown }[])(contributes[kind]).map(
      ({ id, data }) => ({ plugin, version: '1.0.0', enabled: true, builtIn: plugin === APP, kind, id, data }) as Contribution,
    ),
  )

const APP_KEYS = keymapOf(entriesOf(APP, { commands: [...APP_COMMANDS], keybindings: APP_KEYBINDINGS }))
/** A plugin whose keys stay clear of the app's. */
const NOTES = keymapOf([
  ...entriesOf(APP, { commands: [...APP_COMMANDS], keybindings: APP_KEYBINDINGS }),
  ...entriesOf('test.notes', {
    commands: [
      { id: 'addNote', title: '添加便签', effect: 'edit' },
      { id: 'pin', title: '钉住便签', effect: 'edit', when: 'selection' },
    ],
    keybindings: [
      { command: 'addNote', keys: ['Shift+J'], when: 'canvas' },
      { command: 'pin', keys: ['P'] },
    ],
  }),
])

const MOD = navigator.platform.startsWith('Mac') ? { metaKey: true } : { ctrlKey: true }
const codeOf = (key: string) => (/^\d$/.test(key) ? `Digit${key}` : /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : key)
const press = (key: string, extra: Partial<KeyEvent> = {}): KeyEvent => ({
  key,
  code: codeOf(key),
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  isComposing: false,
  ...extra,
})
/** The key event a chord string stands for. */
const pressing = (chord: string): KeyEvent => {
  const [, mods = '', key = ''] = /^((?:(?:Mod|Shift|Alt)\+)*)(.+)$/.exec(chord) ?? []
  return press(key, { ...(mods.includes('Mod+') && MOD), shiftKey: mods.includes('Shift+'), altKey: mods.includes('Alt+') })
}
/** The owner's page in `contexts`, whose token holds every scope a key may need. */
const on = (...contexts: string[]) =>
  Object.fromEntries([...contexts, 'scope.view', 'scope.edit', 'scope.run', 'scope.own', 'scope.admin'].map((c) => [c, true]))
const viewing = (...contexts: string[]) => Object.fromEntries([...contexts, 'scope.view'].map((c) => [c, true]))

describe('matchKey', () => {
  it.each([
    ['Mod+Z', press('z', MOD), on('canvas'), 'undo'],
    ['Shift+Mod+Z', press('Z', { ...MOD, shiftKey: true }), on('canvas'), 'redo'],
    ['Mod+Y', press('y', MOD), on('canvas'), 'redo'],
    ['Mod+Z in the depth view', press('z', MOD), on('depth'), 'undo'],
    ['Shift+1, which types !', press('!', { code: 'Digit1', shiftKey: true }), on('canvas'), 'fitAll'],
    ['Shift+1 fits the picture on its page', pressing('Shift+1'), on('canvas', 'selection', 'edit'), 'fitAll'],
    ['Delete', press('Delete'), on('canvas', 'selection'), 'remove'],
    ['Backspace', press('Backspace'), on('canvas', 'selection'), 'remove'],
    ['L', press('l'), on('canvas', 'selection'), 'like'],
    ['F, which shows only the liked pictures, as in review', press('f'), on('canvas', 'selection'), 'onlyLiked'],
    ['Shift+G on a selection, which opens its grid of settings', press('G', { shiftKey: true }), on('canvas', 'selection'), 'sweep'],
    [
      'Enter while editing, which puts away a tool that works at once rather than open focus over it',
      press('Enter'),
      on('canvas', 'selection', 'edit'),
      'putToolAway',
    ],
    ['C', press('c'), on('canvas', 'selection'), 'compare'],
    ['R', press('r'), on('canvas', 'selection'), 'review'],
    ['L in review, which likes the result shown', press('l'), on('review'), 'reviewLike'],
    ['Enter in review', press('Enter'), on('review'), 'reviewPick'],
    ['→ in review', press('ArrowRight'), on('review'), 'reviewNext'],
    ['Mod++, which needs Shift on a US keyboard', press('+', { ...MOD, shiftKey: true }), on('canvas'), 'zoomIn'],
    ['⌥3 on the number pad', press('3', { code: 'Numpad3', altKey: true }), on('canvas'), 'savedView'],
    [
      '4 on the number pad with NumLock off, which types ArrowLeft',
      press('ArrowLeft', { code: 'Numpad4' }),
      on('canvas', 'edit'),
      'previousStep',
    ],
    ['→ on a picture’s page in 3D, which goes to the next state', press('ArrowRight'), on('depth', 'edit'), 'nextStep'],
    ['Enter on a picture’s page in 3D, which takes the older result chosen', press('Enter'), on('depth', 'edit'), 'focusUse'],
    ['3 on a picture’s page in 3D, which chooses the third card', press('3'), on('depth', 'edit'), 'focusCard'],
    ['Mod+Enter on a picture’s page in 3D', press('Enter', MOD), on('depth', 'edit'), 'run'],
    ['I on a picture’s page in 3D, which folds its panel', press('i'), on('depth', 'edit'), 'inspector'],
    ['Shift+P in the library', press('P', { shiftKey: true }), on('library'), 'library'],
    ['Mod+, which opens 设置, as in most apps', press(',', MOD), on('canvas', 'selection'), 'settings'],
    ['Mod+] on a selection, which brings it to the front', press(']', MOD), on('canvas', 'selection'), 'toFront'],
    ['Mod+[ on a selection, which sends it to the back', press('[', MOD), on('canvas', 'selection'), 'toBack'],
    ['[ while editing', press('['), on('canvas', 'selection', 'edit'), 'stepEarlier'],
    ['\\ while editing', press('\\'), on('canvas', 'selection', 'edit'), 'compareStep'],
    ['→ while editing, which goes to the next step', press('ArrowRight'), on('canvas', 'selection', 'edit'), 'nextStep'],
    ['← while editing', press('ArrowLeft'), on('canvas', 'selection', 'edit'), 'previousStep'],
    ['⌥← while editing, which stays with the camera', press('ArrowLeft', { altKey: true }), on('canvas', 'selection', 'edit'), 'back'],
    ['⌥3, which types £ on a Mac', press('£', { code: 'Digit3', altKey: true }), on('canvas'), 'savedView'],
    ['B on a mask step', press('b'), on('canvas', 'selection', 'edit', 'mask'), 'maskBrush'],
    ['Shift+L on a mask step', press('L', { shiftKey: true }), on('canvas', 'selection', 'edit', 'mask'), 'maskLasso'],
    ['L on a mask step, which still likes the picture', press('l'), on('canvas', 'selection', 'edit', 'mask'), 'like'],
    ['O on a mask step', press('o'), on('canvas', 'selection', 'edit', 'mask'), 'maskObject'],
    // The rail shows the mask tools' keys on any step: they choose or add a mask step.
    ['O on a step without a mask', press('o'), on('canvas', 'selection', 'edit'), 'maskObject'],
    ['Shift+L on a step without a mask, not 只看喜欢', press('L', { shiftKey: true }), on('canvas', 'selection', 'edit'), 'maskLasso'],
    ['[ on a mask step, which sizes the brush', press('['), on('canvas', 'selection', 'edit', 'mask'), 'brushSmaller'],
    ['] on a mask step', press(']'), on('canvas', 'selection', 'edit', 'mask'), 'brushLarger'],
    ["a plugin's key", press('J', { shiftKey: true }), on('canvas'), 'test.notes.addNote'],
  ])('matches each binding from its key event: %s', (_, event, contexts, command) => {
    expect(matchKey(event, contexts, NOTES)?.command).toBe(command)
  })

  it.each([
    ['a digit alone, which shows no saved view', press('1'), on('canvas', 'selection')],
    ['L with nothing selected', press('l'), on('canvas')],
    ['] outside edit mode', press(']'), on('canvas', 'selection')],
    ['Delete in the depth view', press('Delete'), on('depth')],
    ['Delete in the library', press('Delete'), on('library')],
    ['N in review, which keeps the camera still', press('n'), on('review')],
    ["a plugin's key whose command's when is false", press('p'), on('canvas')],
    ["Mod+Z on a viewer's page", press('z', MOD), viewing('canvas')],
    ["Delete on a viewer's page", press('Delete'), viewing('canvas', 'selection')],
    ["Mod+Enter on a viewer's page", press('Enter', MOD), viewing('canvas', 'selection')],
  ])('does not match a binding outside its context: %s', (_, event, contexts) => {
    expect(matchKey(event, contexts, NOTES)).toBeUndefined()
  })

  it.each([
    ['Delete, which would delete it', press('Delete')],
    ['R', press('r')],
    ['Mod+D', press('d', MOD)],
    ['Shift+T', press('T', { shiftKey: true })],
    ['Mod+A', press('a', MOD)],
  ])('runs no canvas command on the picture being edited: %s', (_, event) => {
    expect(matchKey(event, on('canvas', 'selection', 'edit'), APP_KEYS)).toBeUndefined()
  })

  const binding = (command: string, when: string, priority?: number): KeyBinding => ({
    command,
    plugin: 'test.x',
    keys: ['X'],
    when,
    label: '',
    ...(priority === undefined ? {} : { priority }),
  })
  it.each([
    ['listed first', [binding('edit.x', 'edit'), binding('canvas.x', 'canvas')], 'edit.x'],
    ['listed last', [binding('canvas.x', 'canvas'), binding('edit.x', 'edit')], 'edit.x'],
    ['over a key of its own', [binding('own.x', 'notes.open'), binding('canvas.x', 'canvas')], 'canvas.x'],
    ['at equal modes, by priority', [binding('low.x', 'canvas'), binding('high.x', 'canvas', 1)], 'high.x'],
  ])('prefers the binding of the higher-priority context, %s', (_, keymap, command) => {
    expect(matchKey(press('x'), on('canvas', 'edit', 'notes.open'), keymap)?.command).toBe(command)
  })

  it.each([
    ['the built-in keymap', APP_KEYS],
    ["a plugin's keys beside it", NOTES],
  ])('has no two bindings on one chord in contexts of equal priority: %s', (_, keymap) => {
    // Each chord of a binding, pressed in each mode its when names alongside the modes that rank the same, has to
    // reach that binding; another binding on the same chord there would take it from one of the two.
    const contexts = Object.keys(CONTEXT_PRIORITY)
    const peersOf = (c: string) => contexts.filter((p) => CONTEXT_PRIORITY[p] === CONTEXT_PRIORITY[c])
    const shadowed = keymap.flatMap((b) =>
      b.keys.flatMap((chord) =>
        contexts
          // A mode the binding names only to stay out of, as `!edit`, is not one where it has to be reached.
          .filter((c) => b.when === undefined || (when(b.when).keys.includes(c) && when(b.when).test(on(...peersOf(c)))))
          .flatMap((c) => {
            const peers = peersOf(c)
            const got = matchKey(pressing(chord), on(...peers), keymap)?.command
            return got === b.command ? [] : [`${b.command} ${chord} in ${c} → ${got}`]
          }),
      ),
    )
    expect(shadowed).toEqual([])
  })

  it.each([['Enter'], ['Escape']])('ignores a key pressed while composing: %s', (key) => {
    expect(matchKey(press(key, { isComposing: true }), on('canvas', 'selection'), APP_KEYS)).toBeUndefined()
  })
})

describe('changing a chord', () => {
  it.each<[string, KeyEvent, string | undefined]>([
    ['a letter with Shift, cased as bindings are', press('l', { shiftKey: true }), 'Shift+L'],
    ['a digit by its place, whatever Alt types there', press('¡', { code: 'Digit1', altKey: true }), 'Alt+1'],
    ['punctuation without the Shift that typed it', press('?', { shiftKey: true }), '?'],
    ['Mod with a named key', press('Enter', MOD), 'Mod+Enter'],
    ['nothing for a modifier alone', press('Shift', { shiftKey: true }), undefined],
  ])('reads the chord a key press makes: %s', (_, event, chord) => {
    expect(chordOf(event)).toBe(chord)
  })

  it('a chord the user gave a command triggers it in place of its own', () => {
    const keymap = withKeys(APP_KEYS, { minimap: ['J'] })
    expect(matchKey(press('j'), on('canvas'), keymap)?.command).toBe('minimap')
    expect(matchKey(press('m'), on('canvas'), keymap)).toBeUndefined()
  })

  it.each<[string, string, string, string | undefined]>([
    ['another command’s in the same mode', 'minimap', 'N', '下一个画框'],
    ['another command’s however its modifiers are ordered and cased', 'tidy', 'Mod+Shift+g', '取消编组'],
    ['a selection command’s, as the selection comes with the canvas', 'minimap', 'L', '喜欢所选图片'],
    ['a canvas command’s, which the selection would take', 'like', 'N', '下一个画框'],
    ['none for a chord only another mode uses', 'like', 'ArrowDown', undefined],
    ['none for the command’s own chord', 'minimap', 'M', undefined],
  ])('a chord a command would take is held by %s', (_, command, chord, holder) => {
    expect(holderOf(APP_KEYS, command, chord, EVERY_CONTEXT)?.label).toBe(holder)
  })
})

describe('writing a chord', () => {
  it.each<[string, boolean, string]>([
    ['Shift+T', true, '⇧T'],
    ['Shift+T', false, 'Shift+T'],
    ['Shift+Mod+G', true, '⇧⌘G'],
    ['Shift+Mod+G', false, 'Ctrl+Shift+G'],
    ['Alt+ArrowLeft', true, '⌥←'],
    ['Alt+ArrowLeft', false, 'Alt+←'],
    ['Mod+0', true, '⌘0'],
    ['Mod+0', false, 'Ctrl+0'],
    ['Mod++', false, 'Ctrl++'],
    ['Escape', false, 'Esc'],
  ])('writes %s in one notation (on a Mac: %s) as %s', (chord, mac, text) => {
    expect(chordText(chord, mac)).toBe(text)
  })
})
