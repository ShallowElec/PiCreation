#!/usr/bin/env node
import { createPublicKey, randomBytes, verify } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { request } from 'node:https'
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

// Use one deadline for the whole check, including TLS and both response bodies.
async function readEndpoint(origin, path, signal, body) {
  const options = body ? { method: 'POST', headers: { 'content-type': 'application/json' }, signal } : { method: 'GET', signal }
  const response = await new Promise((resolve, reject) => {
    request(new URL(path, origin), options, resolve).on('error', reject).end(body)
  }).catch((error) => {
    throw new Error(`${path} ${signal.aborted ? 'timed out' : 'connection failed'}`, { cause: error })
  })
  if (response.statusCode !== 200) {
    response.destroy()
    throw new Error(`${path} returned ${response.statusCode}`)
  }
  const chunks = []
  let length = 0
  try {
    for await (const chunk of response) {
      length += chunk.length
      if (length > 65_536) break
      chunks.push(chunk)
    }
  } catch (error) {
    throw new Error(`${path} ${signal.aborted ? 'timed out' : 'response interrupted'}`, { cause: error })
  }
  if (length > 65_536) throw new Error(`${path} response too large`)
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export async function endpointCheck(value, timeout, expected) {
  const origin = publicOrigin(value)
  const signal = AbortSignal.timeout(timeout)
  const health = await readEndpoint(origin, '/health', signal)
  if (health?.ok !== true) throw new Error('/health did not confirm ok')
  if (expected && health.serviceId !== expected.serviceId) throw new Error('/health returned a different service')
  if (!expected) return { origin: origin.origin, ok: true, verified: false }

  const nonce = randomBytes(32).toString('base64url')
  const hello = await readEndpoint(origin, '/hello', signal, JSON.stringify({ nonce }))
  if (hello.serviceId !== expected.serviceId || hello.publicKey !== expected.publicKey || hello.nonce !== nonce)
    throw new Error('/hello returned a different service identity')
  if (typeof hello.protocolVersion !== 'number' || typeof hello.signature !== 'string') throw new Error('/hello has no identity signature')
  const message = JSON.stringify({ version: hello.protocolVersion, serviceId: hello.serviceId, publicKey: hello.publicKey, nonce })
  if (!verify(null, Buffer.from(message), createPublicKey(expected.publicKey), Buffer.from(hello.signature, 'base64url')))
    throw new Error('/hello signature did not verify')
  return { origin: origin.origin, ok: true, verified: true }
}

if (import.meta.main) {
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
}
