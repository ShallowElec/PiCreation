/** Who holds the GPU's memory: each of our local runtimes, the other programs, and what is free, with a way to free ours. */
import type { CSSProperties } from 'react'
import type { GpuState } from '@picreation/kernel/shared/api'
import * as act from '../../actions'
import { IconButton, Sweep } from '../../icons'
import { Group } from './primitives'

type Device = GpuState['devices'][number]

interface Segment {
  key: string
  label: string
  bytes: number
  kind: 'ours' | 'others' | 'free'
}

// Video memory is sold and read in binary gigabytes: a "16 GB" card reports 16 376 MiB, which decimal units call 17.2.
const gb = (n: number) => `${(n / 2 ** 30).toFixed(1)} GB`

/** A program's name without its folder, as the driver gives the path it was started from. */
const programName = (path: string) => path.split(/[\\/]/).pop() || path

/**
 * The device's memory in parts that add up to its total: each holder in turn, the other programs (what is used beyond
 * the holders), and the rest free. The parts are cut at the total, since the figures come from separate looks and a
 * holder's own word can run ahead of the driver's.
 */
function segmentsOf(device: Device, holders: GpuState['holders'], othersBytes: number): Segment[] {
  let left = device.totalBytes
  const take = (bytes: number) => {
    const taken = Math.min(Math.max(bytes, 0), left)
    left -= taken
    return taken
  }
  const ours = holders.map((h): Segment => ({ key: h.plugin, label: h.name, bytes: take(h.bytes), kind: 'ours' }))
  const held = device.totalBytes - left
  const others = take((device.usedBytes ?? held + othersBytes) - held)
  return [
    ...ours,
    { key: 'others', label: '其他程序', bytes: others, kind: 'others' },
    { key: 'free', label: '空闲', bytes: left, kind: 'free' },
  ]
}

const tone = (i: number) => ({ '--tone': i }) as CSSProperties

/** One device's memory as a bar of its parts, and the parts in numbers under it. */
function DeviceBar({ device, segments, high }: { device: Device; segments: Segment[]; high: boolean }) {
  const used = device.totalBytes - (segments.at(-1)?.bytes ?? 0)
  return (
    <div className="gpu-device">
      <div className="gpu-head">
        <span>{device.name}</span>
        <small className={high ? 'warn' : ''}>
          已用 {gb(used)} / 共 {gb(device.totalBytes)}
        </small>
      </div>
      <div
        className={high ? 'gpu-bar high' : 'gpu-bar'}
        role="img"
        aria-label={segments.map((s) => `${s.label} ${gb(s.bytes)}`).join('，')}
      >
        {segments.map(
          (s, i) =>
            s.bytes > 0 && (
              <span key={s.key} className={`gpu-part ${s.kind}`} style={{ width: `${(s.bytes / device.totalBytes) * 100}%`, ...tone(i) }} />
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
    </div>
  )
}

/**
 * The 显卡 block of 设置 › 运行环境. Holders are counted on the first device, the one the kernel shares between the
 * runtimes; a further device shows what is used on it as other programs.
 */
export function GpuPanel({ gpu }: { gpu: GpuState }) {
  if (!gpu.devices.length) return null
  const othersBytes = gpu.others.reduce((sum, o) => sum + (o.bytes ?? 0), 0)
  const high = gpu.pressure === 'high'
  return (
    <Group title="显卡" note="显存由 PiCreation 的本地运行环境与本机其他程序共用。">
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
                {h.busy && <span className="badge on">正在使用</span>}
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
              <small>
                {gpu.others.map((o) => [programName(o.name), o.bytes !== undefined && gb(o.bytes)].filter(Boolean).join(' ')).join('、')}
              </small>
            </div>
          </li>
        )}
      </ul>
    </Group>
  )
}
