#!/usr/bin/env node
// Stands in for uv in the kernel's Python environment tests. Each call is noted in $FAKE_UV_LOG with the variables uv
// reads and, for `pip install`, the requirements it was given, for `lock`, the project's pyproject.toml. `venv` makes a
// venv whose python is an empty file, `export` prints $FAKE_UV_EXPORT, or $FAKE_UV_DERIVED_EXPORT for a derived project
// (one whose folder has a `+`), and `pip install` fails for an index named in $FAKE_UV_FAIL, fails without --refresh
// while $FAKE_UV_STALE is set (a damaged cache), and waits to be killed while $FAKE_UV_HANG is set. `lock` writes
// $FAKE_UV_LOCK with `{pypi}` as the default index the project names, fails as uv does on a fetch when that index is in
// $FAKE_UV_FAIL, and as uv does on requirements without a solution while $FAKE_UV_CONFLICT is set.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

const args = process.argv.slice(2)
const option = (name) => args[args.indexOf(name) + 1]
const vars = ['UV_NO_CONFIG', 'UV_CACHE_DIR', 'UV_PYTHON_DOWNLOADS', 'HTTPS_PROXY']
const env = Object.fromEntries(vars.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])))
const requirements = args.includes('-r') ? readFileSync(option('-r'), 'utf8') : undefined
const pyproject = args[0] === 'lock' ? readFileSync(join(option('--project'), 'pyproject.toml'), 'utf8') : undefined
appendFileSync(process.env.FAKE_UV_LOG, `${JSON.stringify({ args, env, requirements, pyproject })}\n`)
const failing = (index) => (process.env.FAKE_UV_FAIL ?? '').split(' ').includes(index)

if (args[0] === 'venv') {
  const venv = args.at(-1)
  const python = process.platform === 'win32' ? join(venv, 'Scripts', 'python.exe') : join(venv, 'bin', 'python')
  mkdirSync(dirname(python), { recursive: true })
  writeFileSync(python, '')
} else if (args[0] === 'export') {
  const derived = basename(option('--project')).includes('+')
  process.stdout.write((derived ? process.env.FAKE_UV_DERIVED_EXPORT : process.env.FAKE_UV_EXPORT) ?? '')
} else if (args[0] === 'lock') {
  const pypi = /^name = "pypi"\nurl = "(.+)"$/m.exec(pyproject)[1]
  if (failing(pypi)) {
    console.error(`error: Failed to fetch: \`${pypi}/numpy/\``)
    process.exit(2)
  }
  if (process.env.FAKE_UV_CONFLICT) {
    console.error('  × No solution found when resolving dependencies:')
    console.error(`  ╰─▶ ${process.env.FAKE_UV_CONFLICT}`)
    process.exit(1)
  }
  writeFileSync(join(option('--project'), 'uv.lock'), process.env.FAKE_UV_LOCK.replaceAll('{pypi}', pypi))
} else if (args[0] === 'pip') {
  const index = option('--index-url')
  if (failing(index) || (process.env.FAKE_UV_STALE && !args.includes('--refresh'))) {
    console.error(`error: Failed to fetch: \`${index}\``)
    console.error('  Caused by: HTTP status server error (502 Bad Gateway)')
    process.exit(2)
  }
  console.error('Downloading torch (2.4GiB)')
  // Idle until the test cancels the install; a minute at most, so a broken test leaves nothing running.
  if (process.env.FAKE_UV_HANG) setTimeout(() => {}, 60_000)
  else {
    console.error(' Downloading torch')
    console.error('Installed 3 packages in 5ms')
  }
}
