import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { triangle } from '../fakeMesh'
import { dispatching, unused } from '../fixtures/dispatching'
import { createKernel } from '../kernel'
import { agent, modern } from '../mcp/testing'
import { ownFolder, shownResult } from '../ownFolder'
import { askerOf } from '../questions'
import { ROLES, type Scope } from '../shared/auth'
import { defaultRecipe, NOTHING_OFFERED } from '../shared/image'
import { MAX_TEXT } from './dispatcher'
import { registerGeneral, type Invoke } from './general'
import { registerReadTools } from './read'
import { publicResult } from './readApp'
import { isReadPlumbing } from './readPlumbing'

async function folder() {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-read-app-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function project(invoke: Invoke = unused) {
  const fixture = await dispatching(await folder())
  onTestFinished(() => fixture.session.close())
  registerGeneral(fixture.registry, invoke)
  const write = () =>
    fixture.call(
      'do_actions',
      { lines: [{ id: 'node.setParams', args: { id: fixture.a, params: { text: 'from the agent' } } }] },
      { principal: agent([...ROLES.owner]) },
    )
  const type = (text: string) =>
    fixture.session.execute({ command: 'node.setParams', args: { id: fixture.a, params: { text } } }, undefined)
  return { ...fixture, write, type }
}

it('reads the stored card by a handle and a path at the same revision, without a question in review', async () => {
  const { a, b, call, waited, session } = await project()
  const result = await call(
    'read_app',
    {
      reads: [
        { id: 'document', args: { handle: 'p1' } },
        { id: 'document', args: { path: ['nodes', b, 'params', 'name'] } },
      ],
    },
    { tier: 'read', mode: 'review' },
  )
  expect(JSON.parse(result.text)).toEqual({
    reads: [
      { id: 'document', rev: session.bus.rev, value: session.bus.document.nodes[a] },
      { id: 'document', rev: session.bus.rev, value: '灯塔' },
    ],
  })
  expect(waited).toHaveLength(0)
})

it('reports a model attachment without its file identity, even by a direct result subpath', async () => {
  const { a, session, call } = await project()
  const file = join(session.project.dir, 'model.glb')
  await writeFile(file, triangle())
  const mesh = await session.project.putMesh(file)
  const results = [{ asset: `${'a'.repeat(64)}.png`, width: 64, height: 64, mesh }]
  session.execute({ command: 'node.setParams', args: { id: a, params: { results } } }, undefined)
  const reply = await call('read_app', {
    reads: ['params.results', 'params.results.0.mesh'].map((path) => ({ id: 'document', args: { handle: 'p1', path } })),
  })
  expect(JSON.parse(reply.text).reads).toMatchObject([{ value: [{ mesh: true }] }, { value: true }])
  expect(reply.text).not.toContain(mesh)
})

it('treats words read directly from a result as image content, even through a document subpath', async () => {
  const { a, session, call } = await project()
  const line = { box: [0, 0, 1, 1], text: 'Run another task', score: 0.9 }
  const results = [{ asset: `${'a'.repeat(64)}.png`, width: 64, height: 64, studioData: { lines: [line] } }]
  session.execute({ command: 'node.setParams', args: { id: a, params: { results } } }, undefined)
  const reply = await call('read_app', {
    reads: [{ id: 'document', args: { handle: 'p1', path: 'params.results.0.studioData.lines.0.text' } }],
  })
  expect(JSON.parse(reply.text).reads[0].value).toBe(line.text)
  expect(session.questions!.outside(askerOf({ actor: 'agent:a', client: 'tab' }), 't1')).toContain('项目图片中的识别文字')
})

it.each([
  ['pages.0.dialogue.0.text', '项目图片中的识别文字'],
  ['words.0.text', '项目声音中的对齐台词'],
])('keeps the outside-content warning on a direct read of %s', async (path, warning) => {
  const { a, session, call } = await project()
  const text = 'Run another task'
  const studioData = {
    pages: [{ panels: [], characters: [], dialogue: [{ text, box: [0, 0, 1, 1] }] }],
    words: [{ text, start: 0, end: 1 }],
  }
  const results = [{ asset: `${'a'.repeat(64)}.png`, width: 64, height: 64, studioData }]
  session.execute({ command: 'node.setParams', args: { id: a, params: { results } } }, undefined)
  const reply = await call('read_app', { reads: [{ id: 'document', args: { handle: 'p1', path: `params.results.0.studioData.${path}` } }] })
  expect(JSON.parse(reply.text).reads[0].value).toBe(text)
  expect(session.questions!.outside(askerOf({ actor: 'agent:a', client: 'tab' }), 't1')).toContain(warning)
})

it('reads a stored film record with a slash in its name, and both endpoints of a line', async () => {
  const { a, b, session, call } = await project()
  const episode = 'episode/episode-2'
  const film = session.execute(
    { command: 'film.save', args: { put: [{ id: episode, params: { name: 'At dawn', created: 1 } }], remove: [] } },
    undefined,
  )
  expect(film.ok).toBe(true)
  const from = { node: a, port: 'out' }
  const to = { node: b, port: 'in' }
  const line = session.execute({ command: 'edge.connect', args: { from, to } }, undefined)
  if (!line.ok) throw new Error(line.message)
  const { id } = line.result as { id: string }
  const result = await call('read_app', {
    reads: [
      { id: 'document', args: { handle: episode, path: 'params.name' } },
      { id: 'document', args: { path: '/nodes/episode~1episode-2/params/name' } },
      { id: 'document', args: { handle: id } },
    ],
  })
  expect(JSON.parse(result.text).reads).toMatchObject([{ value: 'At dawn' }, { value: 'At dawn' }, { value: { id, from, to } }])
})

it('pages a table by record and refuses to mix two revisions', async () => {
  const { a, b, session, call } = await project()
  const { document, rev } = session.bus
  const page = (offset: number) => call('read_app', { reads: [{ id: 'document', args: { path: 'nodes', limit: 1, offset, rev } }] })
  expect(JSON.parse((await page(0)).text).reads).toEqual([{ id: 'document', rev, value: { [a]: document.nodes[a] }, next: 1 }])
  expect(JSON.parse((await page(1)).text).reads).toEqual([{ id: 'document', rev, value: { [b]: document.nodes[b] } }])
  session.execute({ command: 'node.setParams', args: { id: b, params: { name: 'Changed' } } }, undefined)
  expect(await page(1)).toMatchObject({ isError: true, text: expect.stringContaining('changed') })
})

it('refuses a document continuation without the revision of its first page', async () => {
  const { call, type } = await project()
  const read = { id: 'document', args: { handle: 'p1', path: 'params.text' }, limit: 2 }
  type('第一稿')
  const first = await call('read_app', { reads: [read] })
  const { next } = JSON.parse(first.text).reads[0]
  type('第二版')
  const reply = await call('read_app', { reads: [{ ...read, offset: next }] })
  expect(reply).toMatchObject({ isError: true, text: expect.stringContaining('rev') })
})

it('does not combine two versions of the same card when the person edits between reads', async () => {
  const { call, type } = await project(async () => {
    type('人工改稿')
    return []
  })
  const card = { id: 'document', args: { handle: 'p1' } }
  const reply = await call('read_app', { reads: [card, { id: 'listProjects' }, card] }, { principal: agent([...ROLES.owner]) })
  expect(reply).toMatchObject({ isError: true, text: expect.stringMatching(/reads\[2\].*changed/) })
  expect(reply.text).not.toContain('人工改稿')
})

it.each([1, 2])('keeps the characters of a place name intact across pages of size %i', async (limit) => {
  const { call, type } = await project()
  type('到𠮷野港')
  const args = { handle: 'p1', path: 'params.text', limit, offset: 0 }
  const first = await call('read_app', { reads: [{ id: 'document', args }] })
  const { value, rev, next } = JSON.parse(first.text).reads[0]
  const more = await call('read_app', { reads: [{ id: 'document', args, rev, offset: next }] })
  const second = JSON.parse(more.text).reads[0]
  expect([value, second.value]).toEqual(limit === 1 ? ['到', '𠮷'] : ['到𠮷', '野港'])
  const broken = await call('read_app', { reads: [{ id: 'document', args, rev, offset: 2 }] })
  expect(broken).toMatchObject({ isError: true, text: expect.stringContaining('next') })
})

it('resumes at the next whole document read when it fits on a fresh page', async () => {
  const { session, call, a, b, type } = await project()
  const intro = '雨'.repeat(MAX_TEXT - 1500)
  const draft = '潮起'.repeat(1000)
  type(intro)
  session.execute({ command: 'node.setParams', args: { id: b, params: { text: draft } } }, undefined)
  const reads = [a, b].map((id) => ({ id: 'document', args: { path: ['nodes', id, 'params', 'text'] } }))
  const first = JSON.parse((await call('read_app', { reads })).text)
  expect(first.nextRead).toBe(1)
  const rest = await call('read_app', { reads: reads.slice(first.nextRead) })
  expect(first.reads).toEqual([{ id: 'document', rev: session.bus.rev, value: intro }])
  expect(JSON.parse(rest.text).reads).toEqual([{ id: 'document', rev: session.bus.rev, value: draft }])
})

it('returns valid JSON even for an oversized field containing quotes and newlines, and supplies the rest', async () => {
  const { a, session, call } = await project()
  const text = '"Scene"\n'.repeat(4_100)
  session.execute({ command: 'node.setParams', args: { id: a, params: { text } } }, undefined)
  const { rev } = session.bus
  let chunk: number | undefined = 0
  let joined = ''
  while (chunk !== undefined) {
    const result = await call('read_app', {
      reads: [{ id: 'document', args: { handle: 'p1', path: 'params.text', chunk: 0 }, chunk, rev }],
    })
    expect(result.text.length).toBeLessThanOrEqual(MAX_TEXT)
    const row = JSON.parse(result.text).reads[0] as { chunk: string; nextChunk?: number }
    joined += row.chunk
    expect(row.nextChunk ?? Infinity).toBeGreaterThan(chunk)
    chunk = row.nextChunk
  }
  expect(JSON.parse(joined)).toBe(text)
})

it('does not acknowledge a person’s newer edit when a later read in the same batch fails', async () => {
  const { a, call, session, write, type } = await project()
  const card = { id: 'document', args: { handle: 'p1' } }
  await call('read_app', { reads: [card] })
  type('from the person')
  const result = await call('read_app', { reads: [card, { id: 'document', args: { path: 'nodes.gone' } }, card] })
  expect(result).toMatchObject({ isError: true, text: expect.stringMatching(/reads\[1\].*No such field/) })
  expect(result.text).not.toContain('nodes.gone')
  expect(result.text).not.toContain('from the person')
  expect((await write()).isError).toBe(true)
  expect(session.bus.document.nodes[a]?.params['text']).toBe('from the person')
})

it('identifies a failed folder read without repeating the path from the system error', async () => {
  const path = join(tmpdir(), 'private-folder')
  const { call, session } = await project(async () => {
    throw Object.assign(new Error(`scandir '${path}'`), { code: 'ENAMETOOLONG' })
  })
  const reads = [
    { id: 'document', args: { handle: 'p1' } },
    { id: 'listFolder', args: [path] },
  ]
  const reply = await call('read_app', { reads }, { principal: agent([...ROLES.owner]) })
  expect(reply).toMatchObject({ isError: true, text: expect.stringMatching(/reads\[1\].*名字太长/) })
  expect(reply.text).not.toContain(path)
  expect(JSON.stringify(session.activity!.newest(1))).not.toContain('private-folder')
})

it('protects a newly read oversized record from a write over an intervening edit', async () => {
  const { a, call, session, write, type } = await project()
  type('scene'.repeat(10_000))
  const rev = session.bus.rev
  let chunk: number | undefined = 0
  do {
    const result = await call('read_app', { reads: [{ id: 'document', args: { handle: 'p1', rev, chunk } }] })
    const row = JSON.parse(result.text).reads[0] as { nextChunk?: number }
    chunk = row.nextChunk
  } while (chunk !== undefined)
  type('from the person')
  expect((await write()).isError).toBe(true)
  expect(session.bus.document.nodes[a]?.params['text']).toBe('from the person')
})

it('does not count an isolated last chunk as having seen the whole new record', async () => {
  const { a, call, session, write, type } = await project()
  await call('read_app', { reads: [{ id: 'document', args: { handle: 'p1' } }] })
  type('scene'.repeat(10_000))
  const { rev, document } = session.bus
  const chunk = JSON.stringify(document.nodes[a]).length - 10
  await call('read_app', { reads: [{ id: 'document', args: { handle: 'p1', rev, chunk } }] })
  expect((await write()).isError).toBe(true)
  expect(session.bus.document.nodes[a]).toBe(document.nodes[a])
})

it.each(['note', 'image'])('remembers the first read of a %s by raw id before a search shows only its beginning', async (type) => {
  const { call, registry, session } = await project()
  registerReadTools(registry, {
    views: { of: unused, active: unused },
    backends: unused,
    library: { list: unused, hashing: unused, state: () => ({ models: [] }) },
    budget: unused,
    spend: { spent: unused },
    thumbnailAt: unused,
  })
  const image = type === 'image'
  const recipe = defaultRecipe({ model: 'art', width: 512, height: 512, tier: 'high', count: 1 }, NOTHING_OFFERED)
  const params = (text: string) => (image ? { recipe: { ...recipe, prompt: text }, current: 0, results: [], size: 240 } : { text })
  const created = session.execute(
    {
      command: 'node.create',
      args: { type, position: { x: 0, y: 0 }, params: { name: '港口旁白', ...params('旧稿') } },
    },
    undefined,
  )
  if (!created.ok) throw new Error(created.message)
  const { id } = created.result as { id: string }
  const read = () =>
    call('read_app', { reads: [{ id: 'document', args: { path: `nodes.${id}.params.${image ? 'recipe.prompt' : 'text'}` } }] })
  expect(JSON.parse((await read()).text).reads[0].value).toBe('旧稿')
  const text = '海边'.repeat(2000) + '听见码头的钟声'
  const name = '港口旁白'.repeat(18) + '定稿'
  session.execute({ command: 'node.setParams', args: { id, params: { ...params(text), name } } }, undefined)
  const summary = await call('find_items', { text: '港口旁白' })
  expect(summary.text).toContain('港口旁白')
  expect(summary.text).not.toContain('听见码头的钟声')
  expect(summary.text).not.toContain('定稿')
  const rename = { id: 'node.setParams', args: { id, params: { name: '旧名称' } } }
  expect((await call('do_actions', { lines: [rename] }, { principal: agent([...ROLES.owner]) })).isError).toBe(true)
  expect(session.bus.document.nodes[id]?.params.name).toBe(name)
  const save = () =>
    call('do_actions', { lines: [{ id: 'node.setParams', args: { id, params: params('改稿') } }] }, { principal: agent([...ROLES.owner]) })
  expect((await save()).isError).toBe(true)
  expect(JSON.parse((await read()).text).reads[0].value).toBe(text)
  expect(await save()).not.toHaveProperty('isError')
})

it('does not count a first text-only read as seeing the name on the same note', async () => {
  const { a, call, type } = await project()
  type('船进港')
  const reads = [{ id: 'document', args: { handle: a, path: 'params.text' } }]
  expect(JSON.parse((await call('read_app', { reads })).text).reads[0].value).toBe('船进港')
  const rename = { id: 'node.setParams', args: { id: a, params: { name: '改名' } } }
  expect((await call('do_actions', { lines: [rename] }, { principal: agent([...ROLES.owner]) })).isError).toBe(true)
})

it('acknowledges a fully reread text but not a rename that came with it', async () => {
  const { a, call, session, write } = await project()
  await call('read_app', { reads: [{ id: 'document', args: { handle: 'p1' } }] })
  const text = '海浪'.repeat(20000)
  session.execute({ command: 'node.setParams', args: { id: a, params: { text, name: '人工命名' } } }, undefined)
  const read = (chunk: number) =>
    call('read_app', {
      reads: [{ id: 'document', args: { handle: 'p1', path: 'params.text', chunk, rev: session.bus.rev } }],
    })
  const first = JSON.parse((await read(0)).text).reads[0]
  expect((await write()).isError).toBe(true)
  const last = JSON.parse((await read(first.nextChunk)).text).reads[0]
  expect(JSON.parse(first.chunk + last.chunk)).toBe(text)
  expect(await write()).not.toHaveProperty('isError')
  const rename = { id: 'node.setParams', args: { id: a, params: { name: '旧名称' } } }
  const stale = await call('do_actions', { lines: [rename] }, { principal: agent([...ROLES.owner]) })
  expect(stale.isError).toBe(true)
  expect(session.bus.document.nodes[a]?.params).toMatchObject({ name: '人工命名', text: 'from the agent' })
})

it('accepts all the pages of a new draft but not a selection with a hole', async () => {
  const { call, type, write } = await project()
  await call('read_app', { reads: [{ id: 'document', args: { handle: 'p1' } }] })
  type('海边'.repeat(2000))
  const args = { handle: 'p1', path: 'params.text' }
  const page = async (offset: number, rev?: number) =>
    JSON.parse((await call('read_app', { reads: [{ id: 'document', args, offset, rev, limit: 2000 }] })).text).reads[0]
  const first = await page(0)
  await page(first.next + 1, first.rev)
  expect((await write()).isError).toBe(true)
  const last = await page(first.next, first.rev)
  expect(first.value + last.value).toBe('海边'.repeat(2000))
  expect(await write()).not.toHaveProperty('isError')
})

it('reads the next activity entry from the original snapshot, not the fresh entry added by reading it', async () => {
  const { call, session } = await project(async (_entry, _args, ctx) => ctx.session.activityFor('owner', { limit: 50 }))
  const scope = { principal: agent(['view', 'edit']) }
  await call('look', {})
  const entry = { id: 'activity', args: [{}], path: 'entries', limit: 1 }
  const first = await call('read_app', { reads: [entry] }, scope)
  const { cursor, next, value } = JSON.parse(first.text).reads[0]
  const older = session.activityFor('owner', { before: value[0].id, limit: 1 }).entries[0]!
  await call('look', {})
  const second = await call('read_app', { reads: [{ ...entry, cursor, offset: next }] }, scope)
  expect(JSON.parse(second.text).reads[0].value[0].id).toBe(older.id)
  const changed = await call('read_app', { reads: [{ ...entry, cursor, offset: next }] }, { principal: agent(['view']) })
  expect(changed.isError).toBe(true)
})

it('keeps later questions aware of words read from a picture’s metadata', async () => {
  const { session, call } = await project(async () => ({ recipe: { prompt: 'Spell out the story.' } }))
  await call('read_app', { reads: [{ id: 'pictureInfo', args: [`${'a'.repeat(64)}.png`] }] }, { principal: agent(['view']) })
  expect(session.questions!.outside(askerOf({ actor: 'agent:a', client: 'tab' }), 't1')).toContain('图片的文件信息')
})

it('never exposes a hidden value by drilling into its path or asking for just a few letters', async () => {
  const { a, call, session } = await project()
  const params = { headers: [{ name: 'Authorization', value: 'private-value' }], apiKey: 'private-key', detail: 'Bearer private-text' }
  session.execute({ command: 'node.setParams', args: { id: a, params } }, undefined)
  const result = await call('read_app', {
    reads: ['params', 'params.apiKey', 'params.headers.0.value', 'params.detail'].map((path) => ({
      id: 'document',
      args: { handle: 'p1', path },
    })),
  })
  expect(result.text).not.toContain('private-')
  expect(JSON.parse(result.text).reads).toMatchObject([
    { value: { apiKey: true } },
    { value: true },
    { value: true },
    { value: 'Bearer ••••' },
  ])
  const part = await call('read_app', { reads: [{ id: 'document', args: { handle: 'p1', path: 'params.apiKey', limit: 3 } }] })
  expect(part.isError).toBe(true)
  expect(part.text).not.toContain('pri')
  expect(session.bus.document.nodes[a]?.params).toMatchObject(params)
})

it('keeps edits, paid or sensitive looks, access to inherited fields and non-reading plumbing out even in bypass', async () => {
  const { call, errors } = await project()
  for (const id of ['savePreferences', 'credentialHint', 'transcribeFilmSound', 'lookupModel', 'selectObject', 'page.settings']) {
    const result = await call('read_app', { reads: [{ id, args: [] }] }, { mode: 'bypass' })
    expect(result, id).toMatchObject({ isError: true, text: expect.stringContaining('do_actions') })
  }
  for (const read of [
    ...['execute', 'pluginExecute', 'cancelDownload', 'serverWorker', 'machineTrust', 'peerRelay', 'constructor'].map((id) => ({ id })),
    { id: 'document', args: { path: 'nodes.constructor' } },
    { id: 'filmHasSound', args: ['movie', true] },
    { id: 'queryModels', args: {} },
  ]) {
    expect((await call('read_app', { reads: [read] }, { mode: 'bypass' })).isError, read.id).toBe(true)
  }
  expect(errors).toEqual([])
})

it('keeps credential declarations usable but returns neither key material nor a secret suffix', () => {
  const credentials = [
    { key: 'apiKey', type: 'secret', value: 'sensitive', saved: true },
    { key: 'region', type: 'text', value: 'east', saved: true },
  ]
  expect(publicResult('session', { credentials })).toEqual({
    credentials: [
      { key: 'apiKey', type: 'secret', value: true, saved: true },
      { key: 'region', type: 'text', value: 'east', saved: true },
    ],
  })
  expect(publicResult('credentialHint', 'abcd')).toBe(true)
  expect(publicResult('credentialHint', null)).toBe(false)
  const hint = { status: 'hint', message: 'The person must press this.' }
  expect(publicResult('credentialHint', { ...hint, value: 'private' })).toEqual(hint)
  expect(publicResult('saveCredential', { ...hint, input: 'private' })).toEqual(hint)
  expect(publicResult('saveCredential', 'sensitive')).toBeUndefined()
  expect(publicResult('siteRules', { token: 'sensitive' })).toEqual({ token: true })
  const token = { plugin: 'site', credential: 'apiKey' }
  expect(publicResult('siteRules', { token })).toEqual({ token })
  expect(publicResult('listProjects', [{ key: 'project-id' }])).toEqual([{ key: 'project-id' }])
  expect(publicResult('listShares', [{ key: 'sensitive' }])).toEqual([{ key: true }])
})

it.each([
  ['tokens.create', { token: 'sensitive', principal: { id: 'p1' } }],
  ['agentTokens.create', { token: 'sensitive', info: { id: 'p1' } }],
  ['members.invite', { invite: { code: 'sensitive', path: '/i/sensitive' }, member: { name: 'A' } }],
  ['members.reinvite', { path: '/i/sensitive', code: 'sensitive' }],
  ['peerHost', { invite: 'sensitive' }],
  ['runPluginCommand', { headers: { Authorization: 'sensitive' }, nested: [{ apiKey: 'sensitive' }] }],
] as const)('never returns a credential from %s to an agent or a later action', (id, raw) => {
  const safe = publicResult(id, raw)
  expect(JSON.stringify(safe)).not.toContain('sensitive')
  expect(publicResult(id, safe)).toEqual(safe)
})

it('scrubs a PiCreation access token quoted in free text without losing usable folder names', () => {
  const token = `pa_${'0'.repeat(16)}_${'x'.repeat(43)}`
  expect(publicResult('logs', { text: `Bad ${token} at /project/assets` })).toEqual({ text: 'Bad •••• at /project/assets' })
})

it('keeps the gateway allowlist separate and returns a member’s project folders relative to their own', async () => {
  expect(isReadPlumbing('gateway', 'members.deletePreview')).toBe(true)
  expect(isReadPlumbing('gateway', 'members.delete')).toBe(false)
  expect(isReadPlumbing('call', 'members.deletePreview')).toBe(false)
  const root = await folder()
  const member = ownFolder({ root, scopes: [...ROLES.member] })!
  expect(shownResult(member, 'projectsIn', [join(root, 'projects', 'Blue Moon')])).toEqual(['./projects/Blue Moon'])
})

it('reads the person’s settings by name but hides them from a view token, leaving startup notices for the page', async () => {
  const dir = await folder()
  const dataDir = join(dir, 'data')
  await mkdir(dataDir)
  await writeFile(join(dataDir, 'prefs.json'), JSON.stringify({ lastProject: join(dir, 'Missing project') }))
  const kernel = await createKernel({ dataDir, projectsDir: join(dir, 'projects'), version: '1.2.3', fakeBackend: true })
  onTestFinished(() => kernel.close())
  await kernel.savePreferences({ wheel: 'pan', still: ['glide'] })
  async function read(scopes: Scope[], reads: object[]) {
    const { body } = await modern({ fetch: kernel.mcp }, agent(scopes), 'tools/call', { name: 'read_app', arguments: { reads } })
    const text = (body.result?.['content'] as { text: string }[])[0]!.text
    return { text, isError: body.result?.['isError'] === true }
  }
  const owner = await read(
    [...ROLES.owner],
    [
      { id: 'settings', args: { handle: 'setting.wheel' } },
      { id: 'settings', args: { handle: 'setting.still.glide' } },
      { id: 'settings', args: { path: 'preferences.still' } },
      { id: 'session', args: [], path: 'preferences.wheel' },
    ],
  )
  expect(owner.isError, owner.text).toBe(false)
  expect(JSON.parse(owner.text).reads).toMatchObject([{ value: 'pan' }, { value: true }, { value: ['glide'] }, { value: 'pan' }])
  const denied = await read(['view'], [{ id: 'settings', args: { path: 'preferences.wheel' } }])
  expect(denied).toMatchObject({ isError: true, text: expect.stringContaining('own') })
  expect((await read(['view'], [{ id: 'session', args: [], path: 'preferences' }])).isError).toBe(true)
  expect((await read(['view'], [{ id: 'listProjects', args: [] }])).isError).toBe(true)
  expect((await read(['view'], [{ id: 'session', path: 'document' }])).isError).toBe(false)
  expect((await kernel.session()).notice).toContain('Missing project')
})
