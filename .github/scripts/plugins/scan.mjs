// Static scan of a plugin folder for what review must see before a plugin ships: code built at run time, programs
// and sockets opened outside the kernel, packages installed without a lock, hidden blobs and hosts the manifest does
// not declare. A finding is waived only by an entry in the plugin's scan-waivers.json that names the rule and the
// file and says why; CODEOWNERS gives that file to the maintainer.
//
//   node .github/scripts/plugins/scan.mjs plugins/<dir>...   prints a JSON report, exits 1 on any finding left
import { readdir, readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { allowsHost } from './api.mjs'

const WAIVERS = 'scan-waivers.json'
/**
 * Whether a file of a plugin folder (its path relative to the folder, with `/`) is test code, which a plugin's archive
 * leaves out: a `test/` folder or a `*.test.*` file. The rules on what a plugin does when it runs skip only these; the
 * rules on hidden code do not. Packing must leave out these files and no others (by this predicate, not a copy of it),
 * or the archive ships code the scan let through.
 */
const isTest = (file) => /(^|\/)test\/|\.test\.[^./]+$/.test(file)
/** Files that may be binary, as no code is: images, fonts and model weights. One without a NUL byte is read as text. */
const BINARY = /\.(png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|safetensors|gguf|onnx|ckpt|pt|pth)$/i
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
    text: 'holds a NUL byte, so the scan cannot read it: only images, fonts and model weights may be binary',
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
    if (nul === -1) found.push({ file, text: bytes.toString('utf8') })
    else if (!BINARY.test(file)) unread.push({ rule: 'binary', file, line: lineAt(bytes.toString('latin1'), nul), text: 'NUL byte' })
  }
  const byFile = (a, b) => a.file.localeCompare(b.file)
  return { found: found.sort(byFile), unread: unread.sort(byFile) }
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
