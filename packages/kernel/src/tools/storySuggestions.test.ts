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
import { emptyFilm, filmSchema } from '../shared/film'
import { IMAGE } from '../shared/image'
import { FILM } from '../shared/nodeTypes'
import { STORY, storySchema, type StoryDraft } from '../shared/story'
import { Dispatcher, Plans } from './dispatcher'
import { ToolRegistry } from './registry'
import { registerStoryTools } from './storySuggestions'

const unused = () => {
  throw new Error('not used')
}

const backends: SessionBackends = {
  runner: () => ({ generate: unused }),
  check: unused,
  priced: () => false,
  blocked: () => null,
  offering: () => ({ models: [], backends: [] }),
  laneOf: () => LOCAL_LANE,
  steps: { check: unused, run: unused, contribution: unused, settingsProblem: () => null },
  task: unused,
  checkTask: unused,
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
let registry: ToolRegistry
let dispatcher: Dispatcher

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
      error: unused,
    },
    (() => `id-${nextId++}`) as never,
    await KeptRuns.open(join(dir, 'runs.json'), unused),
    new Grants(),
    new NodeTypes([]),
    await Ledger.open(join(dir, 'agent', 'ledger.jsonl'), unused),
  )
  const saved = session.execute({ command: 'film.save', args: { film: emptyFilm(), story: live } }, undefined)
  if (!saved.ok) throw new Error(saved.message)
  registry = new ToolRegistry()
  registerStoryTools(registry, { newId: (() => 'suggestion-1') as never, now: () => 10 })
  dispatcher = new Dispatcher({
    registry,
    session: () => session,
    grants: new Grants(),
    plans: new Plans(),
    spend: { run: unused },
    ask: unused,
    error: unused,
    newId: unused,
  })
})

afterEach(async () => {
  await session.close()
  await rm(dir, { recursive: true, force: true })
})

async function call(name: string, args: unknown, tier: 'read' | 'edit' = 'edit', agent = 'agent-1') {
  return dispatcher.call(
    name,
    args,
    { actor: `external:${agent}` as Actor, turn: 'turn-1', signal: new AbortController().signal, progress: () => undefined },
    { audience: 'mcp', tier },
  )
}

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

function saveStory(story: StoryDraft) {
  const film = filmSchema.parse(session.bus.document.nodes[FILM]?.params)
  const saved = session.execute({ command: 'film.save', args: { film, story } }, undefined)
  if (!saved.ok) throw new Error(saved.message)
}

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

function assign() {
  const film = emptyFilm()
  film.episodes[0]!.storyRequest = { id: 'req', agentId: 'agent-1', anchor: range, source, scene: live.title }
  const saved = session.execute({ command: 'film.save', args: { film } }, undefined)
  if (!saved.ok) throw new Error(saved.message)
}

describe('story MCP tools', () => {
  it('shows only the assigned agent the pending range until the original passage changes', async () => {
    assign()
    const index = await call('read_story', {})
    expect(JSON.parse(index.text).request).toEqual({ id: 'req', anchor: range })
    expect(index.text).not.toContain(source)
    expect(JSON.parse((await call('read_story', {}, 'edit', 'other')).text)).not.toHaveProperty('request')
    saveStory({ ...live, script: 'Edited ' + live.script })
    expect(JSON.parse((await call('read_story', {})).text)).not.toHaveProperty('request')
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
    const episode = filmSchema.parse(session.bus.document.nodes[FILM]?.params).episodes[0]!
    expect(episode.storyRequest).toBeUndefined()
    expect(episode.suggestions).toHaveLength(1)
    expect(episode.suggestions?.[0]?.requestId).toEqual('req')
    expect(storySchema.parse(session.bus.document.nodes[STORY]?.params)).toEqual(live)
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

  it('offers the story tools only through MCP, with an explicit episode, scene and source range for source text', () => {
    expect(registry.list('builtin').map((tool) => tool.name)).not.toContain('read_story')
    const tools = registry.list('mcp')
    expect(tools.map((tool) => tool.name)).toEqual(['read_story', 'suggest_storyboard'])
    expect(registry.schema(tools[0]!).required).toBeUndefined()
  })

  it('lists the open episode and source length before asking for an explicit scene range', async () => {
    const result = await call('read_story', {}, 'read')
    expect(JSON.parse(result.text)).toEqual({ episodeId: 'episode-1', episode: '第 1 集', scene: 'Harbor', scriptLength: script.length })
    expect(result.text).not.toContain(source)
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
    const film = emptyFilm()
    const old = {
      id: 'old',
      created: 1,
      notes: 'Glass',
      avoid: '',
      variant: '',
      references: [{ asset: lamp.asset, kind: 'image' as const, name: 'Lighthouse' }],
    }
    film.entities = [
      {
        id: 'prop',
        name: 'Lamp',
        kind: 'prop',
        current: 'new',
        revisions: [old, { ...old, id: 'new', notes: 'Unreleased redesign', references: [] }],
      },
      { id: 'place', name: 'Private scene', kind: 'place', current: 'old', revisions: [old] },
    ]
    film.episodes[0]!.shots = [
      { id: 'shot-1', references: [{ entityId: 'prop', revisionId: 'old' }] },
      { id: 'shot-2', references: [{ entityId: 'place', revisionId: 'old' }] },
    ]
    const saved = session.execute({ command: 'film.save', args: { film } }, undefined)
    expect(saved.ok).toBe(true)
    const { text } = await call('read_story', { episodeId: 'episode-1', scene: 'Harbor', anchor: range }, 'read')
    expect(JSON.parse(text)).toMatchObject({
      settings: [{ shotId: 'shot-1', name: 'Lamp', version: 'old', notes: 'Glass', pictures: [lamp.asset] }],
      references: [],
    })
    expect(text).not.toContain('Unreleased redesign')
    expect(text).not.toContain('Private scene')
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
    expect(storySchema.parse(session.bus.document.nodes[STORY]?.params).title).toBe('Harbor at dawn')
    expect(filmSchema.parse(session.bus.document.nodes[FILM]?.params).episodes[0]?.suggestions).toBeUndefined()
  })

  it('does not let a view-only agent submit a proposal', async () => {
    const result = await call('suggest_storyboard', proposal(), 'read')
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('edits the project') })
    expect(filmSchema.parse(session.bus.document.nodes[FILM]?.params).episodes[0]?.suggestions).toBeUndefined()
  })

  it('refuses stale source text without changing the live story or film', async () => {
    const result = await call('suggest_storyboard', { ...proposal(), source: 'A draft the writer removed.' })
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('source text changed') })
    expect(storySchema.parse(session.bus.document.nodes[STORY]?.params)).toEqual(live)
    expect(filmSchema.parse(session.bus.document.nodes[FILM]?.params).episodes[0]?.suggestions).toBeUndefined()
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
    const film = filmSchema.parse(session.bus.document.nodes[FILM]?.params)
    expect(film.episodes[0]?.suggestions).toEqual([
      expect.objectContaining({ id: 'suggestion-1', created: 10, by: 'external:agent-1', source, shots: proposal().shots }),
    ])
    expect(storySchema.parse(session.bus.document.nodes[STORY]?.params)).toEqual(live)
    expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({ command: 'film.save', baseRev: expect.any(Number) }))
  })
})
