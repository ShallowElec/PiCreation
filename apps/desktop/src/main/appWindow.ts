/**
 * The app's one window and what it shows. A move to another place makes a new window, since a server's page needs a
 * session and a preload a window cannot change once made, and getting a server's session ready waits on the keychain,
 * so moves asked for quickly overlap. A move overtaken while it waited is dropped: the window left is the last one asked
 * for, the only one, and the one whose calls are answered.
 */
import { pageAt, type Page, type Shown } from './senders'

interface Replaceable {
  readonly webContents: unknown
  isDestroyed(): boolean
  destroy(): void
}

export class AppWindow<W extends Replaceable> {
  #window: W | null = null
  #shown: Shown = { page: 'local', origin: '' }
  #blank: W | null = null
  #latest = 0

  /** The window, unless it is gone. */
  get window(): W | null {
    return this.#window && !this.#window.isDestroyed() ? this.#window : null
  }

  /** What the window shows, whose page alone its calls are taken from. */
  get shown(): Shown {
    return this.#shown
  }

  /** Notes that the page of `window` did not load, as when its kernel ended meanwhile. */
  notLoaded(window: W): void {
    this.#blank = window
  }

  /** Whether the window stands there without its page. */
  get blank(): boolean {
    return this.#blank !== null && this.#blank === this.window
  }

  /** Whether `window` is the app's window still, not one a move replaced. */
  is(window: W): boolean {
    return this.#window === window
  }

  /**
   * Moves to what `ready` resolves with, the page and its origin, which this machine's kernel knows only once it runs:
   * `open` makes the window, which replaces the one before it is given. The old page can still be edited while the
   * destination is prepared, so `leave` gets the last word right before replacement. Null when it says to stay or
   * another move began meanwhile; `ready`'s failure is thrown only while this move is the latest.
   */
  async move(ready: () => Promise<Shown>, open: (before: W | null) => W, leave?: () => Promise<boolean>): Promise<W | null> {
    const move = ++this.#latest
    let shown: Shown
    try {
      shown = await ready()
    } catch (error) {
      if (move === this.#latest) throw error
      return null
    }
    if (move !== this.#latest) return null
    const before = this.window
    if (before && leave && (!(await leave()) || move !== this.#latest || before.isDestroyed())) return null
    const opened = open(before)
    this.#window = opened
    this.#shown = shown
    // Destroyed, not closed: closing asks about machines left billing, and the app goes on in the new window.
    before?.destroy()
    return opened
  }

  /** Drops the moves under way: the window stays where it is. */
  stay(): void {
    this.#latest++
  }

  /** Which page sent a call from `sender`'s frame at `origin`: the window's, or null for another window or frame. */
  pageOf(sender: unknown, origin: string | undefined): Page | null {
    return this.#window && sender === this.#window.webContents ? pageAt(origin, this.#shown) : null
  }
}
