/**
 * The keyboard shortcuts as one table, merged from the contributions index: the app's own keybindings (APP_MANIFEST)
 * and every enabled plugin's. The canvas's key handler and the shortcuts page both read it, so the two cannot drift
 * apart.
 */
import { when, type WhenContext } from '@picreation/plugin-api'
import type { Contribution } from '@picreation/kernel/shared/api'
import { contributionId } from '@picreation/kernel/shared/appContributions'

/**
 * When a chord is bound in several active modes, the narrower mode wins. Any other context key a `when` names ranks
 * below them all.
 */
export const CONTEXT_PRIORITY: Readonly<Record<string, number>> = {
  review: 5,
  mask: 5,
  edit: 4,
  // Above the library, which the page is never in together with it, so Enter can open a project in one and take the
  // chosen card in the other.
  depth: 4,
  library: 3,
  selection: 2,
  canvas: 1,
}

export interface KeyBinding {
  /** The command's global id: bare for the app's own, `<plugin id>.<id>` for a plugin's. */
  command: string
  plugin: string
  /**
   * Chords, any of which triggers the binding: modifiers then a key, joined by `+`, such as `Mod+Z`, `Shift+1` or
   * `Mod++`. Mod is ⌘ on a Mac and Ctrl elsewhere. The key is a letter, a digit, a `KeyboardEvent.key` name such as
   * `Enter`, or a punctuation character.
   */
  keys: readonly string[]
  /** The binding's and its command's `when`, both of which must hold. */
  when?: string
  /** Between bindings of one chord in modes of equal rank, the higher wins. */
  priority?: number
  label: string
  /** Its group on the shortcuts page; a plugin's command without one goes under the plugin's name. */
  group?: string
}

/** Both conditions, either of which may be absent. */
const both = (a: string | undefined, b: string | undefined) => (a && b ? `(${a}) && (${b})` : (a ?? b))

/** Every enabled keybinding with its command, in index order, so the app's come first. */
export function keymapOf(entries: readonly Contribution[]): KeyBinding[] {
  const commands = new Map(entries.flatMap((e) => (e.kind === 'commands' && e.enabled ? [[`${e.plugin} ${e.id}`, e] as const] : [])))
  return entries.flatMap((e) => {
    if (e.kind !== 'keybindings' || !e.enabled) return []
    const c = commands.get(`${e.plugin} ${e.data.command}`)
    if (!c) return []
    const condition = both(c.data.when, e.data.when)
    return [
      {
        command: contributionId(c),
        plugin: e.plugin,
        keys: e.data.keys,
        label: c.data.title,
        ...(condition === undefined ? {} : { when: condition }),
        ...(e.data.priority === undefined ? {} : { priority: e.data.priority }),
        ...(c.data.category === undefined ? {} : { group: c.data.category }),
      },
    ]
  })
}

const MAC = navigator.platform.startsWith('Mac')

type KeyEvent = Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'isComposing'>

/** A chord of KeyBinding.keys taken apart, for matching it and for showing it. */
interface Chord {
  mod: boolean
  shift: boolean
  alt: boolean
  key: string
}

function parseChord(chord: string): Chord {
  // The key may itself be `+`, so the modifiers are taken from the front.
  const [, mods = '', key = ''] = /^((?:(?:Mod|Shift|Alt)\+)*)(.+)$/.exec(chord) ?? []
  return { mod: mods.includes('Mod+'), shift: mods.includes('Shift+'), alt: mods.includes('Alt+'), key }
}

