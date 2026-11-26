// The plugin contract as these scripts read it: @picreation/plugin-api's own source, so CI checks a manifest exactly as
// the app reads one. Node strips the types; the hook adds what the bundler does for the app, resolving the package's
// extensionless relative imports (`./manifest`, `./contributions`) to `.ts` files and folder `index.ts` files.
import { statSync } from 'node:fs'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && context.parentURL?.includes('/packages/plugin-api/')) {
      for (const candidate of [specifier, `${specifier}.ts`, `${specifier}/index.ts`]) {
        const url = new URL(candidate, context.parentURL)
        if (statSync(url, { throwIfNoEntry: false })?.isFile()) return next(url.href, context)
      }
    }
    return next(specifier, context)
  },
})

export const { allowsHost, readManifest } = await import('../../../packages/plugin-api/src/index.ts')
