#!/usr/bin/env node
// Stands in for uv in tests: notes each command it is given, and `uv venv` makes a venv whose python is the fake one.
import { appendFileSync, copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

const args = process.argv.slice(2)
appendFileSync(join(dirname(process.argv[1]), 'uv.log'), `${JSON.stringify(args)}\n`)
if (args[0] === 'venv') {
  const venv = args.at(-1)
  mkdirSync(join(venv, 'bin'), { recursive: true })
  copyFileSync(join(dirname(process.argv[1]), 'fake-python.mjs'), join(venv, 'bin', 'python'))
}
