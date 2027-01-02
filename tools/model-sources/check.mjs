import { lookup } from 'node:dns'
import { lstatSync, readFileSync } from 'node:fs'
import { get } from 'node:https'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { readManifest } from '../../.github/scripts/plugins/api.mjs'
import { isPublicAddress } from '../../packages/kernel/src/net/address.ts'
import { factExpired, reviewDue } from '../../packages/kernel/src/shared/modelSheets.ts'

// Plugin CI requires an owner for every plugin. Do not pick up private development folders or follow links out of the checkout.
function* bundled(root) {
  const owners = readFileSync(join(root, '.github/CODEOWNERS'), 'utf8')
  const plugins = join(root, 'plugins')
  if (!lstatSync(plugins).isDirectory()) throw new Error('Expected a plugins directory')
  for (const [, name] of owners.matchAll(/^\/plugins\/([a-z0-9-]+)\/[ \t]+@/gm)) {
    if (name === 'easytier') continue // Catalog only, as in tools/server/build.mjs.
    const directory = join(plugins, name)
    const path = join(directory, 'manifest.json')
    if (!lstatSync(directory).isDirectory() || !lstatSync(path).isFile()) throw new Error(`Expected a regular file at ${path}`)
    const result = readManifest(JSON.parse(readFileSync(path, 'utf8')))
    if (!result.ok) throw new Error(`${path}: ${result.reason}`)
    yield result.manifest
  }
}

// Check the actual addresses handed to the socket, including on redirects. IP literals bypass lookup.
function publicLookup(host, options, done) {
  lookup(host, { ...options, all: true }, (error, addresses) => {
    if (error) return done(error)
    if (addresses.some(({ address }) => !isPublicAddress(address))) return done(new Error('Non-public address'))
    if (options.all) done(null, addresses)
    else done(null, addresses[0].address, addresses[0].family)
  })
}

async function probe(url) {
  const signal = AbortSignal.timeout(15_000)
  for (let hop = 0; hop <= 5; hop++) {
    if (!url || url.protocol !== 'https:' || url.username || url.password) return 'unverified (unsafe redirect)'
    const host = url.hostname.replace(/^\[(.*)\]$/, '$1')
    if (isIP(host) && !isPublicAddress(host)) return 'unverified (non-public address)'
    // Some documentation sites reject HEAD. GET just the headers, without downloading the page.
    let response
    try {
      response = await new Promise((resolve, reject) => {
        get(url, { signal, lookup: publicLookup, agent: false }, resolve).on('error', reject)
      })
    } catch {
      return signal.aborted ? 'unverified (timeout)' : 'unverified (connection failed)'
    }
    response.destroy()
    const status = response.statusCode
    if (status >= 200 && status < 300) return
    if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
      url = URL.parse(response.headers.location, url)
      continue
    }
    return `${status === 404 || status === 410 ? 'broken' : 'unverified'} (HTTP ${status})`
  }
  return 'unverified (too many redirects)'
}

export async function checkSources(root, { offline = false, now = Date.now() } = {}) {
  const sources = new Map()
  for (const { id, contributes } of bundled(root)) {
    for (const sheet of contributes?.modelSheets ?? []) {
      // Local variants sharing a repository can use their revision as an identity too.
      const cloud = sheet.of.some(
        ({ identity }) =>
          identity && !contributes.backends?.some(({ variants }) => variants?.some(({ revision }) => revision === identity)),
      )
      for (const [index, fact] of sheet.facts.entries()) {
        const where = `${id}/${sheet.id} facts[${index}] ${fact.topic} (checked ${fact.checked})`
        const url = new URL(fact.url)
        if (url.username || url.password) throw new Error(`${where}: source must not contain credentials`)
        url.hash = ''
        if (!sources.has(url.href)) sources.set(url.href, { url, refs: [] })
        const stale = cloud ? reviewDue(fact.checked, now) : factExpired(fact, now)
        sources.get(url.href).refs.push({ where, stale, cloud })
      }
    }
  }
  if (!offline) {
    const pending = sources.values()
    async function worker() {
      for (const source of pending) source.problem = await probe(source.url)
    }
    await Promise.all(Array.from({ length: Math.min(4, sources.size) }, worker))
  }
  const issues = []
  for (const { url, refs, problem } of sources.values()) {
    const affected = refs.filter((ref) => problem || ref.stale)
    if (!affected.length) continue
    issues.push(`${problem ?? 'stale'}: ${url.href}`)
    for (const { where, stale, cloud } of affected) issues.push(`  ${stale ? `stale ${cloud ? 'cloud' : 'sensitive'}: ` : ''}${where}`)
  }
  return { count: sources.size, issues }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args.length && (args.length !== 1 || args[0] !== '--offline')) {
    console.error('Usage: pnpm model-sources [--offline]')
    process.exitCode = 2
  } else {
    const offline = args.includes('--offline')
    const { count, issues } = await checkSources(join(import.meta.dirname, '../..'), { offline })
    console.log(`${count} distinct model sources${offline ? ' (offline: URLs not checked)' : ''}`)
    if (issues.length) {
      console.error(issues.join('\n'))
      process.exitCode = 1
    }
  }
}
