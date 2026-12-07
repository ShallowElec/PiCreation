// Packs every plugin of the repository for the plugin catalog the app installs from:
//
//   PLUGIN_CATALOG_KEY=<Ed25519 private key, PKCS#8 PEM> GITHUB_REPOSITORY=<owner/repo> \
//     node .github/scripts/plugins/pack.mjs <out> [<published catalog.json>]
//
// Writes <out>/<id>-<version>.zip for each plugin, <out>/catalog.json and <out>/catalog.json.sig, the base64 Ed25519
// signature of catalog.json's exact bytes. Prints the archives the published catalog does not have yet, one per line;
// fails when it has one of their versions with other bytes, since a published version never changes.
//
// The archives are byte for byte the same each time the same files are packed: entries are sorted, timestamps fixed,
// and files stored, not deflated, so a newer zlib cannot change the bytes of a version already published. A change to
// how this script writes archives therefore changes every plugin's bytes, and needs every plugin's version bumped.
import { createHash, createPrivateKey, sign, verify } from 'node:crypto'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readManifest } from './api.mjs'
import { isTest } from './scan.mjs'
import { ZipWriter } from '../../../packages/kernel/src/zip.ts'

/** The public half of PLUGIN_CATALOG_KEY, in one file beside the kernel's code so that the kernel checks catalogs with
 * the same key. A catalog is checked against it before upload, so a wrong secret fails here. */
const PUBLIC_KEY = new URL('../../../packages/kernel/src/catalog-public-key.pem', import.meta.url)
/** Local time, as zip keeps it, so the stamp is the same in every time zone. Zip has no earlier date. */
const STAMP = new Date(1980, 0, 1)
/** What only building and checking a plugin in this repository needs, which the app's own copy of the built-in plugins
 * leaves out as well (apps/desktop/electron-builder.yml). */
const LEFT_OUT = new Set(['node_modules', 'tsconfig.json', 'package.json'])
const ID = /^[a-z0-9-]+\.[a-z0-9-]+$/
/** The demo backend tests make pictures with, which the kernel withholds outside tests (FAKE_PLUGIN in kernel.ts): a
 * user who installed it would take its canned pictures for the app's. */
const UNPUBLISHED = new Set(['picreation.fake-backend'])
/** Every version, one version, or a caret range: what the app can match without a semver library. */
const VERSIONS = /^(\*|\^?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*))$/

/** The files of the plugin in `dir` that its archive holds, relative to it with `/`, in code point order. */
async function filesOf(dir) {
  const files = []
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const file = relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/')
    if (file.split('/').some((part) => LEFT_OUT.has(part)) || isTest(file) || entry.isDirectory()) continue
    // The scan refuses these too; an archive that resolved a link would ship what the link pointed at, unscanned.
    if (!entry.isFile()) throw new Error(`${dir}/${file}: a plugin holds only files and folders`)
    files.push(file)
  }
  return files.sort()
}

