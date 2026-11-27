/**
 * The keyboard shortcuts as one table, merged from the contributions index: the app's own keybindings (APP_MANIFEST)
 * and every enabled plugin's. The canvas's key handler and the shortcuts page both read it, so the two cannot drift
 * apart.
 */
import { when, type WhenContext } from '@picreation/plugin-api'
import type { Contribution } from '@picreation/kernel/shared/api'
import { contributionId } from '@picreation/kernel/shared/appContributions'
import { MOD } from './labels'

/**
 * When a chord is bound in several active modes, the narrower mode wins. Any other context key a `when` names ranks
 * below them all.
 */
export const CONTEXT_PRIORITY: Readonly<Record<string, number>> = {
  review: 5,
  mask: 5,
  edit: 4,
  depth: 3,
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

const ALT = MAC ? '⌥' : 'Alt+'
const NAMES: Record<string, string> = { Escape: 'Esc', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→' }

/** A chord as the canvas's hints write it: `Ctrl+⇧Z` or `⌘⇧Z`. */
export function chordText(chord: string): string {
  const { mod, shift, alt, key } = parseChord(chord)
  return `${mod ? MOD : ''}${alt ? ALT : ''}${shift ? '⇧' : ''}${NAMES[key] ?? (key.length === 1 ? key.toUpperCase() : key)}`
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
