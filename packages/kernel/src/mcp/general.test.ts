import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished, vi } from 'vitest'
import { extract } from '../extract'
import { replying } from '../fixtures/decided'
import { serve } from '../http'
import { createKernel } from '../kernel'
import type { Session, Settings } from '../shared/api'
import { ROLES, type Principal } from '../shared/auth'
import { gguf } from '../testing'
import { modern } from './testing'

type Line = { id: string; args: object; as?: string }

/** The test name is the request the person makes. All of the agent's calls go over HTTP. */
async function outside(
  title: string,
  { demo, secret, role = 'owner' }: { demo?: boolean; secret?: string; role?: keyof typeof ROLES } = {},
) {
  vi.stubEnv('PICREATION_FAKE_BACKEND', '1')
  onTestFinished(() => void vi.unstubAllEnvs())
  const dir = await mkdtemp(join(tmpdir(), 'picreation-mcp-general-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const plugins = join(dir, 'plugins')
  if (demo) {
    await mkdir(plugins)
    await symlink(fileURLToPath(new URL('../../../../plugins/fake-backend', import.meta.url)), join(plugins, 'fake-backend'))
  }
  const owner = randomUUID()
  const dataDir = join(dir, 'data')
  const projectsDir = join(dir, 'projects')
  const kernel = await createKernel({
    dataDir,
    projectsDir,
    vaultKey: join(dataDir, 'vault.key'),
    ...(demo && { builtInPlugins: plugins }),
    version: '1.2.3',
    fakeBackend: true,
    token: owner,
  })
  // Cleanup runs in reverse order. Inspect the vault, logs and activity after close has flushed the last writes.
  if (secret) {
    onTestFinished(async () => {
      for (const root of [dataDir, projectsDir]) {
        for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
          if (!entry.isFile()) continue
          const file = join(entry.parentPath, entry.name)
          expect((await readFile(file)).includes(secret), file).toBe(false)
        }
      }
    })
  }
  onTestFinished(() => kernel.close())
  const server = await serve(kernel, { host: '127.0.0.1', port: 0 })
  onTestFinished(() => server.close())
  const base = `http://127.0.0.1:${server.port}`
  const { token, principal } = (await kernel.admin('tokens.create', [
    { name: 'Studio assistant', kind: 'agent', scopes: [...ROLES[role]], ttlMs: null },
  ])) as { token: string; principal: Principal }

  // Reuse the protocol envelope and event-stream reader, but let the HTTP endpoint authenticate the bearer itself.
  const transport = {
    async fetch(request: Request) {
      request.headers.set('authorization', `Bearer ${token}`)
      return fetch(`${base}/mcp`, { method: request.method, headers: request.headers, body: await request.text() })
    },
  }
  async function tool(name: string, args: object) {
    const { status, body, notifications } = await modern(transport, principal, 'tools/call', {
      name,
      arguments: name === 'start_task' ? args : { ...args, task },
    })
    if (secret && JSON.stringify({ body, notifications }).includes(secret.slice(-4))) throw new Error(`${name} exposed the key's suffix`)
    if (status !== 200 || body.error) throw new Error(`${name}: HTTP ${status}, ${body.error?.message ?? 'no MCP result'}`)
    const text = (body.result?.['content'] as { text: string }[] | undefined)?.[0]?.text
    if (!text || body.result?.['isError']) throw new Error(`${name}: ${text ?? 'missing text content'}`)
    return text
  }
  const started = await tool('start_task', { title })
  const task = /\bt\d+\b/.exec(started)?.[0]
  expect(task, started).toBeDefined()

  async function json<T>(name: string, args: object): Promise<T> {
    const text = await tool(name, args)
    try {
      return JSON.parse(text) as T
    } catch (cause) {
      throw new Error(`${name} did not return JSON: ${text.slice(0, 300)}`, { cause })
    }
  }
  async function find(at: string, words: string, wanted: string) {
    const { hits } = await json<{ hits: { id: string }[] }>('find_action', { at, words })
    const hit = hits.find(({ id }) => id === wanted)
    if (!hit) throw new Error(`Looking for ${wanted} with "${words}" in ${at} found: ${hits.map(({ id }) => id).join(', ')}`)
    return hit.id
  }
  async function read(id: string, args: object = [], path?: string) {
    const { reads } = await json<{ reads: { id: string; value: unknown }[] }>('read_app', { reads: [{ id, args, path }] })
    expect(reads, `read_app: ${id}`).toMatchObject([{ id }])
    return reads[0]!.value
  }
  async function act(...lines: Line[]) {
    const answers = await json<{ id: string; status: string; result?: unknown }[]>('do_actions', { lines })
    expect(answers, JSON.stringify(answers)).toMatchObject(lines.map(({ id }) => ({ id, status: 'done' })))
    return answers
  }
  async function complete(id: string, args: object) {
    const [answer] = await act({ id, args })
    expect(answer, id).toMatchObject({ result: { handle: expect.stringMatching(/^r\d+$/) } })
    const { handle } = answer!.result as { handle: string }
    expect(await tool('wait_for_run', { runs: [handle] })).toContain(`${handle} ${id}: done`)
  }
  // A separate owner page, never the agent, sees the hint and approves the question it was actually shown.
  async function page(rpc: string, ...args: unknown[]) {
    const response = await fetch(`${base}/rpc/${rpc}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${owner}` },
      body: JSON.stringify(args),
    })
    const result: unknown = await response.json()
    if (secret && JSON.stringify(result).includes(secret)) throw new Error(`${rpc} exposed the key to the page`)
    expect(response.status, rpc).toBe(200)
    return result
  }
  async function approve() {
    const { questions } = (await page('session')) as Session
    expect(questions).toHaveLength(1)
    const { id, lines } = questions[0]!
    expect(lines).toHaveLength(1)
    await kernel.answerQuestion(id, replying(lines, true))
  }
  return { dir, find, read, act, complete, json, page, approve, finish: (summary: string) => tool('finish_task', { summary }) }
}

