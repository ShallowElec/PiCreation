#!/usr/bin/env node
// Stands in for FFmpeg in tests: writes to its last argument a JPEG's first bytes and the bytes of the file after `-i`,
// so a test can see which video a poster was made of. An input whose bytes start with `broken` fails as FFmpeg does.
import { readFileSync, writeFileSync } from 'node:fs'

const args = process.argv.slice(2)
const input = readFileSync(args[args.indexOf('-i') + 1])
if (input.subarray(0, 6).toString() === 'broken') {
  process.stderr.write('Invalid data found when processing input\n')
  process.exit(1)
}
writeFileSync(args.at(-1), Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), input]))
