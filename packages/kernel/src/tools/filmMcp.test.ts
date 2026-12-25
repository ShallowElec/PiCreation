/** A film made through the public MCP endpoint; only the page can answer and undo the task. */
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, onTestFinished, vi } from 'vitest'
import { replying } from '../fixtures/decided'
import { serve } from '../http'
import { createKernel } from '../kernel'
import { filmEdit, readFilm, replaceEpisode } from '../shared/film'
import { IMAGE, OUT, readImage } from '../shared/image'

const binaries = (process.env['PATH'] ?? '')
  .split(delimiter)
  .find((folder) =>
    ['ffmpeg', 'ffprobe'].every((command) => existsSync(join(folder, process.platform === 'win32' ? `${command}.exe` : command))),
  )

interface Reply {
  content: { type: string; text?: string; uri?: string; mimeType?: string }[]
  isError?: boolean
}

async function workbench() {
  vi.stubEnv('PICREATION_MOCK_STEP_MS', '1')
  const root = await mkdtemp(join(tmpdir(), 'picreation-mcp-film-'))
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })
  const builtInPlugins = join(root, 'plugins')
  await mkdir(builtInPlugins)
  await symlink(
    fileURLToPath(new URL('../../../../plugins/fake-backend', import.meta.url)),
    join(builtInPlugins, 'fake-backend'),
    'junction',
  )
  const start = () =>
    createKernel({
      dataDir: join(root, 'data'),
      projectsDir: join(root, 'projects'),
      builtInPlugins,
      version: '1.0',
      fakeBackend: true,
      ...(binaries && { ffmpeg: binaries }),
    })
  let kernel = await start()
  const listen = () => serve(kernel, { host: '127.0.0.1', port: 0 })
  let server = await listen()
  const close = async () => {
    await server.close()
    await kernel.close()
  }
  onTestFinished(close)
  const restart = async () => {
    await close()
    kernel = await start()
    server = await listen()
    return kernel
  }
  const { token, principal } = (await kernel.admin('tokens.create', [
    { name: 'Film editor', kind: 'agent', scopes: ['view', 'edit', 'run', 'own'], ttlMs: null },
  ])) as { token: string; principal: { id: string } }
  const send = async <T>(method: string, params: object): Promise<T> => {
    const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-11-25',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    const body = await response.text()
    expect(response.status).toBe(200)
    const message = JSON.parse(/^data: (.+)$/m.exec(body)?.[1] ?? body) as { result: T; error?: unknown }
    expect(message.error).toBeUndefined()
    return message.result
  }
  const call = async (name: string, args: object) => {
    const result = await send<Reply>('tools/call', { name, arguments: args })
    const text = result.content[0]!.text!
    expect(result.isError, `${name}: ${text}`).not.toBe(true)
    return { text, content: result.content }
  }
  await vi.waitFor(async () => expect((await kernel.session()).backend.backends.some((one) => one.id === 'fake' && one.ready)).toBe(true), {
    timeout: 5_000,
  })
  return { kernel, send, call, restart, principal }
}

it('keeps a film question and its answer through restarts without spending that answer twice', { timeout: 20_000 }, async () => {
  const { kernel, call, restart, principal } = await workbench()
  await kernel.setAgentMode({ agent: principal.id, mode: 'review', here: false })
  const write = () => call('write_script', { operations: [{ op: 'put', text: '一盏灯亮了。' }] })
  const first = await write()
  const [question] = (await kernel.session()).questions
  expect(first.text).toContain('Not done yet')
  expect((await write()).text).toBe(first.text)
  const back = await restart()
  const [pending] = (await back.session()).questions
  expect(pending?.id).toBe(question!.id)
  const reply = replying(pending!.lines, true)
  await back.answerQuestion(pending!.id, reply)
  const answered = await restart()
  await expect(answered.answerQuestion(pending!.id, reply)).rejects.toMatchObject({ code: 'conflict' })
  expect((await write()).text).not.toContain('Not done yet')
  await answered.saved()
  const saved = await restart()
  expect(readFilm((await saved.session()).document.nodes).film.episodes[0]?.story.script).toBe('一盏灯亮了。')
  expect((await write()).text).toContain('Not done yet')
})

