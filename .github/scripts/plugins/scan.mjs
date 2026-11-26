// Static scan of a plugin folder for what review must see before a plugin ships: code built at run time, programs
// and sockets opened outside the kernel, packages installed without a lock, hidden blobs and hosts the manifest does
// not declare. A finding is waived only by an entry in the plugin's scan-waivers.json that names the rule and the
// file and says why; CODEOWNERS gives that file to the maintainer.
//
//   node .github/scripts/plugins/scan.mjs plugins/<dir>...   prints a JSON report, exits 1 on any finding left
import { spawnSync } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { extname, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { compileFunction } from 'node:vm'
import { allowsHost } from './api.mjs'

const WAIVERS = 'scan-waivers.json'
/**
 * Whether a file of a plugin folder (its path relative to the folder, with `/`) is test code, which a plugin's archive
 * leaves out: a `test/` folder or a `*.test.*` file. The rules on what a plugin does when it runs skip only these; the
 * rules on hidden code do not. Packing (pack.mjs) leaves out these files by this predicate, not a copy of it, so an
 * archive never ships code the scan let through.
 */
export const isTest = (file) => /(^|\/)test\/|\.test\.[^./]+$/.test(file)
/** Whether `bytes` holds `text` (one byte per character) at `offset`. */
const at = (bytes, offset, text) => bytes.subarray(offset, offset + text.length).equals(Buffer.from(text, 'latin1'))
const sfnt = (b) => at(b, 0, '\0\x01\0\0') || at(b, 0, 'OTTO') || at(b, 0, 'true')
const jpeg = (b) => at(b, 0, '\xff\xd8\xff')
/**
 * The files that may be binary, as no code is (images, fonts and model weights), each with the header its format starts
 * with. ckpt, pt and pth are not among them: they are pickles, which run code when they are loaded. A file of one of
 * these names without a NUL byte is read as text.
 */
const HEADERS = {
  '.png': (b) => at(b, 0, '\x89PNG\r\n\x1a\n'),
  '.jpg': jpeg,
  '.jpeg': jpeg,
  '.gif': (b) => at(b, 0, 'GIF87a') || at(b, 0, 'GIF89a'),
  '.webp': (b) => at(b, 0, 'RIFF') && at(b, 8, 'WEBP'),
  '.avif': (b) => at(b, 4, 'ftypavif'),
  '.ico': (b) => at(b, 0, '\0\0\x01\0'),
  '.woff': (b) => at(b, 0, 'wOFF'),
  '.woff2': (b) => at(b, 0, 'wOF2'),
  '.ttf': sfnt,
  '.otf': sfnt,
  '.gguf': (b) => at(b, 0, 'GGUF'),
  // An 8-byte little-endian length of the JSON header that follows.
  '.safetensors': (b) => b.length > 8 && b.readBigUInt64LE(0) <= BigInt(b.length - 8) && at(b, 8, '{'),
}
/** The parameters Node's CommonJS loader wraps a module in. */
const CJS = ['exports', 'require', 'module', '__filename', '__dirname']
/** Words of a command, as typed or as items of an argument array: `pip install`, `'pnpm', ['add'`. */
const SEP = `['"\`\\s,[]+`
/** A lock that pins every artifact by its SHA-256, which is what an install should run from. */
const LOCKS = /(^|\/)uv\.lock$/

/**
 * Each rule: what it looks for (`patterns`, matched per line unless `whole`), and which files it skips. `undeclared-host`
 * also needs the manifest, and `link` and `binary` are about the file rather than its text, so they are applied apart.
 */
export const RULES = {
  eval: {
    text: 'builds code at run time (eval, new Function)',
    patterns: [/(?<![\w$.])eval\s*\(/, /(?<![\w$.])(new\s+)?Function\s*\(/],
  },
  'dynamic-import': {
    text: 'imports a module whose name is computed: name it with a string literal',
    patterns: [/(?<![\w$.])(require|import)\s*\(\s*(?!(['"])[^'"\n$]*\2\s*[,)]|`[^`$]*`\s*[,)])/],
  },
  'process-or-socket': {
    text: 'imports node:child_process or node:net outside tests: programs run through the kernel',
    patterns: [/(\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"](node:)?(child_process|net)['"]/],
    skip: isTest,
  },
  'unpinned-install': {
    text: 'installs packages that no lock pins by hash',
    patterns: [
      new RegExp(`\\bpip3?${SEP}install\\b(?!.*--require-hashes)`),
      new RegExp(`\\buv${SEP}add\\b`),
      new RegExp(`\\b(npm|pnpm|yarn|bun)${SEP}(install|i|add|ci)\\b`),
      /\bgit\+(https?|ssh|git):\/\//,
      /\bhttps?:\/\/[^\s'"`]+\.whl\b/,
    ],
    skip: (file) => isTest(file) || LOCKS.test(file),
  },
  blob: {
    text: 'carries a base64 or hex blob over 4 KB',
    whole: true,
    patterns: [/[A-Za-z0-9+/_-]{4096,}/, /(?:[A-Za-z0-9+/]{60,}={0,2}[ \t]*\r?\n[ \t]*){64,}/],
  },
  'undeclared-host': {
    text: 'names a host that capabilities.net does not allow',
    skip: isTest,
  },
  link: {
    text: 'is a symbolic link or other special file: a plugin folder is packed and run as it is, so it holds plain files only',
  },
  binary: {
    text: "holds a NUL byte, so the scan cannot read it: only images, fonts and model weights with their format's header may be binary",
  },
}

const URL_HOST = /\b(?:https?|wss?):\/\/([^\s/?#'"`<>()[\]{}\\,;|]+)/g

/** The host of a URL's authority as written, or undefined when it is filled in at run time. */
function hostOf(authority) {
  const host = authority.replace(/^[^@]*@/, '')
  const name = (host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.replace(/:\d*$/, '')).toLowerCase().replace(/\.$/, '')
  return name && !/[$*%{]/.test(name) ? name : undefined
}

/**
 * Every file of the plugin that the scan reads as text (not node_modules, Markdown, the waivers or binary images, fonts
 * and models), and the findings about files it cannot read, links and other binary files, which would ship unscanned.
 */
async function files(dir) {
  const found = []
  const unread = []
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name)
    const file = relative(dir, path).split(sep).join('/')
    if (entry.isDirectory() || file.split('/').includes('node_modules')) continue
    if (!entry.isFile()) {
      unread.push({ rule: 'link', file, line: 1, text: entry.isSymbolicLink() ? 'symbolic link' : 'special file' })
      continue
    }
    if (file.endsWith('.md') || file === WAIVERS) continue
    const bytes = await readFile(path)
    const nul = bytes.indexOf(0)
    if (nul === -1) {
      found.push({ file, text: bytes.toString('utf8') })
      continue
    }
    const wrong = notMedia(file, bytes)
    if (wrong) unread.push({ rule: 'binary', file, line: lineAt(bytes.toString('latin1'), nul), text: `NUL byte; ${wrong}` })
  }
  const byFile = (a, b) => a.file.localeCompare(b.file)
  return { found: found.sort(byFile), unread: unread.sort(byFile) }
}

/**
 * Why a file with a NUL byte is not the image, font or model its name says, or undefined when it is. Its header must be
 * its format's, and Node must not be able to run it: `require` loads a file of a name it does not know as CommonJS, or
 * as an ES module when it has their syntax, and a header like `GIF89a` can start a script (`GIF89a=0;run()// \0`).
 */
function notMedia(file, bytes) {
  const header = HEADERS[extname(file).toLowerCase()]
  if (!header) return 'only images, fonts and model weights may be binary'
  if (!header(bytes)) return `does not start as a ${extname(file)} file does`
  if (nodeParses(bytes)) return 'Node can run it as JavaScript'
  return undefined
}

/**
 * Whether Node parses these bytes as CommonJS or as an ES module; neither runs them. The module check is a `node --check`
 * because `node:vm` parses modules only behind a flag.
 */
function nodeParses(bytes) {
  try {
    compileFunction(bytes.toString('utf8'), CJS)
    return true
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  const check = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: bytes, encoding: 'utf8' })
  if (check.error) throw check.error
  if (check.status !== 0 && !check.stderr.includes('SyntaxError')) throw new Error(`node --check failed: ${check.stderr}`)
  return check.status === 0
}

const lineAt = (text, index) => text.slice(0, index).split('\n').length
const excerpt = (text) => text.trim().slice(0, 160)

/** The findings of every rule in one file. */
function findingsIn({ file, text }, manifest) {
  const findings = []
  const lines = text.split('\n')
  for (const [rule, { patterns = [], whole, skip }] of Object.entries(RULES)) {
    if (skip?.(file)) continue
    for (const pattern of patterns) {
      if (whole) {
        const match = pattern.exec(text)
        if (match) findings.push({ rule, file, line: lineAt(text, match.index), text: excerpt(match[0]) })
        continue
      }
      lines.forEach((line, i) => {
        if (pattern.test(line)) findings.push({ rule, file, line: i + 1, text: excerpt(line) })
      })
    }
  }
  // Only host code runs in the plugin's process; the files of a plugin without it are data the kernel reads, and the
  // kernel checks their hosts (the site registry) or is the one that connects (mirrors).
  if (manifest.host && !RULES['undeclared-host'].skip(file)) {
    const hosts = manifest.capabilities?.net?.hosts ?? []
    lines.forEach((line, i) => {
      for (const [, authority] of line.matchAll(URL_HOST)) {
        const host = hostOf(authority)
        if (host && !allowsHost(hosts, host))
          findings.push({ rule: 'undeclared-host', file, line: i + 1, text: `${host}: ${excerpt(line)}` })
      }
    })
  }
  return findings
}

/** The plugin's waivers, and what is wrong with any of them. */
async function waiversOf(dir) {
  let json
  try {
    json = JSON.parse(await readFile(join(dir, WAIVERS), 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return { waivers: [], problems: [] }
    return { waivers: [], problems: [`${WAIVERS}: ${error.message}`] }
  }
  if (!Array.isArray(json)) return { waivers: [], problems: [`${WAIVERS} must be a list of { rule, file, reason }`] }
  const problems = []
  const waivers = json.filter((w, i) => {
    const wrong =
      typeof w?.rule !== 'string' || !Object.hasOwn(RULES, w.rule)
        ? `names no rule of the scan (${Object.keys(RULES).join(', ')})`
        : typeof w.file !== 'string' || !w.file
          ? 'names no file'
          : typeof w.reason !== 'string' || !w.reason.trim()
            ? 'needs a reason, which review reads before allowing it'
            : undefined
    if (wrong) problems.push(`${WAIVERS} entry ${i + 1} ${wrong}`)
    return !wrong
  })
  return { waivers, problems }
}

/**
 * Scans one plugin folder. `findings` are those no waiver covers; `waived` those one does. `problems` are waivers that
 * are malformed or cover nothing any more, which fail the scan too, so a waiver goes once its reason has.
 */
export async function scan(dir) {
  const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'))
  const { waivers, problems } = await waiversOf(dir)
  const { found, unread } = await files(dir)
  const all = [...unread, ...found.flatMap((f) => findingsIn(f, manifest))]
  const covers = (w, f) => w.rule === f.rule && w.file === f.file
  for (const w of waivers) {
    if (!all.some((f) => covers(w, f))) problems.push(`${WAIVERS}: ${w.rule} in ${w.file} matches nothing; remove the waiver`)
  }
  return {
    plugin: dir,
    findings: all.filter((f) => !waivers.some((w) => covers(w, f))),
    waived: all.filter((f) => waivers.some((w) => covers(w, f))),
    problems,
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const reports = await Promise.all(process.argv.slice(2).map(scan))
  console.log(JSON.stringify(reports, null, 2))
  process.exitCode = reports.some((r) => r.findings.length || r.problems.length) ? 1 : 0
}
