import type { LibraryState } from '@picreation/plugin-api'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { NodePacks } from './Engine'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

const LIBRARY: LibraryState = {
  items: [
    { id: 'comfyui', kind: 'engine', name: 'ComfyUI 0.45.0', state: 'installed', active: true },
    { id: 'node:comfyui-kjnodes', kind: 'node', name: 'comfyui-kjnodes', note: '1.1.0', state: 'installed' },
    { id: 'node:comfyui-videohelpersuite', kind: 'node', name: 'ComfyUI-VideoHelperSuite', note: '工作流「Wan」需要', state: 'available' },
  ],
}

it('groups the node packs under 节点包, to install or remove, without the engines', () => {
  const html = renderToStaticMarkup(<NodePacks library={LIBRARY} />)
  expect(html).toContain('<h3>节点包</h3>')
  expect([...html.matchAll(/class="library-name">([^<]+)/g)].map((m) => m[1])).toEqual(['comfyui-kjnodes', 'ComfyUI-VideoHelperSuite'])
  expect([...html.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map((m) => m[1])).toEqual(['删除', '安装'])
})