it('protects an unseen prompt and lets the agent remove a shot after inspecting its new incoming line', { timeout: 15_000 }, async () => {
  const { kernel, call, send } = await workbench()
  await call('edit_shots', {
    operations: [
      { op: 'add', number: '1', action: '落叶。' },
      { op: 'card', shot: '1', output: 'image' },
    ],
  })
  const images = async () => Object.values((await kernel.session()).document.nodes).filter((node) => node.type === IMAGE)
  const [on] = await images()
  expect(await kernel.execute({ command: 'image.setRecipe', args: { id: on!.id, recipe: { prompt: '逆光的树叶' } } })).toMatchObject({
    ok: true,
  })
  const read = await call('read_film', { full: true })
  const [shot] = JSON.parse(read.text).shots
  const [item] = shot.cards
  const conflict = await send<Reply>('tools/call', { name: 'edit_recipes', arguments: { items: [item], prompt: { set: '积水' } } })
  expect(conflict.isError).toBe(true)
  expect(readImage((await images())[0])?.recipe?.prompt).toBe('逆光的树叶')
  await call('create_pictures', { pictures: [{ prompt: '黄昏色调' }] })
  const from = (await images()).find(({ id }) => id !== on!.id)!
  const args = { from: { node: from.id, port: OUT }, to: { node: on!.id, port: 'reference' } }
  expect(await kernel.execute({ command: 'edge.connect', args })).toMatchObject({ ok: true })
  const remove = { operations: [{ op: 'delete', shot: shot.id }] }
  const refused = await send<Reply>('tools/call', { name: 'edit_shots', arguments: remove })
  expect(refused.isError).toBe(true)
  expect(refused.content[0]?.text).toContain('inspect_item')
  await call('inspect_item', { item })
  await call('edit_shots', remove)
  const after = (await kernel.session()).document
  expect(Object.keys(after.edges)).toEqual([])
  expect(after.nodes[on!.id]).toBeUndefined()
  expect(after.nodes[from.id]).toBeDefined()
})

const lines = ['雨落在青石桥上。', '木船从桥下浮出。', '一片黄叶落进船里。']

