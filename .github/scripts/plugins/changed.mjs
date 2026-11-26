// Which plugin folders a change needs checked: node .github/scripts/plugins/changed.mjs <base>. Prints their names
// under plugins/, separated by spaces, for the change from <base> to HEAD; nothing when none.
import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** A change here can change how every plugin is read or checked, so every plugin is checked again. */
const EVERY = [/^packages\/plugin-api\//, /^\.github\/scripts\/plugins\//, /^\.github\/workflows\/plugins\.yml$/, /^\.github\/CODEOWNERS$/]
/** Names are passed on to commands, so they are kept to what a plugin folder may be called. */
const NAME = /^[a-z0-9][a-z0-9-]*$/

/** The folders of `folders` (plugins/ as it is now) that the changed `paths` need checked; throws on a folder name no plugin may have. */
export function pluginsToCheck(paths, folders) {
  const named = (name) => {
    if (!NAME.test(name)) throw new Error(`plugins/${name}: a plugin folder is named in lower case letters, digits and -`)
    return name
  }
  if (paths.some((p) => EVERY.some((every) => every.test(p)))) return folders.map(named)
  const touched = new Set()
  for (const path of paths) {
    const [top, name, ...rest] = path.split('/')
    if (top === 'plugins' && rest.length) touched.add(named(name))
  }
  // A folder the change removed has nothing left to check.
  return folders.filter((f) => touched.has(f))
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [base] = process.argv.slice(2)
  if (!base) throw new Error('usage: changed.mjs <base commit>')
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const paths = execFileSync('git', ['diff', '--name-only', '-z', `${base}...HEAD`], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean)
  const folders = readdirSync(`${root}plugins`, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
  console.log(pluginsToCheck(paths, folders).join(' '))
}
