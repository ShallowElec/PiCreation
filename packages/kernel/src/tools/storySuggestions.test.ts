import type { Actor } from '@picreation/core'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KeptRuns } from '../keptRuns'
import { Ledger } from '../ledger'
import { NodeTypes } from '../nodeTypes'
import { Grants } from '../permissions'
import { Project } from '../project'
import { LOCAL_LANE } from '../runs'
import { Session, type SessionBackends } from '../session'
import { emptyEpisode, filmEdit, readFilm, replaceEpisode, type Episode, type Film } from '../shared/film'
import { defaultRecipe, IMAGE, type Offering } from '../shared/image'
import type { StoryDraft } from '../shared/story'
import type { ClientView } from '../shared/view'
import { Views } from '../views'
import { Dispatcher, Plans } from './dispatcher'
import { ToolRegistry } from './registry'
import { registerStoryTools } from './storySuggestions'

const unused = () => {
  throw new Error('not used')
}

const backends: SessionBackends = {
  runner: () => ({ generate: unused }),
  check: unused,
  listed: () => undefined,
  unpriced: () => undefined,
  priceable: async () => undefined,
  blocked: () => null,
  offering: () => ({ models: [], backends: [] }),
  laneOf: () => LOCAL_LANE,
  platforms: { platformOf: () => null, holds: () => false, query: async () => 'unknown' },
  running: () => true,
  steps: { check: unused, run: unused, contribution: unused, settingsProblem: () => null },
  task: unused,
  checkTask: unused,
  named: () => ({}),
  quoted: async (named) => named,
  newRecipe: unused,
  current: () => undefined,
  starting: () => false,
  provenance: () => undefined,
  used: () => undefined,
  embed: unused,
  pipeline: unused,
}

let dir: string
let session: Session
let views: Views
let registry: ToolRegistry
let dispatcher: Dispatcher

/** What one model draws, from words alone. */
const catalog: Offering = {
  models: [{ id: 'plain', name: 'Plain', tiers: ['high'], capabilities: ['text-to-image'] }],
  capabilities: [],
  loras: [],
  vaes: [],
  samplers: [],
  schedulers: [],
  controls: [],
}
const script = 'The lantern is lit.\nA gust puts it out.\nMina listens.'
const start = script.indexOf('A gust')
const source = 'A gust puts it out.'
const range = { start, end: start + source.length }
const live: StoryDraft = {
  title: 'Harbor',
  script,
  shots: [
    {
      id: 'shot-1',
      number: '1',
      action: 'The lamp goes out.',
      source,
      people: 'Mina',
      scene: 'Pier',
      sound: 'Wind',
      duration: '',
      references: '',
      imageIds: ['lamp.png'],
      anchor: range,
    },
    {
      id: 'shot-2',
      number: '2',
      action: 'Mina listens.',
      source: 'Mina listens.',
      people: 'Mina',
      scene: 'Pier',
      sound: '',
      duration: '',
      references: '',
      imageIds: ['mina.png'],
      anchor: { start: script.indexOf('Mina'), end: script.length },
    },
  ],
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-story-tools-'))
  let nextId = 1
  session = new Session(
    await Project.open(dir, 'project', '0.1.0'),
    backends,
    {
      update: () => undefined,
      runs: () => undefined,
      llmSpent: () => undefined,
      spent: () => undefined,
      save: () => undefined,
      openRequests: () => undefined,
      error: unused,
    },
    (() => `id-${nextId++}`) as never,
    await KeptRuns.open(join(dir, 'runs.json'), unused),
    new Grants(),
    new NodeTypes([]),
    await Ledger.open(join(dir, 'agent', 'ledger.jsonl'), unused),
  )
  saveStory(live)
  views = new Views({ present: (client, account = client) => client === account, emit: unused })
  open({ cuts: {} })
  registry = new ToolRegistry()
  registerStoryTools(registry, { newId: (() => 'suggestion-1') as never, now: () => 10, views, catalog: () => catalog })
  dispatcher = new Dispatcher({
    missing: async () => null,
    turnCap: () => ({ amount: 1, currency: 'USD' }),
    registry,
    session: () => session,
    grants: new Grants(),
    plans: new Plans(),
    spend: { run: unused },
    error: unused,
    newId: unused,
  })
})

