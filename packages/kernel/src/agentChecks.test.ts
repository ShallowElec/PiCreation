import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { Inspections, openingStatus, PictureReview } from './agentChecks'
import { dispatching } from './fixtures/dispatching'
import { IMAGE } from './shared/image'
import { registerFindAction } from './tools/actionIndex'

it('names the bounds the turn goes by under its stage, and nothing where there are none', () => {
  expect(openingStatus('steer', true, 'remote')).toBe('已收到补充，等待继续\n只检查 · 远程机器')
  expect(openingStatus('model', false)).toBe('正在想怎么做')
})

it('keeps the reason and a way forward while looking up an action, then replaces them with the verified model', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-progress-'))
  const fixture = await dispatching(dir)
  onTestFinished(async () => {
    await fixture.session.close()
    await rm(dir, { recursive: true, force: true })
  })
  registerFindAction(fixture.registry)
  const checks = new Inspections()
  const query = { machine: 'm-abcdefghij', capability: 'image' }
  expect(checks.start('prepare_compute', query, 'remote', 0)).toMatch(/检查生成算力.*图片.*远程机/)
  checks.after('prepare_compute', query, {
    text: 'private tool answer',
    inspection: { location: '远程 A', model: 'SD 1.5' },
    computeReport: { ready: false, reason: '模型正在校验', next: '等待校验完成后复查' },
  })
  checks.after('find_models', { ready: true }, { text: 'No match', inspection: { matches: 0 } })
  expect(checks.summary).toMatch(/未找到匹配模型\n.*正在校验/)
  const lookup = { ids: ['runOn'] }
  expect(checks.start('find_action', lookup, 'remote', 0)).toMatch(/查找操作\s*.*\n.*远程 A.*SD 1.5.*正在校验.*下一步：等待校验/)
  const answer = await fixture.call('find_action', lookup, { tier: 'read', audience: 'builtin', mode: 'review' })
  checks.after('find_action', lookup, answer)
  expect(checks.summary).toMatch(/查找操作.*匹配 1 项.*\n.*正在校验/)
  expect(checks.summary).not.toMatch(/runOn|private/)
  checks.start('prepare_compute', query, 'remote', 0)
  expect(checks.progress('等待校验')).toMatch(/等待校验\n.*远程机.*\n.*SD 1.5/)
  checks.after('prepare_compute', query, {
    text: 'ready',
    inspection: { location: '远程 A', model: 'SD 1.5' },
    computeReport: { ready: true },
  })
  expect(checks.summary).toMatch(/检查生成算力.*远程 A\nSD 1.5.*已就绪/)
  expect(checks.summary).not.toContain('校验')
  expect(checks.count).toBe(4)
})

it('counts a picture sent with a question as seen by the request it goes with, though another question went before it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-seen-'))
  const { session } = await dispatching(dir)
  onTestFinished(async () => {
    await session.close()
    await rm(dir, { recursive: true, force: true })
  })
  const asset = `${'1'.repeat(64)}.png`
  const params = { name: '灯塔', recipe: null, results: [{ asset, width: 8, height: 8 }], current: 0, size: 260 }
  const made = session.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } }, undefined)
  const { id } = (made as { result: { id: string } }).result
  const review = new PictureReview()
  review.candidates = new Map([[id, 0]])
  review.previews([{ data: 'later', mime: 'image/webp', asset }])
  const message = (data: string) => ({
    role: 'user' as const,
    content: [{ type: 'image' as const, data, mimeType: 'image/webp' }],
    timestamp: 0,
  })
  review.request(true, [message('first')])
  expect(() => review.requirePreviews(session)).toThrow('inspect_item')
  review.request(true, [message('first'), message('later')])
  expect(() => review.requirePreviews(session)).not.toThrow()
})

it('keeps a model match on its card request, not on the next revision or after steering', () => {
  const checks = new Inspections()
  const query = { capability: 'text-to-image', text: 'private search' }
  const match = { text: 'private match', inspection: { matches: 2, model: 'Studio XL', location: '本机', ready: true } }
  checks.start('find_models', query, 'owned', 4)
  checks.after('find_models', query, match)
  expect(checks.summary).toMatch(/找模型.*文生图.*本机与远程机器\n.*2 项.*Studio XL.*本机.*已就绪/)
  const card = { pictures: [{ prompt: 'private prompt' }] }
  expect(checks.start('create_pictures', card, 'owned', 4)).toMatch(/添加生成卡片.*1 张\n.*Studio XL/)
  checks.after('create_pictures', card, { text: 'private answer' }, false)
  expect(checks.summary).toContain('Studio XL')
  expect(checks.summary).not.toContain('private')
  expect(checks.count).toBe(0)
  checks.after('find_models', query, match)
  expect(checks.start('read_skill', { name: 'picreation-shot-list' }, 'local', 5)).toBe('查阅创作指南 · 分镜表')
  checks.after('find_models', query, match)
  checks.reset()
  expect(checks.start('read_app', { reads: [{ id: 'document', path: 'private' }] }, 'local', 5)).toBe('查看应用 · 项目内容 · 1 项')
})

it('does not expose free-form inputs, credentials or worker paths even when a repeated check stops the turn', () => {
  const checks = new Inspections()
  const args = { machine: 'someone@private.example', model: 'private prompt' }
  for (let i = 0; i < 3; i++) {
    expect(checks.start('prepare_compute', args, 'remote', 1)).not.toMatch(/private|someone/)
    checks.after('prepare_compute', args, {
      text: 'private result',
      inspection: { location: '/home/private', model: 'Bearer private' },
      computeReport: { ready: false, reason: 'token=private', next: '检查 C:\\private\\models' },
    })
    expect(checks.summary).toContain('尚未就绪')
    expect(checks.summary).not.toMatch(/private|someone/)
  }
  const stopped = checks.before('prepare_compute', args, 1)
  expect(stopped).toContain('已停止查找')
  expect(stopped).not.toMatch(/private|someone/)
})

it('distinguishes a task status from a delivered preview without counting waits as inspections or claiming acceptance', () => {
  const checks = new Inspections()
  const args = { runs: ['r1', 'j1'] }
  expect(checks.start('wait_for_run', args)).toContain('正在获取任务结果')
  checks.after('wait_for_run', args, { text: 'done' })
  expect(checks.summary).toContain('已查询任务状态')
  expect(checks.summary).not.toMatch(/成图|通过|验收/)
  checks.after('wait_for_run', args, { text: '', images: [{ asset: 'a', data: 'private', mime: 'image/jpeg' }] })
  expect(checks.summary).toContain('已收到成图预览 · 1 张')
  expect(checks.summary).not.toMatch(/通过|验收|private/)
  checks.after('wait_for_run', args, { text: 'private failure', isError: true })
  expect(checks.summary).toContain('未成功')
  expect(checks.summary).not.toMatch(/成图|private/)
  expect(checks.count).toBe(0)
})
