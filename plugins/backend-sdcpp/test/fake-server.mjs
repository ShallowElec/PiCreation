#!/usr/bin/env node
// Stands in for sd-server in tests, as far as its startup goes: it listens on --listen-ip and --listen-port, answers
// GET / to anyone and /sdcpp/v1/capabilities only with a key from --api-key-file, as Authorization: Bearer or
// X-Api-Key. It writes the address it listens on to listening.json in its working folder.
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'

const args = process.argv.slice(2)
const value = (flag) => args[args.indexOf(flag) + 1]
const keys = readFileSync(value('--api-key-file'), 'utf8')
  .split(/\r?\n/)
  .map((k) => k.trim())
  .filter(Boolean)

const server = createServer((req, res) => {
  const given = req.headers['x-api-key'] ?? /^bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1]
  if (req.method === 'GET' && req.url === '/') return res.end('Stable Diffusion Server is running')
  if (!keys.includes(given)) {
    res.writeHead(401, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ error: { code: 401, message: 'Invalid API Key' } }))
  }
  if (req.url === '/sdcpp/v1/capabilities') {
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ current_mode: '', supported_modes: [], samplers: [] }))
  }
  res.writeHead(404).end()
})
server.listen(Number(value('--listen-port')), value('--listen-ip'), () => {
  writeFileSync('listening.json', JSON.stringify(server.address()))
})
