import type { GpuState } from '@picreation/kernel/shared/api'
import { isValidElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { GpuPanel } from './GpuPanel'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

const GiB = 2 ** 30

const GPU: GpuState = {
  devices: [{ index: 0, name: 'RTX 4090 Laptop', totalBytes: 16 * GiB, usedBytes: 10 * GiB }],
  holders: [
    { plugin: 'backend-comfyui', name: 'ComfyUI', bytes: 4 * GiB, busy: true },
    { plugin: 'backend-diffusers', name: 'Diffusers', bytes: 2 * GiB, busy: false },
  ],
  others: [
    { pid: 812, name: 'blender', bytes: 3 * GiB },
    { pid: 977, name: 'krita.exe' },
  ],
  pressure: 'ok',
}

/** The bar's parts, as percentages of the device, in order. */
const widths = (gpu: GpuState) =>
  [...renderToStaticMarkup(<GpuPanel gpu={gpu} machine="本机" />).matchAll(/class="gpu-part [a-z]+" style="width:([\d.]+)%/g)].map((m) =>
    Number(m[1]),
  )

it.each([
  ['the driver says what is used', GPU, [25, 12.5, 25, 37.5]],
  // Under Windows WDDM: the used figure is missing, and the other programs count by what they are known to hold.
  ['the used figure is missing', { ...GPU, devices: [{ index: 0, name: 'RTX', totalBytes: 16 * GiB }] }, [25, 12.5, 18.75, 43.75]],
  [
    'the holders say more than the device has',
    { ...GPU, holders: GPU.holders.map((h) => ({ ...h, bytes: 12 * GiB })), others: [] },
    [75, 25],
  ],
])('the bar is cut into the holders, the other programs and the free memory, adding up to the device (%s)', (_, gpu, parts) => {
  const found = widths(gpu)
  expect(found).toEqual(parts)
  expect(found.reduce((a, b) => a + b, 0)).toBeCloseTo(100)
})

it('only the size of a card shows when no driver says what is in use of it', () => {
  const gpu: GpuState = {
    devices: [{ index: 0, name: 'AMD Radeon RX 7800 XT', totalBytes: 16 * GiB }],
    holders: [],
    others: [],
    pressure: 'ok',
  }
  const html = renderToStaticMarkup(<GpuPanel gpu={gpu} machine="本机" />)
  expect(html).toContain('<small class="">共 16.0 GB</small>')
  for (const claim of ['已用', '空闲', '其他程序 0']) expect(html).not.toContain(claim)
})

it('the other programs show once each by name, with how many and what they hold, or a dash when it is not known', () => {
  const others = [
    ...[1, 2, 3].map((pid) => ({ pid, name: 'electron', bytes: 20 * 2 ** 20 })),
    { pid: 4, name: 'blender', bytes: 3 * GiB },
    { pid: 5, name: 'krita.exe' },
  ]
  const html = renderToStaticMarkup(<GpuPanel gpu={{ ...GPU, others }} machine="本机" />)
  // Each chip ends with its figure.
  const chips = [...html.matchAll(/<span class="ui-chip ui-neutral"[^>]*>(.*?<span class="ui-mono">.*?<\/span>)<\/span>/g)].map((m) =>
    m[1]
      ?.split(/<[^>]+>/)
      .filter(Boolean)
      .map((text) => text.replaceAll('&lt;', '<')),
  )
  expect({ chips, joined: html.includes('、') }).toEqual({
    chips: [
      ['electron', '3', '<0.1 GB'],
      ['blender', '3.0 GB'],
      ['krita.exe', '—'],
    ],
    joined: false,
  })
})

/** The `onClick` of every element in `node` labelled `label`, in order. */
function clicksOf(node: ReactNode, label: string): (() => void)[] {
  if (Array.isArray(node)) return node.flatMap((n: ReactNode) => clicksOf(n, label))
  if (!isValidElement<{ children?: ReactNode; label?: string; onClick?: () => void }>(node)) return []
  const { children, label: own, onClick } = node.props
  return [...(own === label && onClick ? [onClick] : []), ...clicksOf(children, label)]
}

it('the release button of a holder asks that runtime to free its memory', () => {
  const gpuFree = vi.spyOn(api, 'gpuFree').mockResolvedValue(undefined)
  clicksOf(GpuPanel({ gpu: GPU, machine: '本机' }), '释放显存')[1]?.()
  expect(gpuFree).toHaveBeenCalledExactlyOnceWith('backend-diffusers')
})
