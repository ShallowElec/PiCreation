import { describe, expect, it } from 'vitest'
import { CONTEXT_PRIORITY, KEYMAP, matchKey, type KeyBinding, type KeyContext } from './keymap'

type KeyEvent = Parameters<typeof matchKey>[0]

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
const on = (...contexts: KeyContext[]) => new Set(contexts)

describe('matchKey', () => {
  it.each([
    ['Mod+Z', press('z', MOD), on('canvas'), 'undo'],
    ['Shift+Mod+Z', press('Z', { ...MOD, shiftKey: true }), on('canvas'), 'redo'],
    ['Mod+Y', press('y', MOD), on('canvas'), 'redo'],
    ['Mod+Z in the depth view', press('z', MOD), on('depth'), 'undo'],
    ['Shift+1, which types !', press('!', { code: 'Digit1', shiftKey: true }), on('canvas'), 'fitAll'],
    ['Delete', press('Delete'), on('canvas', 'selection'), 'remove'],
    ['Backspace', press('Backspace'), on('canvas', 'selection'), 'remove'],
    ['L', press('l'), on('canvas', 'selection'), 'like'],
    ['Shift+L', press('L', { shiftKey: true }), on('canvas', 'selection'), 'onlyLiked'],
    ['C', press('c'), on('canvas', 'selection'), 'compare'],
    ['Mod++, which needs Shift on a US keyboard', press('+', { ...MOD, shiftKey: true }), on('canvas'), 'zoomIn'],
    ['2 on the number pad in the depth view', press('2', { code: 'Numpad2' }), on('depth'), 'layer'],
    ['2 on the number pad with NumLock off, which types ArrowDown', press('ArrowDown', { code: 'Numpad2' }), on('depth'), 'layerDown'],
    ['Shift+P in the library', press('P', { shiftKey: true }), on('library'), 'library'],
  ])('matches each binding from its key event: %s', (_, event, contexts, id) => {
    expect(matchKey(event, contexts, KEYMAP)?.id).toBe(id)
  })

  it.each([
    ['a layer digit outside the depth view', press('1'), on('canvas', 'selection')],
    ['L with nothing selected', press('l'), on('canvas')],
    ['Delete in the depth view', press('Delete'), on('depth')],
    ['Delete in the library', press('Delete'), on('library')],
  ])('does not match a binding outside its context: %s', (_, event, contexts) => {
    expect(matchKey(event, contexts, KEYMAP)).toBeUndefined()
  })

  const inCanvas: KeyBinding = { id: 'canvas.x', keys: ['X'], when: ['canvas'], label: '', group: '' }
  const inEdit: KeyBinding = { id: 'edit.x', keys: ['X'], when: ['edit'], label: '', group: '' }
  it.each([
    ['listed first', [inEdit, inCanvas]],
    ['listed last', [inCanvas, inEdit]],
  ])('prefers the binding of the higher-priority context, %s', (_, keymap) => {
    expect(matchKey(press('x'), on('canvas', 'edit'), keymap)?.id).toBe('edit.x')
  })

  it.each([['the built-in keymap', KEYMAP]])('has no two bindings on one chord in contexts of equal priority: %s', (_, keymap) => {
    // Each chord of a binding, pressed in each of its contexts alongside the contexts that rank the same, has to reach
    // that binding; another binding on the same chord there would take it from one of the two.
    const contexts = Object.keys(CONTEXT_PRIORITY) as KeyContext[]
    const shadowed = keymap.flatMap((b) =>
      b.keys.flatMap((chord) =>
        b.when.flatMap((c) => {
          const peers = new Set(contexts.filter((p) => CONTEXT_PRIORITY[p] === CONTEXT_PRIORITY[c]))
          const got = matchKey(pressing(chord), peers, keymap)?.id
          return got === b.id ? [] : [`${b.id} ${chord} in ${c} → ${got}`]
        }),
      ),
    )
    expect(shadowed).toEqual([])
  })

  it.each([['Enter'], ['Escape']])('ignores a key pressed while composing: %s', (key) => {
    expect(matchKey(press(key, { isComposing: true }), on('canvas', 'selection'), KEYMAP)).toBeUndefined()
  })
})
