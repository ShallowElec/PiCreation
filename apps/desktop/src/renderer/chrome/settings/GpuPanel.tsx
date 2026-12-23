/** Who holds the GPU's memory: each of our local runtimes, the other programs, and what is free, with a way to free ours. */
import type { CSSProperties } from 'react'
import type { GpuState } from '@picreation/kernel/shared/api'
import { gb } from '@picreation/kernel/shared/gpu'
import * as act from '../../actions'
import { IconButton, Sweep } from '../../icons'
import { Chip, CountBadge, Status } from '../../ui/labels'
import { Group } from './primitives'

type Device = GpuState['devices'][number]

interface Segment {
  key: string
  label: string
  bytes: number
  kind: 'ours' | 'others' | 'free'
}

/**
 * The device's memory in parts that add up to its total: each holder in turn, the other programs (what is used beyond
 * the holders), and the rest free. The parts are cut at the total, since the figures come from separate looks and a
 * holder's own word can run ahead of the driver's. The holders alone where no driver says what is in use, as for an AMD
 * card under Windows.
 */
function segmentsOf(device: Device, holders: GpuState['holders'], othersBytes: number): Segment[] {
  let left = device.totalBytes
  const take = (bytes: number) => {
    const taken = Math.min(Math.max(bytes, 0), left)
    left -= taken
    return taken
  }
  const ours = holders.map((h): Segment => ({ key: h.plugin, label: h.name, bytes: take(h.bytes), kind: 'ours' }))
  if (device.usedBytes === undefined && !othersBytes) return ours
  const held = device.totalBytes - left
  const others = take((device.usedBytes ?? held + othersBytes) - held)
  return [
    ...ours,
    { key: 'others', label: '其他程序', bytes: others, kind: 'others' },
    { key: 'free', label: '空闲', bytes: left, kind: 'free' },
  ]
}

/** Below this a program's share is not worth a number: 0.0 GB says nothing. */
const SHOWN_BYTES = 0.1 * 2 ** 30

/**
 * What a program holds, as every chip says it: a row without a figure would read as one left out by mistake. The
 * driver gives none for some processes, such as under Windows WDDM.
 */
const heldText = (bytes: number | undefined) => (bytes === undefined ? '—' : bytes < SHOWN_BYTES ? '<0.1 GB' : gb(bytes))

/** Another program on the GPU: its processes of one name, how many, and what they hold together when known. */
interface Program {
  name: string
  count: number
  bytes: number | undefined
}

/**
 * The other programs once each by name, with how many processes share it and what they hold together, as one program
 * often runs as several, a browser or Electron app as a dozen.
 */
function byName(others: GpuState['others']): Program[] {
  const named = new Map<string, Program>()
  for (const { name, bytes } of others) {
    const seen = named.get(name)
    const held = bytes === undefined ? seen?.bytes : (seen?.bytes ?? 0) + bytes
    named.set(name, { name, count: (seen?.count ?? 0) + 1, bytes: held })
  }
  return [...named.values()]
}

const tone = (i: number) => ({ '--tone': i }) as CSSProperties

/** One device's memory as a bar of its parts, and the parts in numbers under it. */
function DeviceBar({ device, segments, high }: { device: Device; segments: Segment[]; high: boolean }) {
  const free = segments.find((s) => s.kind === 'free')
  return (
    <div className="gpu-device">
      <div className="gpu-head">
        <span>{device.name}</span>
        <small className={high ? 'warn' : ''}>
          {free && `已用 ${gb(device.totalBytes - free.bytes)} / `}共 {gb(device.totalBytes)}
        </small>
      </div>
      {segments.length > 0 && (
        <>
          <div
            className={high ? 'gpu-bar high' : 'gpu-bar'}
            role="img"
            aria-label={segments.map((s) => `${s.label} ${gb(s.bytes)}`).join('，')}
          >
            {segments.map(
              (s, i) =>
                s.bytes > 0 && (
                  <span
                    key={s.key}
                    className={`gpu-part ${s.kind}`}
                    style={{ width: `${(s.bytes / device.totalBytes) * 100}%`, ...tone(i) }}
                  />
                ),
            )}
          </div>
          <ul className="gpu-legend">
            {segments.map((s, i) => (
              <li key={s.key}>
                <span className={`gpu-swatch ${s.kind}`} style={tone(i)} />
                {s.label} {gb(s.bytes)}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  )
}

/**
 * The 显卡 block of 引擎与平台's runtimes. Holders are counted on the first device, the one the kernel shares between the
 * runtimes; a further device shows what is used on it as other programs.
 */
export function GpuPanel({ gpu, machine }: { gpu: GpuState; machine: string }) {
  if (!gpu.devices.length) return null
  const othersBytes = gpu.others.reduce((sum, o) => sum + (o.bytes ?? 0), 0)
  const high = gpu.pressure === 'high'
  return (
    <Group title="显卡" note={`显存由 PiCreation 的运行环境与${machine}上的其他程序共用。`}>
      {gpu.devices.map((d, i) => (
        <DeviceBar key={d.index} device={d} high={high} segments={segmentsOf(d, i === 0 ? gpu.holders : [], i === 0 ? othersBytes : 0)} />
      ))}
      <ul className="library">
        {gpu.holders.map((h, i) => (
          <li key={h.plugin} className="library-item">
            <div className="library-text">
              <span className="library-name">
                <span className="gpu-swatch ours" style={tone(i)} />
                {h.name}
                {h.busy && <Status tone="ok">使用中</Status>}
              </span>
              <small>占用 {gb(h.bytes)}</small>
            </div>
            <IconButton small label="释放显存" onClick={() => void act.gpu.free(h.plugin)}>
              <Sweep />
            </IconButton>
          </li>
        ))}
        {gpu.others.length > 0 && (
          <li className="library-item">
            <div className="library-text">
              <span className="library-name">其他程序</span>
              <span className="engine-chips">
                {byName(gpu.others).map((o) => (
                  <Chip key={o.name}>
                    {o.name}
                    {o.count > 1 && <CountBadge count={o.count} />}
                    <span className="ui-mono">{heldText(o.bytes)}</span>
                  </Chip>
                ))}
              </span>
            </div>
          </li>
        )}
      </ul>
    </Group>
  )
}
