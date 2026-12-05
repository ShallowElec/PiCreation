import { createHash } from 'node:crypto'
import { copyFile, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'vite'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { sharedModules } from './sharedModules'

interface Output {
  type: 'chunk' | 'asset'
  fileName: string
  moduleIds?: string[]
  source?: string | Uint8Array
}

const renderer = join(import.meta.dirname, 'src/renderer')
let dir = ''
let output: Output[] = []

/** The page's index.html built with a small app of its own beside it, which uses React and starry as the page does. */
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-shared-'))
  await symlink(join(import.meta.dirname, 'node_modules'), join(dir, 'node_modules'), 'dir')
  await copyFile(join(renderer, 'index.html'), join(dir, 'index.html'))
  await copyFile(join(renderer, 'favicon.png'), join(dir, 'favicon.png'))
  await writeFile(
    join(dir, 'main.tsx'),
    `import { useState } from 'react'\nimport { createRoot } from 'react-dom/client'\nimport { StarField } from '@picreation/starry'\nconsole.log(useState, createRoot, StarField)\n`,
  )
  const result = await build({
    root: dir,
    configFile: false,
    logLevel: 'silent',
    plugins: [sharedModules()],
    // electron-vite builds the renderer with relative addresses, which lets the kernel serve the page under any base.
    base: './',
    build: { assetsDir: 'static', write: false },
  })
  output = (result as { output: Output[] }).output
}, 30_000)

afterAll(() => rm(dir, { recursive: true, force: true }))

function page() {
  const html = String(output.find((o) => o.fileName === 'index.html')?.source)
  const map = /<script type="importmap">(.*?)<\/script>/s.exec(html)?.[1] ?? ''
  const policy = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(html)?.[1] ?? ''
  return { html, map, imports: (JSON.parse(map) as { imports: Record<string, string> }).imports, policy }
}

it("the import map's hash is in the CSP, which allows no other inline script", () => {
  const { map, policy } = page()
  const hash = createHash('sha256').update(map).digest('base64')
  expect(policy.split('; ')).toContain(`script-src 'self' 'sha256-${hash}'`)
})

it('every shared specifier has a stable file name in the build, and the app imports the same React', () => {
  const { imports } = page()
  expect(Object.keys(imports)).toEqual(['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', '@picreation/starry'])
  // The import map is written before the bundle exists, so an address must be the file's name, never its hash.
  const chunks = new Set(output.filter((o) => o.type === 'chunk').map((o) => `./${o.fileName}`))
  for (const address of Object.values(imports)) expect(chunks).toContain(address)
  const holding = output.filter((o) => o.moduleIds?.some((id) => id.endsWith('/node_modules/react/index.js')))
  expect(holding).toHaveLength(1)
})

it('under a base, the import map points at the files the page itself loads there, so a plugin gets the page’s React', () => {
  const { html, imports } = page()
  const base = 'http://kernel/p/project/'
  // The page's entry, by the address its HTML names, decides where the page's own chunks are fetched from.
  const entry = /<script type="module"[^>]*\ssrc="([^"]+)"/.exec(html)?.[1] ?? ''
  const at = (address: string) => new URL(address, base).href
  expect(at(entry)).toBe(`${base}${output.find((o) => o.type === 'chunk' && o.fileName.startsWith('static/index-'))?.fileName}`)
  for (const address of Object.values(imports)) expect(at(address)).toBe(`${base}${address.slice(2)}`)
})
