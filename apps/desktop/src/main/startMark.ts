/**
 * Whether the last launch died before its window showed the page. A native crash, in Electron or in the graphics
 * driver under it, gives no handler in the dying process the chance to say anything, so the launch after it does.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export interface StartMark {
  /** The launch before this one neither showed its page nor quit. */
  readonly failed: boolean
  /** This launch got past the danger: its window painted, or it is quitting by itself. */
  done(): void
}

/** Reads the mark the last launch left in `file` and leaves this launch's own, synchronously: it runs before app ready. */
export function startMark(file: string): StartMark {
  const failed = existsSync(file)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, '')
  return { failed, done: () => rmSync(file, { force: true }) }
}
