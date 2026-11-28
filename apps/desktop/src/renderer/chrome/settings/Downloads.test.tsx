import type { DownloadInfo } from '@picreation/plugin-api'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { DownloadRow } from './Downloads'

// The section reads the page's window and location at import, which unit tests do not have: this is the page in a
// browser on the kernel's machine.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

it('a download a mirror serves names the mirror', () => {
  const d: DownloadInfo = {
    id: 'd',
    name: 'flux.safetensors',
    owner: 'picreation.diffusers',
    file: '/models/flux.safetensors',
    state: 'running',
    priority: 0,
    bytes: 1e9,
    size: 4e9,
    bytesPerSecond: 2e7,
    via: 'hf-mirror',
  }
  expect(renderToStaticMarkup(<DownloadRow d={d} />)).toMatch(/>经由<\/span><span[^>]*>hf-mirror</)
})