afterEach(async () => {
  await session.close()
  await rm(dir, { recursive: true, force: true })
})

async function call(name: string, args: unknown, tier: 'read' | 'edit' = 'edit', agent = 'agent-1', account = 'owner') {
  return dispatcher.call(
    name,
    args,
    { actor: `external:${agent}` as Actor, account, turn: 'turn-1', signal: new AbortController().signal, progress: () => undefined },
    { audience: 'mcp', tier },
  )
}
/** The episodes `read_story` lists to an agent of the person `account`. */
const listed = async (agent?: string, account?: string) =>
  JSON.parse((await call('read_story', {}, 'read', agent, account)).text).episodes as { episodeId: string; open?: true; request?: object }[]

async function reference(name: string) {
  const file = join(dir, `${name}.png`)
  await writeFile(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]))
  const asset = await session.project.putFile(file)
  const pasted = session.execute(
    {
      command: 'canvas.paste',
      args: {
        nodes: [
          {
            key: name,
            type: IMAGE,
            position: { x: 0, y: 0 },
            params: { name, recipe: null, results: [{ asset, width: 1, height: 1 }], current: 0, size: 100, steps: [], outputs: {} },
          },
        ],
        edges: [],
      },
    },
    undefined,
  )
  if (!pasted.ok) throw new Error(pasted.message)
  return { id: (pasted.result as { ids: string[] }).ids[0]!, asset }
}

/** Has the page of the person `account` show the film with `film` open in it. */
const open = (film: ClientView['film'], account = 'owner') =>
  views.report(account, { viewport: { x: 0, y: 0, width: 1, height: 1, zoom: 1 }, selection: [], focused: true, film })

const read = () => readFilm(session.bus.document.nodes).film
const first = () => read().episodes[0]!

function save(change: (film: Film) => Film) {
  const film = read()
  const args = filmEdit(film, change(film), session.bus.document.nodes, 1)
  const saved = session.execute({ command: 'film.save', args }, undefined)
  if (!saved.ok) throw new Error(saved.message)
}
const saveFirst = (change: Partial<Episode>) => save((film) => replaceEpisode(film, { ...film.episodes[0]!, ...change }))
const saveStory = (story: StoryDraft) => saveFirst({ story })

const proposal = () => ({
  episodeId: 'episode-1',
  scene: 'Harbor',
  title: 'Lamp goes out',
  source,
  anchor: range,
  shots: [
    {
      id: 'proposal-shot',
      number: '',
      action: 'Hold on Mina as the lamp dies.',
      source,
      people: 'Mina',
      scene: 'Pier',
      sound: 'Wind',
      duration: '',
      references: '',
      imageIds: [],
    },
  ],
  notes: 'Check the lamp state in the following scene.',
})

const assign = () => saveFirst({ storyRequest: { id: 'req', agentId: 'agent-1', anchor: range, source, scene: live.title } })