it.skipIf(!binaries)(
  'makes a subtitled film, reads its exported bytes and undoes the task beside a person’s edit',
  { timeout: 30_000 },
  async () => {
    const { kernel, send, call } = await workbench()
    const task = /\bt\d+\b/.exec((await call('start_task', { title: '拍一段桥下的秋雨' })).text)![0]
    const step = (name: string, args = {}) => call(name, { task, ...args })
    const edit = (name: string, operations: object[]) => step(name, { operations })
    const script = lines.join('\n')
    await step('read_film')
    await edit('write_script', [{ op: 'put', text: script }])
    await edit('edit_settings', [{ op: 'add', kind: 'place', name: '青石桥', notes: '拱桥，石阶湿润' }])
    const shots = lines.map((action, i) => ({ op: 'add', number: `0${i + 1}`, action, seconds: 2 }))
    await edit('edit_shots', shots)
    const {
      document: { nodes },
    } = await kernel.session()
    const { film } = readFilm(nodes)
    const episode = film.episodes[0]!
    expect(episode.story.script).toBe(script)
    expect(episode.shots[0]?.references[0]?.entityId).toBe(film.entities[0]!.id)
    const titled = replaceEpisode(film, { ...episode, story: { ...episode.story, title: '桥下' } })
    expect(await kernel.execute({ command: 'film.save', args: filmEdit(film, titled, nodes, Date.now()) })).toMatchObject({ ok: true })
    const readBoard = async () =>
      JSON.parse((await step('read_film', { parts: ['shots'] })).text).shots as {
        id: string
        cards: string[]
        versions: { kind: string; inUse: boolean }[]
      }[]
    await step('read_film')
    const board = await readBoard()
    expect(board).toHaveLength(lines.length)
    await edit(
      'edit_shots',
      board.map(({ id }) => ({ op: 'card', shot: id, output: 'image' })),
    )
    const generate = async (items: string[], paid: boolean) => {
      const run = () => step('generate', { items })
      let { text } = await run()
      const [question] = (await kernel.session()).questions
      expect(question?.lines[0]?.cost).toEqual(paid ? [{ currency: 'CNY', amount: 1.5 }] : undefined)
      expect(text.includes('Not done yet')).toBe(paid)
      if (paid) {
        await kernel.answerQuestion(question!.id, replying(question!.lines, true))
        text = (await run()).text
      }
      const runs = text.match(/\br\d+\b/g)
      expect(runs, text).toHaveLength(items.length)
      const waited = await step('wait_for_run', { runs, timeout_s: 10 })
      expect(waited.text.match(/done, 1 new result/g), waited.text).toHaveLength(items.length)
    }
    const pictures = await readBoard()
    await generate(
      pictures.map(({ cards }) => cards[0]!),
      false,
    )
    await edit(
      'edit_shots',
      pictures.map(({ id, cards }) => ({ op: 'card', shot: id, output: 'video', model: 'fake-video', from: cards[0] })),
    )
    await generate(
      (await readBoard()).map(({ cards }) => cards[1]!),
      true,
    )
    for (const { versions } of await readBoard()) expect(versions.find(({ inUse }) => inUse)?.kind).toBe('video')
    await edit('edit_cut', [{ op: 'settings', width: 320, height: 180, fps: 8 }, { op: 'follow' }])
    await edit(
      'edit_captions_and_sound',
      lines.map((text, i) => ({ op: 'caption', start: 16 * i, frames: 16, text })),
    )
    const saved = async () => readFilm((await kernel.session()).document.nodes).film.episodes[0]!
    expect((await saved()).cuts[0]?.captions.map(({ text }) => text)).toEqual(lines)
    const sheet = await step('look_at_film', { from: 0, to: 5, count: 3, captions: 'srt' })
    expect(sheet.content, sheet.text).toContainEqual(expect.objectContaining({ type: 'image', mimeType: 'image/webp' }))
    const exported = await step('export_film', { format: 'webm', captions: 'srt', mark: false })
    const job = /\bj\d+\b/.exec(exported.text)?.[0]
    expect(job, exported.text).toBeDefined()
    const result = await step('wait_for_run', { runs: [job], timeout_s: 15 })
    const link = result.content.find(({ type }) => type === 'resource_link')
    expect(link?.mimeType, result.text).toBe('video/webm')
    const { contents } = await send<{ contents: { blob: string }[] }>('resources/read', { uri: link!.uri })
    expect(Buffer.from(contents[0]!.blob, 'base64').subarray(0, 4).toString('hex')).toBe('1a45dfa3')
    const [record] = (await saved()).exports
    expect(record).toMatchObject({ frames: 48, fps: 8, subtitles: expect.stringContaining(lines[2]!) })
    await step('finish_task', { summary: '已导出 6 秒短片和字幕。' })
    const { entries, turns } = await kernel.activity({})
    const turn = entries.find((entry) => entry.tool === 'write_script')!.turn!
    expect(turns[turn]).toEqual([{ currency: 'CNY', amount: 1.5 }])
    expect(entries.find((entry) => entry.tool === 'edit_captions_and_sound')).toMatchObject({ turn, outcome: 'done' })
    expect(await kernel.undoTask({ task: turn })).toMatchObject({ ok: true })
    const after = await saved()
    expect(after.story).toEqual({ title: '桥下', script: '', shots: [] })
    expect(after.cuts[0]?.captions).toEqual([])
    expect(after.exports[0]?.video.asset).toBe(record!.video.asset)
  },
)
