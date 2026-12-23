/**
 * Runs the command line from its sources with the arguments given, for a test of the process it runs in: a project takes a
 * second to save, and a line on stdin is an error that nothing catches.
 */
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { fileURLToPath } from 'node:url'
import { runnerImport } from 'vite'

const { writeFile } = fsp
fsp.writeFile = async (file, ...rest) => {
  if (String(file).includes('project.json')) await new Promise((resolve) => setTimeout(resolve, 1000))
  return writeFile(file, ...rest)
}
syncBuiltinESMExports()
process.stdin.once('data', (line) => {
  throw new Error(String(line).trim())
})
const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
process.argv[1] = cli
await runnerImport(cli, { configFile: false, root: fileURLToPath(new URL('..', import.meta.url)), logLevel: 'error' })
