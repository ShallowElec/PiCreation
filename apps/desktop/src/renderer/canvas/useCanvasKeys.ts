import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import type { WhenContext } from '@picreation/plugin-api'
import type { KeyCommand } from '@picreation/kernel/shared/appContributions'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { matchKey, type KeyBinding } from '../keymap'

/** The canvas as a key finds it, and what its keys do. */
export interface CanvasKeys {
  /** The comparison over the canvas has every key. */
  comparing: boolean
  drafting: boolean
  editing: boolean
  /** The open picture's depth view stands in for the canvas, so only its own keys and undo work there. */
  depth: boolean
  /** The library stands in for the canvas: only its own keys work there, so none reaches the project unseen. */
  library: boolean
  selected: boolean
  /** The merged key table (keymap.ts). */
  keymap: readonly KeyBinding[]
  /** What each of the app's commands a key runs does; Escape is this hook's own. */
  handlers: Record<Exclude<KeyCommand, 'escape'>, (e: KeyboardEvent) => void>
  /** Runs a plugin's command by its global id. */
  runCommand(id: string): void
  cancelDraft(): void
  exitEdit(): void
  closeDepth(): void
  leaveLibrary(): void
  deselect(): void
  /** Copies or cuts the selection; not called while a field or the settings have the keys. */
  copy(e: ClipboardEvent, cut: boolean): void
  paste(e: ClipboardEvent): void
}

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))

/** Settings are open over the canvas. */
const covered = () => document.documentElement.dataset['modal'] !== undefined

const contextOf = (k: CanvasKeys): WhenContext => {
  if (k.depth) return { depth: true }
  if (k.library) return { library: true }
  return { canvas: true, selection: k.selected, edit: k.editing }
}

/**
 * The canvas's keys, from the merged key table, and its clipboard. Typing in a field keeps its keys, except Escape. Returns whether
 * Space is held, which turns a left drag into a pan; `root` shows the panning cursor meanwhile.
 */
export function useCanvasKeys(keys: CanvasKeys, root: RefObject<HTMLElement | null>): RefObject<boolean> {
  const space = useRef(false)
  // The listeners stay put and read the canvas as it last rendered.
  const latest = useRef(keys)
  useLayoutEffect(() => {
    latest.current = keys
  })
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      const k = latest.current
      // Settings or the comparison over the canvas: the keys are theirs.
      if (covered() || k.comparing) return
      const binding = matchKey(e, contextOf(k), k.keymap)
      const app = binding?.plugin === APP
      if (app && binding.command === 'escape') {
        // Leaves the innermost thing the canvas is in.
        if (k.drafting) k.cancelDraft()
        else if (k.editing) k.exitEdit()
        else if (k.depth) k.closeDepth()
        else if (k.library) k.leaveLibrary()
        else k.deselect()
        return
      }
      if (isTyping(e.target)) return
      if (e.code === 'Space') {
        space.current = true
        root.current?.classList.add('panning')
        e.preventDefault()
        return
      }
      if (!binding) return
      // ⌘/Ctrl chords have browser meanings too (select the page's text, zoom the page), which must not also happen.
      if (e.metaKey || e.ctrlKey) e.preventDefault()
      // The app's bindings are APP_KEYBINDINGS, each of which names a KeyCommand.
      if (app) k.handlers[binding.command as Exclude<KeyCommand, 'escape'>](e)
      else k.runCommand(binding.command)
    }
    const up = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        space.current = false
        root.current?.classList.remove('panning')
      }
    }
    const ours = (e: ClipboardEvent) => !covered() && !isTyping(e.target)
    const onCopy = (e: ClipboardEvent) => {
      if (ours(e)) latest.current.copy(e, false)
    }
    const onCut = (e: ClipboardEvent) => {
      if (ours(e)) latest.current.copy(e, true)
    }
    const onPaste = (e: ClipboardEvent) => {
      if (ours(e)) latest.current.paste(e)
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('paste', onPaste)
    window.addEventListener('copy', onCopy)
    window.addEventListener('cut', onCut)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('paste', onPaste)
      window.removeEventListener('copy', onCopy)
      window.removeEventListener('cut', onCut)
    }
  }, [root])
  return space
}
