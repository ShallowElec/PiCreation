/**
 * The canvas's keyboard shortcuts as one table, read by the canvas's key handler and by the shortcuts page, so the two
 * cannot drift apart.
 */

/** A mode the canvas can be in; a binding works only in the modes it names. */
export type KeyContext = 'canvas' | 'depth' | 'edit' | 'library' | 'selection'

/** When a chord is bound in several active modes, the narrower mode wins. */
export const CONTEXT_PRIORITY: Record<KeyContext, number> = { edit: 4, depth: 3, library: 3, selection: 2, canvas: 1 }

export interface KeyBinding {
  id: string
  /**
   * Chords, any of which triggers the binding: modifiers then a key, joined by `+`, such as `Mod+Z`, `Shift+1` or
   * `Mod++`. Mod is ⌘ on a Mac and Ctrl elsewhere. The key is a letter, a digit, a `KeyboardEvent.key` name such as
   * `Enter`, or a punctuation character.
   */
  keys: readonly string[]
  when: readonly KeyContext[]
  label: string
  group: string
}

export const KEYMAP = [
  { id: 'fitAll', keys: ['Shift+1'], when: ['canvas'], label: '显示全部', group: '画布' },
  { id: 'fitSelection', keys: ['Shift+2'], when: ['canvas'], label: '显示所选', group: '画布' },
  { id: 'zoomReset', keys: ['Mod+0'], when: ['canvas'], label: '缩放至 100%', group: '画布' },
  { id: 'zoomIn', keys: ['Mod+=', 'Mod++'], when: ['canvas'], label: '放大', group: '画布' },
  { id: 'zoomOut', keys: ['Mod+-'], when: ['canvas'], label: '缩小', group: '画布' },
  { id: 'run', keys: ['Mod+Enter'], when: ['canvas'], label: '生成所选图片', group: '图片' },
  { id: 'variant', keys: ['Mod+D'], when: ['canvas'], label: '生成变体', group: '图片' },
  { id: 'like', keys: ['L'], when: ['selection'], label: '喜欢所选图片', group: '图片' },
  { id: 'onlyLiked', keys: ['Shift+L'], when: ['canvas'], label: '只看喜欢的图片', group: '图片' },
  { id: 'compare', keys: ['C'], when: ['selection'], label: '并排对比所选图片', group: '图片' },
  { id: 'export', keys: ['Mod+E'], when: ['selection'], label: '导出所选图片', group: '图片' },
  { id: 'selectAll', keys: ['Mod+A'], when: ['canvas'], label: '选中全部图片', group: '图片' },
  { id: 'group', keys: ['Mod+G'], when: ['canvas'], label: '编组所选图片', group: '图片' },
  { id: 'ungroup', keys: ['Shift+Mod+G'], when: ['canvas'], label: '取消编组', group: '图片' },
  { id: 'remove', keys: ['Delete', 'Backspace'], when: ['canvas'], label: '删除所选图片或连线', group: '图片' },
  { id: 'undo', keys: ['Mod+Z'], when: ['canvas', 'depth'], label: '撤销', group: '图片' },
  { id: 'redo', keys: ['Shift+Mod+Z', 'Mod+Y'], when: ['canvas', 'depth'], label: '重做', group: '图片' },
  { id: 'escape', keys: ['Escape'], when: ['canvas', 'depth', 'edit', 'library', 'selection'], label: '退出或取消选择', group: '图片' },
  { id: 'openDepth', keys: ['Enter'], when: ['selection'], label: '打开细节层', group: '细节层' },
  // One digit per card in the depth view's stack (LAYERS in canvas/Layers.tsx).
  { id: 'layer', keys: ['1', '2', '3', '4', '5'], when: ['depth'], label: '跳到第 1–5 层', group: '细节层' },
  { id: 'layerDown', keys: ['ArrowDown'], when: ['depth'], label: '下一层', group: '细节层' },
  { id: 'layerUp', keys: ['ArrowUp'], when: ['depth'], label: '上一层', group: '细节层' },
  { id: 'runOpen', keys: ['Mod+Enter'], when: ['depth'], label: '生成这张图片', group: '细节层' },
  { id: 'library', keys: ['Shift+P'], when: ['canvas', 'library'], label: '查看所有项目，或回到当前项目', group: '项目' },
  { id: 'openIsland', keys: ['Enter'], when: ['library'], label: '打开所选项目', group: '项目' },
] as const satisfies readonly KeyBinding[]

export type KeyId = (typeof KEYMAP)[number]['id']

const MAC = navigator.platform.startsWith('Mac')

type KeyEvent = Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'isComposing'>

/** A chord of KeyBinding.keys taken apart, for matching it and for showing it. */
interface Chord {
  mod: boolean
  shift: boolean
  alt: boolean
  key: string
}

export function parseChord(chord: string): Chord {
  // The key may itself be `+`, so the modifiers are taken from the front.
  const [, mods = '', key = ''] = /^((?:(?:Mod|Shift|Alt)\+)*)(.+)$/.exec(chord) ?? []
  return { mod: mods.includes('Mod+'), shift: mods.includes('Shift+'), alt: mods.includes('Alt+'), key }
}

function pressed(chord: string, e: KeyEvent): boolean {
  const { mod, shift, alt, key } = parseChord(chord)
  const modDown = MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey
  const plain = !e.metaKey && !e.ctrlKey
  if ((mod ? !modDown : !plain) || alt !== e.altKey) return false
  // Digits by their place on the keyboard: with Shift, or on a layout such as AZERTY, the row types other characters.
  // The number pad only when it types the digit: with NumLock off its keys are arrows, End, Page Down and the like.
  if (/^\d$/.test(key)) {
    return shift === e.shiftKey && (e.code === `Digit${key}` || (e.code === `Numpad${key}` && e.key === key))
  }
  if (/^[a-z]$/i.test(key)) return shift === e.shiftKey && e.key.toLowerCase() === key.toLowerCase()
  if (key.length > 1) return shift === e.shiftKey && e.key === key
  // Punctuation: whether typing it needs Shift depends on the layout, so Shift is not part of it.
  return e.key === key
}

/**
 * The binding `event` triggers when the canvas is in `contexts`: among the bindings of active contexts whose chord was
 * pressed, the one of the highest-priority context. Nothing while an input method is composing, whose keys pick
 * characters.
 */
export function matchKey<B extends KeyBinding>(event: KeyEvent, contexts: ReadonlySet<KeyContext>, keymap: readonly B[]): B | undefined {
  if (event.isComposing) return undefined
  let found: B | undefined
  let rank = 0
  for (const binding of keymap) {
    const priority = Math.max(0, ...binding.when.filter((c) => contexts.has(c)).map((c) => CONTEXT_PRIORITY[c]))
    if (priority > rank && binding.keys.some((chord) => pressed(chord, event))) {
      found = binding
      rank = priority
    }
  }
  return found
}
