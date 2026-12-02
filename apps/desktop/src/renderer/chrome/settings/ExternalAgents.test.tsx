import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { LocalPort } from '../../../shared/shell'
import { ConfigPort } from './ExternalAgents'

// The page's modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1', origin: 'http://127.0.0.1:47620' })
})

it.each<[string, LocalPort | null, boolean]>([
  ['in a browser, nothing', null, false],
  ['on the port asked for, nothing', { port: 47620, asked: 47620, listening: 47620 }, false],
  ['on the next free port, that its port is this launch’s only', { port: 47620, asked: 47620, listening: 47621 }, true],
  ['on the next free port the user just set as the port, nothing', { port: 47621, asked: 47620, listening: 47621 }, false],
])('says of an HTTP config’s port, %s', (_, local, warned) => {
  const html = renderToStaticMarkup(<ConfigPort local={local} />)
  expect(html.includes('端口 47620 被占用，这次使用 47621')).toBe(warned)
  expect(html.includes('要把配置里的 47621 改成 47620')).toBe(warned)
})
