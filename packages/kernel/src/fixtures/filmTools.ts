/** Real dispatcher, command bus, questions and history for the film tools, without a plugin host or a renderer. */
import type { Actor } from '@picreation/core'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished } from 'vitest'
import type { AgentMode } from '../shared/agentMode'
import type { Principal } from '../shared/auth'
import type { filmCalls } from '../shared/calls/film'
import type { ComputeTarget } from '../shared/creation'
import { defaultRecipe, initialSampling, type Offering } from '../shared/image'
import type { Handlers } from '../shared/rpc'
import type { Tier } from '../tools/dispatcher'
import { registerFilmTools } from '../tools/film'
import { Views } from '../views'
import { dispatching, unused } from './dispatching'

const offered: Offering = {
  models: [
    { id: 'plain', name: 'Plain', tiers: ['high'], capabilities: ['text-to-image', 'image-to-image', 'references'] },
    { id: 'movie', name: 'Movie', tiers: ['high'], capabilities: ['text-to-video', 'image-to-video'] },
  ],
  capabilities: [],
  loras: [],
  vaes: [],
  samplers: [],
  schedulers: [],
  controls: [],
}

interface Options {
  tier?: Tier
  checksOnly?: boolean
  compute?: ComputeTarget
  actor?: Actor
  mode?: AgentMode
  own?: boolean
  signal?: AbortSignal
  turn?: string
}

/** The film tools over `catalog`, where a person's new picture draws `count`. */
export async function filmTools(catalog: Offering = offered, count = 1) {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-film-tools-'))
  const { session, dispatcher, registry, live } = await dispatching(dir)
  onTestFinished(async () => {
    await session.close()
    await rm(dir, { recursive: true, force: true })
  })
  const views = new Views({ present: (client, account = client) => client === account, emit: unused })
  const routes: Handlers<typeof filmCalls> = {
    checkFilm: unused,
    cancelFilm: unused,
    exportFilm: unused,
    transcribeFilmSound: unused,
    filmHasSound: unused,
    finishFilm: unused,
    composeFilm: unused,
    studioMediaInfo: unused,
  }
  const render = { missing: async () => null, preview: unused, export: unused }
  const settings = { model: 'plain', tier: 'high', width: 320, height: 180, count }
  registerFilmTools(registry, {
    views,
    routes,
    render,
    newId: randomUUID,
    now: Date.now,
    catalog: () => catalog,
    keptSource: async () => undefined,
    newRecipe: (prompt) => initialSampling(defaultRecipe(settings, catalog, prompt), catalog),
  })
  const call = (name: string, args: unknown = {}, options: Options = {}) => {
    const {
      tier = 'run',
      actor = 'external:film',
      mode = 'auto',
      own = true,
      signal = new AbortController().signal,
      turn = 'film',
    } = options
    const scopes: Principal['scopes'] = ['view']
    if (tier !== 'read') scopes.push('edit')
    if (tier === 'run') scopes.push('run')
    if (own) scopes.push('own')
    const principal: Principal = { id: actor.split(':')[1]!, kind: 'agent', name: 'Film', scopes, createdAt: 0, expiresAt: null }
    return dispatcher.call(
      name,
      args,
      {
        actor,
        signal,
        turn,
        progress: unused,
        ...(options.compute && { compute: options.compute }),
      },
      { audience: actor.startsWith('external:') ? 'mcp' : 'builtin', tier: options.checksOnly ? 'read' : tier, mode, principal },
    )
  }
  return { registry, views, session, call, routes, render, live }
}
