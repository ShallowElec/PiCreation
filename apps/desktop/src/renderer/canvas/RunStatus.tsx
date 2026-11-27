/**
 * A picture's status line as its card, its recipe bar and its detail cards all show it, so the three cannot drift
 * apart: the status, the GPU's memory while a local run nears full, and a failed run's fixes as chips.
 */
import type { RunState } from '@picreation/kernel/shared/api'
import { gb } from '@picreation/kernel/shared/gpu'
import { SettingsText } from '../chrome/settings/sections'
import type { Store } from '../store'

/** From this share of the GPU's memory in use, a run is near running out, so its picture says how near. */
const VRAM_SHOWN = 0.8

/** What a running picture says of the GPU's memory, or null: only a local run reports it, and only near full is it news. */
export function vramLine(run: RunState | undefined): string | null {
  const vram = run?.state === 'running' ? run.vram : undefined
  if (!vram || vram.usedBytes < VRAM_SHOWN * vram.totalBytes) return null
  return `显存 ${(vram.usedBytes / 2 ** 30).toFixed(1)} / ${gb(vram.totalBytes)}`
}

/**
 * `status` in the class `className` gives it where it shows, with what `run` adds to it. The fixes show only with
 * `onFix`, which makes fix `index` and runs the picture again, so a page that may not run is offered none. With
 * `store`, a settings path the status names is a link; a picture's card has none, as its bar says the same with links.
 */
export function RunStatus({
  status,
  run,
  className,
  onFix,
  store,
}: {
  status: { text: string; bad: boolean } | null
  run: RunState | undefined
  className: string
  onFix?: (index: number) => void
  store?: Store
}) {
  const vram = vramLine(run)
  return (
    <div className="run-status">
      <span className={`${className}${status?.bad ? ' bad' : ''}`}>
        {status && store ? <SettingsText store={store} text={status.text} /> : status?.text}
      </span>
      {vram && <span className="run-vram">{vram}</span>}
      {onFix &&
        run?.state === 'failed' &&
        run.fixes?.map((fix, i) => (
          <button key={i} className="chip" onClick={() => onFix(i)}>
            {fix.label}
          </button>
        ))}
    </div>
  )
}
