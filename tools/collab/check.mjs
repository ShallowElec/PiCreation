#!/usr/bin/env node
import { createPublicKey, randomBytes, verify } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

function usage() {
  return 'Usage: node tools/collab/check.mjs [--state <directory>] [--url <https://host>] [--timeout-ms <milliseconds>]'
}

function option(name) {
  const at = process.argv.indexOf(name)
  return at === -1 ? undefined : process.argv.at(at + 1)
}

function publicOrigin(value) {
  const origin = new URL(value)
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash)
    throw new Error('URL must be an HTTPS origin without credentials, path, query, or fragment')
  return origin
}

function turnUri(value) {
  if (typeof value !== 'string' || !/^turns?:(?:\/\/)?[A-Za-z0-9.-]+(?::[1-9][0-9]{0,4})?(?:\?transport=(?:udp|tcp))?$/.test(value))
    throw new Error('turnUri must be a TURN URI')
  return value
}

async function stateCheck(directory) {
  const config = JSON.parse(await readFile(resolve(directory, 'config.json'), 'utf8'))
  const origin = publicOrigin(config.publicOrigin)
  if (typeof config.serviceId !== 'string' || !config.serviceId) throw new Error('config.json has no serviceId')
  if (typeof config.publicKey !== 'string' || !config.publicKey) throw new Error('config.json has no publicKey')
  if (!config.turn?.uri) throw new Error('config.json has no TURN REST configuration')
  const turn = turnUri(config.turn.uri)
  return { config, summary: { serviceId: config.serviceId, origin: origin.origin, turn } }
}

async function endpointCheck(value, timeout, expected) {
  const origin = publicOrigin(value)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    const response = await fetch(new URL('/health', origin), { redirect: 'error', signal: controller.signal })
    if (!response.ok) throw new Error(`/health returned ${response.status}`)
    const health = await response.json()
    if (health?.ok !== true) throw new Error('/health did not confirm ok')
    if (expected && health.serviceId !== expected.serviceId) throw new Error('/health returned a different service')
    if (!expected) return { origin: origin.origin, ok: true }

    const nonce = randomBytes(32).toString('base64url')
    const helloResponse = await fetch(new URL('/hello', origin), {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nonce }),
      signal: controller.signal,
    })
    if (!helloResponse.ok) throw new Error(`/hello returned ${helloResponse.status}`)
    const hello = await helloResponse.json()
    if (hello.serviceId !== expected.serviceId || hello.publicKey !== expected.publicKey || hello.nonce !== nonce)
      throw new Error('/hello returned a different service identity')
    if (typeof hello.protocolVersion !== 'number' || typeof hello.signature !== 'string')
      throw new Error('/hello has no identity signature')
    const message = JSON.stringify({ version: hello.protocolVersion, serviceId: hello.serviceId, publicKey: hello.publicKey, nonce })
    if (!verify(null, Buffer.from(message), createPublicKey(expected.publicKey), Buffer.from(hello.signature, 'base64url')))
      throw new Error('/hello signature did not verify')
    return { origin: origin.origin, ok: true, verified: true }
  } finally {
    clearTimeout(timer)
  }
}

const state = option('--state')
const url = option('--url')
const timeout = Number(option('--timeout-ms') ?? 5_000)
if ((state === undefined && url === undefined) || !Number.isSafeInteger(timeout) || timeout < 100 || timeout > 30_000) {
  console.error(usage())
  process.exitCode = 2
} else {
  try {
    const local = state ? await stateCheck(state) : undefined
    const result = url ? await endpointCheck(url, timeout, local?.config) : local?.summary
    console.log(JSON.stringify(result))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