describe('story MCP tools', () => {
  it('shows only the assigned agent the pending range until the original passage changes', async () => {
    assign()
    const [episode] = await listed()
    expect(episode?.request).toEqual({ id: 'req', anchor: range })
    expect(JSON.stringify(episode)).not.toContain(source)
    expect((await listed('other'))[0]).not.toHaveProperty('request')
    saveStory({ ...live, script: 'Edited ' + live.script })
    expect((await listed())[0]).not.toHaveProperty('request')
    expect((await call('suggest_storyboard', { ...proposal(), requestId: 'req' })).isError).toBe(true)
  })

  it('accepts one matching reply and consumes its request in the same edit as the proposed shots', async () => {
    assign()
    const reply = { ...proposal(), requestId: 'req' }
    expect((await call('suggest_storyboard', reply, 'edit', 'other')).isError).toBe(true)
    expect((await call('suggest_storyboard', { ...reply, shots: [] })).isError).toBe(true)
    expect((await call('suggest_storyboard', { ...reply, source: script, anchor: { start: 0, end: script.length } })).isError).toBe(true)
    const before = session.bus.rev
    expect((await call('suggest_storyboard', reply)).isError).toBeUndefined()
    expect(session.bus.rev).toBe(before + 1)
    expect((await call('suggest_storyboard', reply)).isError).toBe(true)
    const episode = first()
    expect(episode.storyRequest).toBeUndefined()
    expect(episode.suggestions).toHaveLength(1)
    expect(episode.suggestions?.[0]?.requestId).toEqual('req')
    expect(episode.story).toEqual(live)
  })

  it('returns complete JSON for a large selected shot and refuses to mix revisions across pages', async () => {
    const action = 'The "lantern" goes out.\n'.repeat(600)
    saveStory({ ...live, shots: [{ ...live.shots[0]!, action }] })
    const selected = { episodeId: 'episode-1', scene: live.title, anchor: range }
    const first = JSON.parse((await call('read_story', selected)).text)
    let text = first.chunk
    let page = first
    while (page.nextOffset) {
      page = JSON.parse((await call('read_story', { ...selected, rev: first.rev, offset: page.nextOffset })).text)
      text += page.chunk
    }
    expect(JSON.parse(text).shots[0].action).toBe(action)
    saveStory(live)
    expect((await call('read_story', { ...selected, rev: first.rev, offset: first.nextOffset })).isError).toBe(true)
  })

  it('tells how long each shot of the range is, its lines included', async () => {
    saveStory({ ...live, shots: [{ ...live.shots[0]!, sound: 'Mina：灯灭了，谁在那边？快把门关上。' }] })
    const { text } = await call('read_story', { episodeId: 'episode-1', scene: live.title, anchor: range }, 'read')
    expect(JSON.parse(text).shots).toEqual([expect.objectContaining({ length_s: 4.5 })])
  })

  it('takes the shots it has read back as they are, holding none to a length the agent says', async () => {
    saveStory({ ...live, shots: [{ ...live.shots[0]!, duration: '4s', held: true }] })
    const { text } = await call('read_story', { episodeId: 'episode-1', scene: live.title, anchor: range }, 'read')
    const { shots } = JSON.parse(text)
    expect(shots).toEqual([expect.objectContaining({ duration: '4s', held: true, length_s: 4 })])
    expect((await call('suggest_storyboard', { ...proposal(), shots })).isError).toBeUndefined()
    expect(first().suggestions?.[0]?.shots).toEqual([{ ...live.shots[0], imageIds: [], duration: '4s' }])
  })

  it('offers the story tools only through MCP, with an explicit episode, scene and source range for source text', () => {
    expect(registry.list('builtin').map((tool) => tool.name)).not.toContain('read_story')
    const tools = registry.list('mcp')
    expect(tools.map((tool) => tool.name)).toEqual(['read_story', 'suggest_storyboard'])
    expect(registry.schema(tools[0]!).required).toBeUndefined()
  })

  it('lists the episode open at the page in use and its length, or with no page open every episode, and takes a proposal for any', async () => {
    const harbor = { episodeId: 'episode-1', episode: '第 1 集', scene: 'Harbor', scriptLength: script.length }
    const pier = { episodeId: 'two', episode: 'Pier', scene: 'Pier', scriptLength: source.length }
    save((film) => ({
      ...film,
      episodes: [...film.episodes, { ...emptyEpisode('two', 'Pier'), story: { title: '', script: source, shots: [] } }],
    }))
    expect(await listed()).toEqual([{ ...harbor, open: true }])
    open({ episode: 'two', cuts: {} })
    expect(await listed()).toEqual([{ ...pier, open: true }])
    views.forget('owner')
    expect(await listed()).toEqual([harbor, pier])
    const anchor = { start: 0, end: source.length }
    expect((await call('suggest_storyboard', { ...proposal(), episodeId: 'two', scene: 'Pier', anchor })).isError).toBeUndefined()
    expect(read().episodes.map((episode) => episode.suggestions?.length)).toEqual([undefined, 1])
  })

  it('lists what its own person has open, whoever used a page last, and always the episodes with a request for it', async () => {
    const anchor = { start: 0, end: source.length }
    const pier = {
      ...emptyEpisode('three', 'Pier'),
      story: { title: '', script: source, shots: [] },
      storyRequest: { id: 'req', agentId: 'agent-1', anchor, source, scene: 'Pier' },
    }
    save((film) => ({ ...film, episodes: [...film.episodes, emptyEpisode('two', 'Beach'), pier] }))
    open({ episode: 'two', cuts: {} }, 'bob')
    open({ cuts: {} })
    const shown = async (agent: string, account: string) =>
      (await listed(agent, account)).map(({ episodeId, open, request }) => [episodeId, open, request])
    const request = { id: 'req', anchor }
    expect(await shown('agent-1', 'bob')).toEqual([
      ['two', true, undefined],
      ['three', undefined, request],
    ])
    expect(await shown('agent-1', 'owner')).toEqual([
      ['episode-1', true, undefined],
      ['three', undefined, request],
    ])
    expect(await shown('other', 'bob')).toEqual([['two', true, undefined]])
  })

  it('reads only the selected source and fully-contained current shots with their scoped references', async () => {
    const lamp = await reference('lamp')
    const unrelated = await reference('unrelated')
    saveStory({
      ...live,
      shots: [
        { ...live.shots[0]!, imageIds: [lamp.id, 'missing-picture'] },
        {
          ...live.shots[1]!,
          id: 'crosses-selection',
          source: `${source}\nMina listens.`,
          anchor: { start, end: script.length },
          imageIds: [unrelated.id],
        },
        { ...live.shots[0]!, id: 'stale-source', source: 'A gust had stopped.', imageIds: [unrelated.id] },
      ],
    })

    const result = await call('read_story', { episodeId: 'episode-1', scene: 'Harbor', anchor: range }, 'read')
    expect(result.isError).toBeUndefined()
    expect(JSON.parse(result.text)).toEqual(
      expect.objectContaining({
        source,
        references: [lamp.id],
        referenceAssets: { [lamp.id]: lamp.asset },
        shots: [expect.objectContaining({ id: 'shot-1', source, imageIds: [lamp.id] })],
      }),
    )
    expect(result.text).not.toContain('Mina listens.')
  })

  it('shares only the pinned picture version of a setting in the selected shots', async () => {
    const lamp = await reference('lamp')
    const old = {
      id: 'old',
      created: 1,
      notes: 'Glass',
      avoid: '',
      variant: '',
      references: [{ asset: lamp.asset, kind: 'image' as const, name: 'Lighthouse' }],
    }
    const redesign = { ...old, id: 'new', notes: 'Unreleased redesign', references: [] }
    save((film) => ({
      ...film,
      entities: [
        { id: 'prop', name: 'Lamp', kind: 'prop', current: 'new', revisions: [old, redesign] },
        { id: 'place', name: 'Private scene', kind: 'place', current: 'old', revisions: [old] },
      ],
    }))
    saveFirst({
      shots: [
        { id: 'shot-1', references: [{ entityId: 'prop', revisionId: 'old' }] },
        { id: 'shot-2', references: [{ entityId: 'place', revisionId: 'old' }] },
      ],
    })
    const { text } = await call('read_story', { episodeId: 'episode-1', scene: 'Harbor', anchor: range }, 'read')
    expect(JSON.parse(text)).toMatchObject({
      settings: [{ shotId: 'shot-1', name: 'Lamp', version: 'old', notes: 'Glass', pictures: [lamp.asset] }],
      references: [],
    })
    expect(text).not.toContain('Unreleased redesign')
    expect(text).not.toContain('Private scene')
    expect(text).not.toContain('onCard')
  })

  it.each([
    ['how many of its pictures go along', {}, { picturesSent: 0, notSent: 'unsupported' }],
    ['that it was taken off', { castOut: ['prop'] }, 'taken off'],
  ])('tells of a setting on the card of its shot %s', async (_, own, onCard) => {
    const lamp = await reference('lamp')
    const references = [{ asset: lamp.asset, kind: 'image' as const, name: 'Lamp' }]
    const revision = { id: 'v1', created: 1, notes: '', avoid: '', variant: '', references }
    save((film) => ({ ...film, entities: [{ id: 'prop', name: 'Lamp', kind: 'prop', current: 'v1', revisions: [revision] }] }))
    saveFirst({ shots: [{ id: 'shot-1', references: [{ entityId: 'prop', revisionId: 'v1' }] }] })
    const recipe = defaultRecipe({ model: 'plain', tier: 'high', width: 64, height: 64, count: 1 }, catalog)
    const params = { name: 'Card', shotId: 'shot-1', recipe, results: [], current: 0, size: 256, steps: [], outputs: {}, ...own }
    const node = { key: 'card', type: IMAGE, position: { x: 0, y: 0 }, params }
    const pasted = session.execute({ command: 'canvas.paste', args: { nodes: [node], edges: [] } }, undefined)
    if (!pasted.ok) throw new Error(pasted.message)
    const { text } = await call('read_story', { episodeId: 'episode-1', scene: 'Harbor', anchor: range }, 'read')
    expect(JSON.parse(text)).toMatchObject({ settings: [{ name: 'Lamp', onCard }] })
  })

  it('retains a simultaneous writer edit while checking a proposed shot reference', async () => {
    const lamp = await reference('lamp')
    saveStory({ ...live, shots: [{ ...live.shots[0]!, imageIds: [lamp.id] }] })
    const readPath = session.project.assetPath.bind(session.project)
    vi.spyOn(session.project, 'assetPath').mockImplementationOnce((asset) => {
      saveStory({ ...live, title: 'Harbor at dawn' })
      return readPath(asset)
    })
    const result = await call('suggest_storyboard', proposal())
    expect(result.isError).toBe(true)
    expect(first().story.title).toBe('Harbor at dawn')
    expect(first().suggestions).toBeUndefined()
  })

  it('does not let a view-only agent submit a proposal', async () => {
    const result = await call('suggest_storyboard', proposal(), 'read')
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('edits the project') })
    expect(first().suggestions).toBeUndefined()
  })

  it('refuses stale source text without changing the live story or film', async () => {
    const result = await call('suggest_storyboard', { ...proposal(), source: 'A draft the writer removed.' })
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('source text changed') })
    expect(first().story).toEqual(live)
    expect(first().suggestions).toBeUndefined()
  })

  it('refuses a stale scene identity, out-of-range source and unscoped picture references', async () => {
    const lamp = await reference('lamp')
    const unrelated = await reference('unrelated')
    saveStory({ ...live, shots: [{ ...live.shots[0]!, imageIds: [lamp.id] }, live.shots[1]!] })

    const wrongScene = await call('suggest_storyboard', { ...proposal(), scene: 'Elsewhere' })
    expect(wrongScene).toMatchObject({ isError: true, text: expect.stringContaining('scene changed') })

    const outOfRange = await call('suggest_storyboard', {
      ...proposal(),
      shots: [{ ...proposal().shots[0]!, source: 'Mina listens.', imageIds: [] }],
    })
    expect(outOfRange).toMatchObject({ isError: true, text: expect.stringContaining('inside the selected source range') })

    const unscopedReference = await call('suggest_storyboard', {
      ...proposal(),
      shots: [{ ...proposal().shots[0]!, imageIds: [unrelated.id] }],
    })
    expect(unscopedReference).toMatchObject({ isError: true, text: expect.stringContaining('outside the selected source range') })

    const scopedReference = await call('suggest_storyboard', {
      ...proposal(),
      shots: [{ ...proposal().shots[0]!, imageIds: [lamp.id] }],
    })
    expect(scopedReference.isError).toBeUndefined()
  })

  it('saves an attributed proposal through film.save with the current revision, without applying its shots', async () => {
    const execute = vi.spyOn(session.bus, 'execute')
    const result = await call('suggest_storyboard', proposal())
    expect(result).toMatchObject({ text: expect.stringContaining('suggestion-1') })
    expect(first().suggestions).toEqual([
      expect.objectContaining({ id: 'suggestion-1', created: 10, by: 'external:agent-1', source, shots: proposal().shots }),
    ])
    expect(first().story).toEqual(live)
    expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({ command: 'film.save', baseRev: expect.any(Number) }))
  })
})
