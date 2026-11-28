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
    { pid: 812, name: '/usr/bin/blender', bytes: 3 * GiB },
    { pid: 977, name: 'C:\\Program Files\\Krita\\krita.exe' },
  ],
  pressure: 'ok',
}

/** The bar's parts, as percentages of the device, in order. */
const widths = (gpu: GpuState) =>
  [...renderToStaticMarkup(<GpuPanel gpu={gpu} />).matchAll(/class="gpu-part [a-z]+" style="width:([\d.]+)%/g)].map((m) => Number(m[1]))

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

it('the other programs are named without their folders', () => {
  expect(renderToStaticMarkup(<GpuPanel gpu={GPU} />)).toContain('blender 3.0 GB、krita.exe')
})

it.each([
  // On Linux the driver gives the whole command line; a browser's arguments hold folders of their own.
  ['/opt/google/chrome/chrome --type=gpu-process --user-data-dir=/home/someone/.config/chrome --field-trial-handle=3,i,1', 'chrome'],
  ['python3 /home/someone/ComfyUI/main.py --listen 0.0.0.0', 'python3'],
  ['C:\\Program Files\\Krita\\krita.exe', 'krita.exe'],
])('another program is named by its program alone, never its arguments (%s)', (started, name) => {
  const html = renderToStaticMarkup(<GpuPanel gpu={{ ...GPU, others: [{ pid: 1, name: started }] }} />)
  expect(html).toContain(`<small>${name}</small>`)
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
  clicksOf(GpuPanel({ gpu: GPU }), '释放显存')[1]?.()
  expect(gpuFree).toHaveBeenCalledExactlyOnceWith('backend-diffusers')
})