/** The plugin in `dir`: its manifest, archive name and archive bytes. */
async function packPlugin(dir) {
  const read = readManifest(JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')))
  if (!read.ok) throw new Error(`${dir}/manifest.json: ${read.reason}`)
  const pieces = []
  const zip = new ZipWriter(async (piece) => void pieces.push(Buffer.from(piece)))
  for (const file of await filesOf(dir)) await zip.add(file, await readFile(join(dir, file)), false, STAMP)
  await zip.finish()
  return { manifest: read.manifest, name: `${read.manifest.id}-${read.manifest.version}.zip`, bytes: Buffer.concat(pieces) }
}

/** The block list in plugins/blocked.json, checked to be one the app can apply. */
function readBlocked(json) {
  if (!Array.isArray(json)) throw new Error('plugins/blocked.json: a list of { id, versions, reason }')
  return json.map((entry, i) => {
    const { id, versions, reason, ...rest } = entry ?? {}
    const where = `plugins/blocked.json, entry ${i + 1}`
    if (Object.keys(rest).length) throw new Error(`${where}: unknown field ${Object.keys(rest)[0]}`)
    if (typeof id !== 'string' || !ID.test(id)) throw new Error(`${where}: id must be a plugin id such as picreation.nodes`)
    if (typeof versions !== 'string' || !VERSIONS.test(versions))
      throw new Error(`${where}: versions must be *, a version such as 1.2.3, or a caret range such as ^1.2.3`)
    if (typeof reason !== 'string' || !reason.trim()) throw new Error(`${where}: reason, shown to the user, must be given`)
    return { id, versions, reason }
  })
}

/** The archives of `packed` that `published` (a catalog, or null before the first) does not list yet. */
function unpublished(packed, published) {
  const before = new Map((published?.plugins ?? []).map((p) => [`${p.id}@${p.version}`, p.sha256]))
  return packed.filter((p) => {
    const sha256 = before.get(`${p.manifest.id}@${p.manifest.version}`)
    if (sha256 !== undefined && sha256 !== p.sha256) {
      throw new Error(`${p.manifest.id} ${p.manifest.version} is published with other contents: bump its version in manifest.json`)
    }
    return sha256 === undefined
  })
}

/**
 * Packs every plugin folder of `plugins` into `out` with a catalog signed by `key` (a KeyObject) and checked against
 * `publicKey`. `published` is the catalog already published, or null; `baseUrl` is where the archives are downloaded
 * from. Returns the paths of the archives `published` does not have yet.
 */
export async function pack({ plugins, out, published, key, publicKey, baseUrl, generated }) {
  const dirs = (await readdir(plugins, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => join(plugins, d.name))
  const packed = []
  for (const dir of dirs.sort()) {
    const plugin = await packPlugin(dir)
    if (UNPUBLISHED.has(plugin.manifest.id)) continue
    if (packed.some((p) => p.manifest.id === plugin.manifest.id)) throw new Error(`${dir}: another folder has the id ${plugin.manifest.id}`)
    packed.push({ ...plugin, sha256: createHash('sha256').update(plugin.bytes).digest('hex') })
  }
  const fresh = unpublished(packed, published)
  const catalog = {
    schemaVersion: 1,
    generated,
    plugins: packed.map(({ manifest, name, bytes, sha256 }) => ({
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      license: manifest.license,
      // What people read about a plugin before installing it; JSON leaves out the ones a manifest does not give.
      description: manifest.description,
      author: manifest.author,
      homepage: manifest.homepage,
      repository: manifest.repository,
      engines: manifest.engines,
      size: bytes.length,
      sha256,
      url: `${baseUrl}/${name}`,
    })),
    blocked: readBlocked(JSON.parse(await readFile(join(plugins, 'blocked.json'), 'utf8'))),
  }
  const bytes = Buffer.from(`${JSON.stringify(catalog, null, 2)}\n`)
  const signature = sign(null, bytes, key)
  if (!verify(null, bytes, publicKey, signature)) throw new Error('PLUGIN_CATALOG_KEY is not the key whose public half the app trusts')

  await mkdir(out, { recursive: true })
  for (const p of packed) await writeFile(join(out, p.name), p.bytes)
  await writeFile(join(out, 'catalog.json'), bytes)
  await writeFile(join(out, 'catalog.json.sig'), `${signature.toString('base64')}\n`)
  return fresh.map((p) => join(out, p.name))
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [out, publishedFile] = process.argv.slice(2)
  const { PLUGIN_CATALOG_KEY, GITHUB_REPOSITORY } = process.env
  if (!out || !PLUGIN_CATALOG_KEY || !GITHUB_REPOSITORY) {
    throw new Error('usage: PLUGIN_CATALOG_KEY=<pem> GITHUB_REPOSITORY=<owner/repo> pack.mjs <out> [<published catalog.json>]')
  }
  const fresh = await pack({
    plugins: fileURLToPath(new URL('../../../plugins', import.meta.url)),
    out,
    published: publishedFile ? JSON.parse(await readFile(publishedFile, 'utf8')) : null,
    key: createPrivateKey(PLUGIN_CATALOG_KEY),
    publicKey: await readFile(PUBLIC_KEY, 'utf8'),
    baseUrl: `https://github.com/${GITHUB_REPOSITORY}/releases/download/plugins`,
    generated: new Date().toISOString(),
  })
  console.log(fresh.join('\n'))
}