it('Switch the mouse wheel between pan and zoom, then put it back', async ({ task }) => {
  const app = await outside(task.name)
  const id = await app.find('settings', 'wheel', 'setting.wheel')
  const wheel = () => app.read('settings', { path: 'preferences.wheel' })
  const before = await wheel()
  expect(['pan', 'zoom']).toContain(before)
  const changed = before === 'pan' ? 'zoom' : 'pan'
  await app.act({ id, args: { wheel: changed } })
  expect(await wheel()).toBe(changed)
  await app.act({ id, args: { wheel: before } })
  expect(await wheel()).toBe(before)
  await app.finish('Tried the other wheel mode and restored the original one.')
})

it('Make new pictures 768 by 512 without changing my other defaults', async ({ task }) => {
  const app = await outside(task.name)
  const id = await app.find('settings', 'save', 'saveSettings')
  const defaults = () => app.read('session', [], 'settings')
  const before = (await defaults()) as Settings
  const size = { width: 768, height: 512 }
  await app.act({ id, args: [size] })
  expect(await defaults()).toEqual({ ...before, ...size })
  await app.finish('Changed only the default picture size to 768 by 512.')
})

it('Choose and verify the default engine with editor access', async ({ task }) => {
  const app = await outside(task.name, { demo: true, role: 'editor' })
  const id = await app.find('settings', '默认引擎', 'runOn')
  // The plugin starts after the kernel and publishes its own catalogue.
  await vi.waitFor(
    async () => {
      expect(await app.read('session', [], 'backend.models')).toContainEqual(
        expect.objectContaining({ id: 'moss-image-base', backend: 'fake' }),
      )
    },
    { timeout: 5_000 },
  )
  await app.act({ id, args: ['moss-image-base', 'fake'] })
  expect(await app.read('session', [], 'backend.runsOn')).toMatchObject({ 'moss-image-base': 'fake' })
  await app.finish('Verified the local demo engine for MOSS-Image Base.')
})

it('Rename this project to Rain Lantern and check the project list', async ({ task }) => {
  const app = await outside(task.name)
  const id = await app.find('projects', 'rename', 'renameProject')
  await app.act({ id, args: ['Rain Lantern'] })
  expect(await app.read('listProjects')).toContainEqual(expect.objectContaining({ name: 'Rain Lantern', open: true }))
  await app.finish('Rain Lantern is the open project in the list.')
})

it('Bring my Grain model into the library and find it by name', async ({ task }) => {
  const app = await outside(task.name)
  const file = join(app.dir, 'Grain.gguf')
  await writeFile(file, gguf({}))
  const id = await app.find('models', 'import', 'importModels')
  await app.complete(id, [[file]])
  expect(await app.read('queryModels', [{ text: 'Grain' }])).toMatchObject({
    total: 1,
    models: [{ name: 'Grain', source: 'imported', entry: { format: 'gguf' } }],
  })
  await app.finish('Imported Grain and found it in the model library.')
})