const NAMES: Record<string, string> = { Escape: 'Esc', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→' }

/**
 * A chord as every hint, menu and keycap writes it, in its platform's own notation: on a Mac the symbols in the order
 * its menus put them (`⌥⇧⌘Z`), elsewhere the words joined by `+` (`Ctrl+Alt+Shift+Z`), never a mix of the two.
 */
export function chordText(chord: string, mac = MAC): string {
  const { mod, shift, alt, key } = parseChord(chord)
  const name = NAMES[key] ?? (key.length === 1 ? key.toUpperCase() : key)
  if (mac) return `${alt ? '⌥' : ''}${shift ? '⇧' : ''}${mod ? '⌘' : ''}${name}`
  return [mod && 'Ctrl', alt && 'Alt', shift && 'Shift', name].filter(Boolean).join('+')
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
 * The binding `event` triggers in `context`: among the bindings whose `when` holds and whose chord was pressed, the one
 * whose active modes rank highest, then the one of higher priority, then the first listed. Nothing while an input
 * method is composing, whose keys pick characters.
 */
export function matchKey<B extends KeyBinding>(event: KeyEvent, context: WhenContext, keymap: readonly B[]): B | undefined {
  if (event.isComposing) return undefined
  let found: B | undefined
  let rank = -1
  let priority = 0
  for (const binding of keymap) {
    const condition = when(binding.when)
    if (!condition.test(context) || !binding.keys.some((chord) => pressed(chord, event))) continue
    const mode = Math.max(0, ...condition.keys.filter((k) => when(k).test(context)).map((k) => CONTEXT_PRIORITY[k] ?? 0))
    const p = binding.priority ?? 0
    if (mode > rank || (mode === rank && p > priority)) {
      found = binding
      rank = mode
      priority = p
    }
  }
  return found
}

/** `keymap` with the chords the user gave commands (Preferences.keys) in place of their own. */
export function withKeys(keymap: readonly KeyBinding[], keys: Readonly<Record<string, readonly string[]>>): KeyBinding[] {
  return keymap.map((b) => {
    const own = keys[b.command]
    return own ? { ...b, keys: own } : b
  })
}

/** A binding whose chords number what they reach, as Alt+1…Alt+9 do the saved views: its handler reads the digit. */
export const numbered = (b: KeyBinding): boolean => b.keys.length > 2 && b.keys.every((k) => /\d$/.test(k))

/**
 * The chord `event` presses, written as KeyBinding.keys are, so a key the user presses can become a binding; nothing
 * for a modifier alone, a modifier no chord can name (Ctrl on a Mac, the Windows key elsewhere), or while an input
 * method composes. As `pressed` matches them, digits count by their place on the keyboard, and punctuation without
 * Shift.
 */
export function chordOf(e: KeyEvent): string | undefined {
  if (e.isComposing || ['Control', 'Meta', 'Shift', 'Alt', 'AltGraph', 'CapsLock'].includes(e.key)) return undefined
  if (MAC ? e.ctrlKey : e.metaKey) return undefined
  const digit = /^Digit(\d)$/.exec(e.code)?.[1] ?? (/^Numpad\d$/.test(e.code) && /^\d$/.test(e.key) ? e.key : undefined)
  const key = digit ?? (/^[a-z]$/i.test(e.key) ? e.key.toUpperCase() : e.key)
  const shift = e.shiftKey && (digit !== undefined || key.length > 1 || /^[A-Z]$/.test(key))
  return `${(MAC ? e.metaKey : e.ctrlKey) ? 'Mod+' : ''}${e.altKey ? 'Alt+' : ''}${shift ? 'Shift+' : ''}${key}`
}

/** Whether two chords are pressed alike, however their modifiers are ordered or their letter cased. */
export function sameChord(a: string, b: string): boolean {
  const [x, y] = [parseChord(a), parseChord(b)]
  return x.mod === y.mod && x.shift === y.shift && x.alt === y.alt && x.key.toLowerCase() === y.key.toLowerCase()
}

/**
 * The binding that already holds `chord` where `command` would take it: one of another command with the chord whose
 * `when` holds in one of `contexts` together with one of the command's. Modes the page is in together, such as the
 * canvas and the selection, overlap, since there the narrower one's binding takes the chord from the other (`matchKey`);
 * modes the page is never in together, as the selection and the review that give L to different commands, do not.
 */
export function holderOf(
  keymap: readonly KeyBinding[],
  command: string,
  chord: string,
  contexts: readonly WhenContext[],
): KeyBinding | undefined {
  const own = keymap.filter((b) => b.command === command).map((b) => when(b.when))
  return keymap.find(
    (b) =>
      b.command !== command &&
      b.keys.some((k) => sameChord(k, chord)) &&
      contexts.some((c) => when(b.when).test(c) && own.some((o) => o.test(c))),
  )
}
