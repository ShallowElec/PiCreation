/**
 * Gives plugins' page modules the page's own React, React DOM and starry. The page imports those modules at run time
 * from the kernel (`/plugins/<id>/ui/`), outside the build, and a second copy of React in the page would break hooks.
 * Each shared package is a module at a fixed address, `/<assets>/shared/<name>.js`, that re-exports the very module the
 * app's code uses, and an import map in index.html points the bare names at those addresses. The map's addresses are
 * relative, `./<assets>/shared/<name>.js`, as the page's own scripts are: under a base such as `/p/<project>/` both
 * resolve to the same files there, so a plugin gets the very React the page runs. The import map is an inline script,
 * so its hash goes into the page's CSP, which keeps refusing every other inline script.
 */
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import type { Plugin } from 'vite'

/**
 * What plugins import by bare name, and the format of each package. A CommonJS module's names are listed one by one
 * in its wrapper: `export *` from CommonJS names nothing.
 */
const SHARED = {
  react: 'cjs',
  'react/jsx-runtime': 'cjs',
  'react-dom': 'cjs',
  'react-dom/client': 'cjs',
  '@picreation/starry': 'esm',
} as const

type Specifier = keyof typeof SHARED

const SPECIFIERS = Object.keys(SHARED) as Specifier[]
const VIRTUAL = '\0picreation-shared:'
const require = createRequire(import.meta.url)

/** The wrapper's source: the package's names re-exported, plus its default, `module.exports`, for a CommonJS one. */
function wrapper(specifier: Specifier): string {
  if (SHARED[specifier] === 'esm') return `export * from '${specifier}'\n`
  // Loaded in this process, where NODE_ENV is the build's, so the names are those of the copy the page gets.
  const names = Object.keys(require(specifier) as object).filter(
    (name) => name !== 'default' && name !== '__esModule' && /^[A-Za-z_$][\w$]*$/.test(name),
  )
  return `import m from '${specifier}'\nexport default m\nexport const { ${names.join(', ')} } = m\n`
}

/**
 * Adds the import map to the page and its hash to the CSP's `script-src`. Throws when the page has no CSP with a
 * `script-src`: without one the hash would allow nothing, and the page would run without the policy it means to have.
 */
function withImportMap(html: string, map: string): string {
  const hash = `'sha256-${createHash('sha256').update(map).digest('base64')}'`
  let found = false
  const next = html.replace(
    /(<meta\s+http-equiv="Content-Security-Policy"\s+content=")([^"]*)("\s*\/?>)/,
    (_, open: string, policy: string, close: string) => {
      const directives = policy.split(';').map((d) => d.trim())
      const at = directives.findIndex((d) => d.startsWith('script-src '))
      if (at < 0) return `${open}${policy}${close}`
      found = true
      directives[at] = `${directives[at]} ${hash}`
      // Vite moves the map before the first module script, as the browser needs it, so where it goes here does not matter.
      return `${open}${directives.join('; ')}${close}<script type="importmap">${map}</script>`
    },
  )
  if (!found) throw new Error('index.html needs a Content-Security-Policy meta with a script-src for the import map')
  return next
}

/** The Vite plugin; electron-vite's renderer build and dev server both use it. */
export function sharedModules(): Plugin {
  let assets = 'assets'
  let building = false
  const address = (specifier: Specifier) => `/${assets}/shared/${specifier.replace(/^@/, '').replaceAll('/', '-')}.js`
  return {
    name: 'picreation:shared-modules',
    enforce: 'pre',
    // Pre-bundled before the page first loads: found only when a wrapper asks for one, a package would be bundled then
    // and the dev page reloaded.
    config: () => ({ optimizeDeps: { include: SPECIFIERS.filter((s) => SHARED[s] === 'cjs') } }),
    configResolved(config) {
      assets = config.build.assetsDir
      building = config.command === 'build'
    },
    buildStart() {
      if (!building) return
      for (const specifier of SPECIFIERS) {
        // 'strict' keeps every name exported, though nothing in the build imports them from here.
        this.emitFile({ type: 'chunk', id: address(specifier), fileName: address(specifier).slice(1), preserveSignature: 'strict' })
      }
    },
    resolveId(id) {
      const specifier = SPECIFIERS.find((s) => address(s) === id)
      return specifier && VIRTUAL + specifier
    },
    load(id) {
      return id.startsWith(VIRTUAL) ? wrapper(id.slice(VIRTUAL.length) as Specifier) : undefined
    },
    transformIndexHtml: {
      order: 'pre',
      handler(html, { path }) {
        // The share page runs no plugin code.
        if (path !== '/index.html') return html
        return withImportMap(html, JSON.stringify({ imports: Object.fromEntries(SPECIFIERS.map((s) => [s, `.${address(s)}`])) }))
      },
    },
  }
}
