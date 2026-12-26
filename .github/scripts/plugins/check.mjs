// Checks plugin folders as a pull request must leave them: node .github/scripts/plugins/check.mjs <name>... with the
// folder names under plugins/ that changed.mjs prints. For each: a manifest the app reads, with an SPDX licence and
// the licence's text, an owner in CODEOWNERS, and a clean static scan (scan.mjs). Then, over those folders only: their
// types, lint and unit tests, and the plugin contract test (packages/kernel/src/pluginContract.test.ts). Every problem
// is reported as a GitHub annotation; the exit code is 1 when there is any.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readManifest } from './api.mjs'
import { RULES, scan } from './scan.mjs'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const NAME = /^[a-z0-9][a-z0-9-]*$/
const LICENSE_FILES = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'COPYING']
/** The repository's own licence, whose text is LICENSE at the root: a plugin under it needs no copy of its own. */
const REPO_LICENSE = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).license
const OWNED = new Set(
  readFileSync(join(ROOT, '.github/CODEOWNERS'), 'utf8')
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(([path, owner]) => path && !path.startsWith('#') && owner)
    .map(([path]) => path),
)

let problems = 0
function problem(file, message, line) {
  problems++
  console.log(`::error file=${file}${line ? `,line=${line}` : ''}::${message}`)
}

/** What can be checked of one folder by reading it. */
async function checkFolder(name) {
  const dir = `plugins/${name}`
  let json
  try {
    json = JSON.parse(readFileSync(join(ROOT, dir, 'manifest.json'), 'utf8'))
  } catch (error) {
    return problem(`${dir}/manifest.json`, `manifest.json: ${error.message}`)
  }
  const read = readManifest(json)
  if (!read.ok) problem(`${dir}/manifest.json`, read.reason)
  if (!json.license) {
    problem(`${dir}/manifest.json`, 'needs a license: the SPDX expression of its licence, such as Apache-2.0')
  } else if (json.license !== REPO_LICENSE && !LICENSE_FILES.some((file) => existsSync(join(ROOT, dir, file)))) {
    problem(dir, `is under ${json.license}, not the repository's ${REPO_LICENSE}, so it needs the licence's text in a LICENSE file`)
  }
  if (!OWNED.has(`/${dir}/`)) problem('.github/CODEOWNERS', `has no owner for /${dir}/`)
  const report = await scan(join(ROOT, dir))
  for (const f of report.findings) problem(`${dir}/${f.file}`, `${f.rule}: ${RULES[f.rule].text}: ${f.text}`, f.line)
  for (const p of report.problems) problem(`${dir}/scan-waivers.json`, p)
  for (const f of report.waived) console.log(`${dir}/${f.file}:${f.line}: ${f.rule} waived in scan-waivers.json`)
}

/** Runs one tool over the folders, its output folded into a group of the log. */
function run(title, command, args) {
  console.log(`::group::${title}`)
  const { status, error } = spawnSync(command, args, { cwd: ROOT, stdio: 'inherit' })
  console.log('::endgroup::')
  if (status !== 0) problem('plugins', `${title} failed${error ? `: ${error.message}` : ''}`)
}

const names = process.argv.slice(2)
const wrong = names.find((name) => !NAME.test(name) || !existsSync(join(ROOT, 'plugins', name)))
if (wrong !== undefined) throw new Error(`plugins/${wrong} is no plugin folder`)

for (const name of names) await checkFolder(name)
const dirs = names.map((name) => `plugins/${name}`)
const typed = dirs.filter((dir) => {
  const file = join(ROOT, dir, 'package.json')
  return existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).scripts?.typecheck
})
if (typed.length) run('Types', 'pnpm', [...typed.flatMap((dir) => ['--filter', `./${dir}`]), 'typecheck'])
if (dirs.length) {
  // As in pnpm lint, release each TypeScript project before loading the next one.
  for (const dir of dirs) {
    run(`Lint ${dir}`, process.execPath, [
      '--max-old-space-size=4096',
      'node_modules/eslint/bin/eslint.js',
      '--no-error-on-unmatched-pattern',
      dir,
    ])
  }
  run('Unit tests', 'pnpm', ['exec', 'vitest', 'run', '--passWithNoTests', ...dirs.map((dir) => `${dir}/`)])
  // The contract test names each plugin's case after its folder first.
  run('Contract', 'pnpm', ['exec', 'vitest', 'run', 'packages/kernel/src/pluginContract.test.ts', '-t', `^(${names.join('|')}) `])
}
console.log(problems ? `${problems} problem(s) in ${names.join(', ')}` : `Plugin checks passed: ${names.join(', ') || 'no plugin changed'}`)
process.exitCode = problems ? 1 : 0
