import { renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Only a confirmed process exit leaves a marker. Never copy exception text or attempt delivery during a crash. */
export class CrashMarker {
  directory = ''
  #enabled = false
  readonly #monitor = () => this.record('main_gone')

  enable(value: boolean) {
    if (this.#enabled === value) return
    this.#enabled = value
    if (value) process.on('uncaughtExceptionMonitor', this.#monitor)
    else process.off('uncaughtExceptionMonitor', this.#monitor)
  }

  record(kind: 'main_gone' | 'kernel_gone' | 'renderer_gone') {
    if (!this.#enabled || !this.directory) return
    const file = join(this.directory, 'last_crash.json')
    try {
      writeFileSync(file + '.tmp', JSON.stringify({ kind }), { mode: 0o600 })
      renameSync(file + '.tmp', file)
    } catch {
      // A failing crash marker must never interrupt the shell's original recovery or exit.
      return
    }
  }
}
