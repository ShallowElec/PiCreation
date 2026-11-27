#!/usr/bin/env node
// Stands in for the environment's python running ComfyUI in tests: answers /system_stats on the port it is given, and
// /object_info (all of it, or one node's) with the .safetensors files in the checkpoints folders of its model paths
// file. It keeps the arguments it was started with, the folder it was started in, that file and its pid in its base
// folder, so a test can see them.
// A file `exit` in that folder makes it end at once; a file `silent` makes it run without answering.
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'

const args = process.argv.slice(2)
const value = (flag) => args[args.indexOf(flag) + 1]
const base = value('--base-directory')
writeFileSync(join(base, 'argv.json'), JSON.stringify(args))
writeFileSync(join(base, 'cwd'), process.cwd())
// Notes when it starts while the one before it is still running.
const before = existsSync(join(base, 'pid')) ? Number(readFileSync(join(base, 'pid'), 'utf8')) : 0
try {
  if (before) process.kill(before, 0)
  if (before) appendFileSync(join(base, 'overlaps'), `${before}\n`)
} catch {
  // ESRCH: the one before has ended, as it should have.
}
writeFileSync(join(base, 'pid'), String(process.pid))
appendFileSync(join(base, 'starts'), 'x')
const yaml = readFileSync(value('--extra-model-paths-config'), 'utf8')
writeFileSync(join(base, 'paths.yaml'), yaml)

/** The folders listed under `folder: |` in the model paths file. */
const folders = (folder) => {
  const lines = yaml.split('\n')
  const start = lines.indexOf(`  ${folder}: |`)
  if (start < 0) return []
  const end = lines.findIndex((line, i) => i > start && !line.startsWith('    '))
  return lines.slice(start + 1, end).map((line) => line.trim())
}
const checkpoints = folders('checkpoints').flatMap((dir) =>
  (existsSync(dir) ? readdirSync(dir) : []).filter((f) => f.endsWith('.safetensors')),
)
const nodes = {
  CheckpointLoaderSimple: { input: { required: { ckpt_name: [checkpoints] } } },
  KSampler: { input: { required: { sampler_name: [['euler']], scheduler: [['normal']] } } },
  LoraLoader: { input: { required: { lora_name: [[]] } } },
  VAELoader: { input: { required: { vae_name: [[]] } } },
}

// Like ComfyUI, it takes a moment to end when asked.
process.on('SIGTERM', () => setTimeout(() => process.exit(0), 300))
if (existsSync(join(base, 'exit'))) process.exit(3)
if (existsSync(join(base, 'silent'))) setInterval(() => {}, 1000)
else
  createServer((req, res) => {
    const node = /^\/object_info\/(\w+)$/.exec(req.url)?.[1]
    if (req.url === '/system_stats') return res.writeHead(200).end('{}')
    if (req.url === '/object_info') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(nodes))
    if (node) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ [node]: nodes[node] }))
    res.writeHead(404).end()
  }).listen(Number(value('--port')), '127.0.0.1')