it('Create a collection from the catalogue example and put Rain inside it', async ({ task }) => {
  const app = await outside(task.name)
  const id = await app.find('materials', 'collection', 'saveCollection')
  const { hits } = await app.json<{ hits: { example: [{ name: string }] }[] }>('find_action', { ids: [id] })
  const { example } = hits[0]!
  const [parent, child] = await app.act({ id, args: example, as: 'refs' }, { id, args: [{ name: 'Rain', parent: { $: 'refs' } }] })
  expect(parent?.result).toEqual(expect.any(String))
  expect(await app.read('openMaterials', [], 'collections')).toMatchObject([
    { id: parent!.result, name: 'References', parent: null },
    { id: child!.result, name: 'Rain', parent: parent!.result },
  ])
  await app.finish(`Created Rain inside ${example[0].name} in the materials library.`)
})

it('Turn the demo plugin off after I approve the interruption', async ({ task }) => {
  const app = await outside(task.name, { demo: true })
  const id = await app.find('plugins', 'enable', 'enablePlugin')
  const plugin = 'picreation.fake-backend'
  const line = { id, args: [plugin, false] }
  const plugins = () => app.read('session', [], 'plugins.plugins')
  expect(await app.json('do_actions', { lines: [line] })).toMatchObject([{ id, status: 'waiting' }])
  expect(await plugins()).toContainEqual(expect.objectContaining({ id: plugin, enabled: true }))
  await app.approve()
  await app.act(line)
  expect(await plugins()).toContainEqual(expect.objectContaining({ id: plugin, enabled: false, state: 'off' }))
  await app.finish('Turned off the demo plugin after approval.')
})

it('Save my demo key after I approve, then tell me only whether it is set', async ({ task }) => {
  const secret = `${randomUUID()}!Qz~`
  const app = await outside(task.name, { demo: true, secret })
  const plugin = 'picreation.fake-backend'
  const key = 'apiKey'
  const id = await app.find('engines', 'credential', 'saveCredential')
  const save = { id, args: [plugin, key, secret] }
  expect(await app.json('do_actions', { lines: [save] })).toMatchObject([{ id, status: 'waiting' }])
  expect(await app.page('credentialHint', plugin, key)).toBeNull()
  await app.approve()
  await app.act(save)
  expect(await app.page('credentialHint', plugin, key)).toBe(secret.slice(-4))
  expect(await app.read('settings', { path: 'plugins' })).toContainEqual(
    expect.objectContaining({ id: plugin, credentials: [expect.objectContaining({ key, type: 'secret', saved: true })] }),
  )
  const hint = { id: 'credentialHint', args: [plugin, key] }
  expect(await app.json('do_actions', { lines: [hint] })).toMatchObject([{ id: hint.id, status: 'waiting' }])
  await app.approve()
  expect(await app.act(hint)).toMatchObject([{ result: true }])
  await app.finish('The demo key is set.')
  await app.page('logs')
})

it('Add a location note, then put the meeting point on that note', async ({ task }) => {
  const app = await outside(task.name)
  const id = await app.find('canvas', 'create note', 'node.create')
  const edit = await app.find('canvas', 'edit note', 'node.setParams')
  const { hits } = await app.json<{ hits: { example: { params: object } }[] }>('find_action', { ids: [id] })
  const { example } = hits[0]!
  const [note] = await app.act(
    { id, args: { ...example, params: { ...example.params, name: 'Location' } }, as: 'note' },
    { id: edit, args: { id: { $: 'note.id' }, params: { text: 'South pier' } } },
  )
  const created = note!.result as { id: string }
  expect(await app.read('document', { path: 'nodes' })).toMatchObject({
    [created.id]: { type: 'note', params: { name: 'Location', text: 'South pier' } },
  })
  await app.finish('Added the Location note with the meeting point South pier.')
})

it('Name this project Harbor and check the exported copy', async ({ task }) => {
  const app = await outside(task.name)
  const id = await app.find('projects', 'export', 'exportProject')
  const folder = join(app.dir, 'exports')
  await mkdir(folder)
  await app.act({ id: 'renameProject', args: ['Harbor'] })
  await app.complete(id, [{ folder }])
  const files = await readdir(folder)
  expect(files).toEqual([expect.stringMatching(/^Harbor .*\.picreation$/)])
  const unpacked = join(app.dir, 'copy')
  await extract(join(folder, files[0]!), unpacked)
  expect(JSON.parse(await readFile(join(unpacked, 'project.json'), 'utf8'))).toMatchObject({ name: 'Harbor' })
  await app.finish('Exported Harbor and read its project file from the package.')
})
