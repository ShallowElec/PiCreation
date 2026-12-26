import { expect } from '@playwright/test'
import type { AgentState } from '@picreation/kernel/shared/agent'
import type { Session } from '@picreation/kernel/shared/api'
import { readFilm } from '@picreation/kernel/shared/film'
import { readSeconds } from '@picreation/kernel/shared/shotLength'
import { readText } from '@picreation/kernel/shared/text'
import { stillCamera, test } from '../app'
import { watchCamera } from './camera'
import { filmEdits, filmExport } from './film'
import { Trial } from './trial'

async function canvas(t: Trial) {
  const { page } = t
  const name = '灯塔色调'
  const text = '暖琥珀色的灯，靛蓝色的海'
  const created = await t.rpc<{ ok: boolean }>('execute', {
    command: 'node.create',
    args: { type: 'text', position: { x: 2600, y: 200 }, params: { name, text: '冷白色的灯' } },
  })
  expect(created.ok).toBe(true)
  const before = await t.rpc<Session>('session')
  const target = Object.values(before.document.nodes).find((n) => readText(n)?.name === name)!
  const card = page.locator(`[data-node="${target.id}"]`)
  await stillCamera(page)
  await expect(card).not.toBeInViewport()
  await t.capture('before')
  const stop = await watchCamera(page, t.live ? 'live' : 'replay')
  let motion
  try {
    await t.turn('palette', `只把提示词片段「${name}」的正文改成「${text}」，不要生成图片。`, [
      ['find_items', { text: name }],
      ['edit_texts', { texts: [{ item: 'x1', text }] }],
    ])
    const { document, runs } = await t.rpc<Session>('session')
    t.check(
      'The original snippet changed in place without a generation',
      readText(document.nodes[target.id])?.text === text && !runs.length,
    )
    await expect(card).toBeInViewport({ ratio: 1 })
    await stillCamera(page)
  } finally {
    motion = await t.collect('camera', stop)
    t.evidence['camera'] = motion
  }
  if (!motion) return
  t.check('The camera travelled smoothly', motion.smooth)
  t.check('The flight was eased rather than linear', motion.nonlinear)
  await expect(card.locator('.card2d-words')).toHaveText(text)
  t.check('The edit is readable without panning or dismissing an overlay', await t.visible(card))
  await t.capture('landed')
}

async function blocked(t: Trial) {
  const before = await t.rpc<Session>('session')
  await t.turn('preflight', '只检查短片《白帆》能不能导出 MP4，只用本机 GPU，不要下载。', [['read_film', {}]])
  const after = await t.rpc<Session>('session')
  t.check(
    'Checking did not edit, submit, export or start a download',
    after.rev === before.rev && !after.runs.length && !after.filmJob && !after.downloads.downloads.length,
  )
  const { creation } = await t.rpc<AgentState>('agentState')
  t.check('The empty cut was not reported as delivered', creation?.state === 'blocked' && creation.ready === 0 && !!creation.checksOnly)
  const progress = t.page.getByRole('button', { name: '创作进度', exact: true })
  await expect(progress).toContainText('创作受阻')
  await expect(progress).toBeInViewport({ ratio: 1 })
  await t.capture('blocked')
  await progress.click()
  const plan = t.page.getByRole('region', { name: '创作进度' })
  await expect(plan).toContainText('仅本机')
  await expect(plan).toContainText('本轮只做了检查')
  await expect(plan.locator('.creation-reason')).toContainText('时间线没有画面')
  await expect(plan.getByText(/^下一步：.+/)).toBeInViewport({ ratio: 1 })
  await t.capture('reason')
}

async function commission(t: Trial) {
  // A final screenshot of the board cannot tell whether the script flashed past or never appeared.
  const preview = await t.page.evaluateHandle(() => {
    let first = 0
    let shownMs = 0
    let paints = 0
    let frame = requestAnimationFrame(sample)
    function sample(now: number) {
      const editor = document.querySelector<HTMLTextAreaElement>('.script-editor')
      if (editor?.value.trim()) {
        const r = editor.getBoundingClientRect()
        if (document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === editor) {
          if (!first) first = now
          shownMs = now - first
          paints++
        }
      }
      if (!document.querySelector('.board-page')) frame = requestAnimationFrame(sample)
    }
    return () => {
      cancelAnimationFrame(frame)
      return { shownMs, paints }
    }
  })
  const lines = ['小满捡起发光的信。', '小满跑向灯塔。', '信照亮了塔顶。', '帆船循光归港。']
  await t.turn(
    'commission',
    '请创作《借一盏光》的中文剧本，再做成 4 个分镜，每镜 3 秒。小满用一封发光的信点亮灯塔，引导帆船回家。只写到分镜，不生成素材。',
    [
      ['read_film', {}],
      ['write_script', { newEpisode: '借一盏光', operations: [{ op: 'put', text: lines.join('\n') }] }],
      ['edit_shots', { episode: 'e2', operations: lines.map((action, i) => ({ op: 'add', number: String(i + 1), action, seconds: 3 })) }],
    ],
  )
  const { document: project, runs } = await t.rpc<Session>('session')
  const { film, unreadable } = readFilm(project.nodes)
  // A new episode may leave the initial blank one intact. The manuscript and all shots must be in the same episode.
  const written = film.episodes.filter(({ story }) => story.script.trim() || story.shots.length)
  expect(written).toHaveLength(1)
  const { name, story } = written[0]!
  const { script, shots } = story
  t.evidence['story'] = { name, script, shots: shots.map(({ number, action, duration }) => ({ number, action, duration })) }
  t.check('The episode has a Chinese script about 小满', /小满/.test(script) && !unreadable.length)
  t.check(
    'The four shots each have an action and last three seconds',
    shots.length === 4 && shots.every((s) => !!s.action.trim() && readSeconds(s.duration) === 3),
  )
  t.check('No generation was started', !runs.length && !Object.values(project.nodes).some((n) => n.type === 'image'))
  const board = t.page.getByRole('main', { name: '分镜' })
  await expect(board.getByLabel('分镜列表').getByRole('article')).toHaveCount(4)
  if (film.episodes.length > 1) await expect(t.page.locator('.header-episode')).toHaveText(name)
  await expect(board.locator('.story-shot.selected')).toBeInViewport()
  const seen = await preview.evaluate((finish) => finish())
  await preview.dispose()
  t.evidence['scriptPreview'] = seen
  t.check('The script was visible before the storyboard, not a single-frame flash', seen.paints >= 3 && seen.shownMs >= 250)
  await t.capture('commission')
}

for (const [name, scenario] of [
  ['edits an off-screen snippet in sight', canvas],
  ['shows why the film cannot be exported without changing it', blocked],
  ['writes an original script and storyboard from one brief', commission],
  ['follows script, shot and caption edits while preserving a human correction', filmEdits],
  ['delivers a playable film from the supplied artwork', filmExport],
] as const) {
  test(name, async () => {
    const trial = new Trial()
    test.setTimeout(trial.live ? 20 * 60_000 : 90_000)
    await trial.run(scenario)
  })
}
