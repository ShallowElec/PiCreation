import { expect, type Page } from '@playwright/test'
import { answered, answerWith, draftAt, launch, makePicture, openSample, stillCamera, newHome, test, TWO_RUNS, openSidebar } from './app'

/** The built-in agent on a scripted model, as pictures run on the fake backend: each prompt adds one picture it describes. */
const FAKE_AGENT = { PICREATION_FAKE_AGENT: '1' }

/** What a turn that is over cost and changed, in the last line of it in the conversation. */
const endOf = (window: Page) => window.getByRole('button', { name: /^明细：/ }).last()
/** What the conversation says of a turn that was stopped or failed, and of no other. */
const WRONG = '.ask-panel .talk-ended'
/**
 * Whether the card `el` is in the window whole, right of the rail and under the header, and clear of the conversation and
 * the zoom bar. A short conversation ends above the foot of a card that stands beside it.
 */
function inSight(el: Element): boolean {
  const card = el.getBoundingClientRect()
  const over = [...document.querySelectorAll('.ask-panel, .zoom-cluster')].map((it) => it.getBoundingClientRect())
  return (
    card.left >= 56 &&
    card.top >= 48 &&
    card.right <= innerWidth &&
    card.bottom <= innerHeight &&
    over.every((it) => !it.height || card.right < it.left || card.left > it.right || card.bottom < it.top || card.top > it.bottom)
  )
}
/** Stops the turn in the open conversation, which says so. */
async function stop(window: Page) {
  await window.locator('.ask-panel').getByRole('button', { name: '停止', exact: true }).click()
  await expect(window.locator(WRONG).last()).toHaveText('已停止')
}

/** Starts the app with the agent's line open, and gives the ways to speak to it and to see what it asks. */
async function beside(env: Record<string, string> = {}) {
  const app = await launch(undefined, { ...FAKE_AGENT, ...env })
  const window = await app.firstWindow()
  await window.locator('.canvas').waitFor()
  await window.keyboard.press('/')
  const line = window.getByRole('textbox', { name: '对小派说' })
  const say = async (text: string) => {
    await line.fill(text)
    await line.press('Enter')
  }
  /** Has it make `calls`, one after another. */
  const call = (...calls: [string, object][]) => say(`调用 ${JSON.stringify(calls)}`)
  const modes = window.getByRole('radiogroup', { name: '「小派」的模式' })
  /** Opens the control of its mode in the conversation, which is there once something was said, does `set` and closes it. */
  const inModes = async (set: () => Promise<void>) => {
    const more = window.locator('.ask-panel').getByRole('button', { name: '更多' })
    await more.click()
    await window.getByRole('menuitem', { name: '权限模式', exact: true }).click()
    await set()
    await more.click()
    await window.getByRole('menuitem', { name: '收起权限模式' }).click()
  }
  return {
    app,
    window,
    line,
    say,
    call,
    modes,
    inModes,
    question: window.getByRole('region', { name: '小派的询问' }),
    answers: window.getByRole('group', { name: '回答小派的询问' }),
  }
}

test('a film check leaves the real delivery blocker in view and continuing edits a draft without submitting', async () => {
  const { app, window } = await beside()
  try {
    const input = window.getByRole('textbox', { name: '对小派说' })
    await input.fill('只检查短片《白帆》能不能导出 MP4，只用本机 GPU。')
    await input.press('Enter')
    const progress = window.getByRole('button', { name: '创作进度', exact: true })
    await expect(progress).toContainText('创作受阻')
    await expect(endOf(window)).toBeVisible()
    await input.press('Escape')
    await app.evaluate(({ BrowserWindow }) => {
      const [main] = BrowserWindow.getAllWindows()
      main?.setMinimumSize(1, 1)
      main?.setContentSize(360, 760)
    })
    await expect.poll(() => window.evaluate(() => innerWidth)).toBe(360)
    await expect(progress).toBeInViewport({ ratio: 1 })
    await progress.click()
    const plan = window.getByRole('region', { name: '创作进度' })
    await expect(plan).toContainText('本轮只做了检查')
    await expect(plan).toContainText('仅本机')
    await expect(plan).toContainText('时间线没有画面')
    await expect(plan).toContainText('不会自动发送')
    await plan.getByRole('button', { name: '编辑续作指令' }).click()
    await expect(plan.getByRole('textbox', { name: '继续创作的指令' })).toHaveValue(/保留我的修改/)
    await plan.getByRole('button', { name: '取消' }).click()
    await plan.getByRole('button', { name: /前往分镜/ }).click()
    await expect(plan).toHaveCount(0)
    await expect(progress).toBeInViewport({ ratio: 1 })
    await progress.click()
    await expect(plan).toContainText('本轮只做了检查')
    await expect(plan).toContainText('创作受阻')
  } finally {
    await app.close()
  }
})

const CANDIDATES: [string, object][] = [
  [
    'create_pictures',
    { pictures: [{ name: '临海', prompt: '灯塔与海湾', width: 512, height: 512 }], alternatives: ['从船上看灯塔', '落日中的港口'] },
  ],
  ['generate', { items: ['p1', 'p2', 'p3'] }],
  ['wait_for_run', { runs: ['r1', 'r2', 'r3'] }],
]

test('the first running picture stays clear of the conversation with 小派, open and closed, while its alternatives queue', async () => {
  // As in the queue tests, keep the first run in flight until the person stops it.
  const { app, window, call } = await beside({ PICREATION_MOCK_STEP_MS: '60000' })
  try {
    await app.evaluate(({ BrowserWindow }) => {
      const main = BrowserWindow.getAllWindows()[0]!
      main.setMinimumSize(360, 600)
      main.setContentSize(1080, 740)
    })
    await window.waitForFunction(() => innerWidth === 1080)
    await call(...CANDIDATES)
    const first = window.locator('.node', { hasText: '临海 · 1' })
    const clear = async () => {
      await stillCamera(window)
      return first.locator('.card2d-stack').evaluate(inSight)
    }
    const prompt = window.locator('[data-agent-progress="prompt"]')
    await expect(prompt).toContainText('已完成 0/3 · 剩余 3 张')
    await expect(prompt).toContainText('正在生成 · 临海 · 1')
    await expect(first.locator('.card2d-state.running')).toBeVisible()
    await expect.poll(clear).toBe(true)
    await window.screenshot({ path: test.info().outputPath('running.png') })

    const field = window.getByRole('textbox', { name: '对小派说' })
    await field.press('Escape')
    const ask = window.getByRole('button', { name: '问小派', exact: true })
    await expect(ask).toHaveAttribute('data-tip', /已完成 0\/3/)
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(480, 740))
    await window.waitForFunction(() => innerWidth === 480)
    await expect(ask).toBeInViewport({ ratio: 1 })
    await expect.poll(clear).toBe(true)
    await window.screenshot({ path: test.info().outputPath('running-closed.png') })
    await ask.click()
    await stop(window)
  } finally {
    await app.close()
  }
})

for (const pick of [1, 2, 3]) {
  test(`Auto keeps all candidates on the canvas and shows the recommendation from their previews: ${pick}`, async () => {
    const { app, window, call } = await beside()
    try {
      // The conversation would cover part of a card centred in the whole window.
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1080, 820))
      await expect.poll(() => window.evaluate(() => innerWidth)).toBe(1080)
      await call(...CANDIDATES, ['show', { items: [`p${pick}`], recommend: true }])
      const cards = window.locator('.node')
      await expect(cards).toHaveCount(3)
      const name = `临海 · ${pick}`
      const chosen = cards.filter({ hasText: name })
      const talk = window.locator('.ask-panel')
      await expect(endOf(window)).toBeVisible(TWO_RUNS)
      await expect(window.locator(WRONG)).toHaveCount(0)
      await expect(chosen.getByText('推荐', { exact: true })).toBeVisible()
      await expect(cards.getByText('推荐', { exact: true })).toHaveCount(1)
      await expect(cards.getByRole('img', { name: '喜欢' })).toHaveCount(0)
      await stillCamera(window)
      // By its box: at a zoom that is not whole, the ratio of a card wholly inside comes to a hair under 1.
      const whole = () =>
        chosen.evaluate((el) => {
          const { left, top, right, bottom } = el.getBoundingClientRect()
          return left >= -0.5 && top >= -0.5 && right <= innerWidth + 0.5 && bottom <= innerHeight + 0.5
        })
      await expect.poll(whole).toBe(true)
      const redundant = window.locator('.toasts p', { hasText: '推荐候选图' })
      await expect(redundant).toHaveCount(0)
      await window.screenshot({ path: test.info().outputPath('chosen.png') })
      await expect(talk).toContainText('小派推荐')
      for (const title of ['临海 · 1', '临海 · 2', '临海 · 3'])
        await expect(talk.getByRole('button', { name: `查看「${title}」` })).toBeVisible()
      const besideTalk = async () => {
        await stillCamera(window)
        await expect(talk).toBeVisible()
        return chosen.evaluate(inSight)
      }
      await expect.poll(besideTalk).toBe(true)
      await expect(redundant).toHaveCount(0)
      await window.screenshot({ path: test.info().outputPath('talk.png') })

      // Move the winner behind the conversation. The recommendation, not just its name, must get us back.
      await window.mouse.move(120, 450)
      await window.mouse.down({ button: 'right' })
      await window.mouse.move(570, 450, { steps: 5 })
      await window.mouse.up({ button: 'right' })
      await expect.poll(besideTalk).toBe(false)
      await talk.getByRole('button', { name: `查看「${name}」` }).click()
      await expect(chosen).toHaveClass(/\bselected\b/)
      await expect.poll(besideTalk).toBe(true)
      await expect(chosen.getByText('推荐', { exact: true })).toBeVisible()
    } finally {
      await app.close()
    }
  })
}

test('a finished model lookup stays legible while the agent considers the next step, also with the conversation closed', async () => {
  const { app, window, call } = await beside()
  try {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 860))
    await call(['find_models', { text: '等到停止', capability: 'text-to-image', ready: true }])
    await app.evaluate(({ BrowserWindow }) => {
      const main = BrowserWindow.getAllWindows()[0]!
      main.setMinimumSize(360, 600)
      main.setContentSize(480, 860)
    })
    await window.waitForFunction(() => innerWidth === 480)
    const prompt = window.locator('[data-agent-progress="prompt"]')
    await expect(prompt).toContainText('文生图')
    await expect(prompt).toContainText('未找到匹配模型')
    await expect(prompt).toBeInViewport({ ratio: 1 })
    await window.getByRole('textbox', { name: '对小派说' }).press('Escape')
    const ask = window.getByRole('button', { name: '问小派', exact: true })
    await expect(ask).toHaveAttribute('data-tip', /未找到匹配模型/)
    await expect(ask).toBeInViewport({ ratio: 1 })
    await ask.click()
    await stop(window)
  } finally {
    await app.close()
  }
})

test('a stalled model search explains the stop without creating a picture or hiding the next step', async () => {
  const { app, window, call } = await beside()
  try {
    const lookup: [string, object] = ['find_models', { text: 'missing checkpoint' }]
    await call(lookup, lookup, lookup, lookup, ['create_pictures', { pictures: [{ prompt: '不应执行' }] }])
    await expect(endOf(window)).toBeVisible()
    const reason = window.locator(`${WRONG}.bad`)
    await expect(reason).toContainText('已停止查找')
    await expect(reason).toContainText('继续')
    await expect(reason).toBeInViewport({ ratio: 1 })
    await expect(window.locator('.node')).toHaveCount(0)
  } finally {
    await app.close()
  }
})

/** A clip made, as its player or, on a card drawn small beside the conversation, its first frame. */
const CLIP = '.node :is(video, img)'
/** Adds a video, which costs ¥1.00 to make, and makes it. */
const PAID: [string, object][] = [
  ['create_pictures', { pictures: [{ prompt: '海浪', output: 'video' }] }],
  ['generate', { items: ['p1'] }],
]

test('what 小派 was asked and said stays in the conversation, over a restart too, and undoing it takes back the picture it added', async () => {
  const home = newHome()
  let app = await launch(home, FAKE_AGENT)
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.keyboard.press('/')
    const line = window.getByRole('textbox', { name: '对小派说' })
    await expect(line).toBeFocused()
    // The slash opened the line; it is not part of what is asked.
    await expect(line).toHaveValue('')
    await line.fill('雾中灯塔')
    await line.press('Enter')

    await expect(window.locator('.node')).toHaveCount(1)
    const talk = window.locator('.ask-panel')
    await expect(talk).toContainText('雾中灯塔')
    await expect(talk).toContainText('加好了。')
    // The bar's undo takes the whole turn and says whose it was; its redo brings that back.
    const bar = window.locator('.header-history')
    await bar.getByRole('button', { name: '撤销' }).click()
    await expect(window.locator('.node')).toHaveCount(0)
    await expect(window.getByText('已撤销小派的「加了 1 张图」')).toBeVisible()
    await bar.getByRole('button', { name: '重做' }).click()
    await expect(window.locator('.node')).toHaveCount(1)
    await endOf(window).click()
    await talk.getByRole('button', { name: '全部撤销' }).click()
    await expect(window.locator('.node')).toHaveCount(0)
    await expect(talk.getByRole('list', { name: '改了什么' })).toContainText('已撤销')
    await talk.getByRole('button', { name: '每一步' }).click()
    await expect(window.getByRole('region', { name: '任务详情' })).toContainText('雾中灯塔')

    await line.press('Escape')
    await expect(line).toHaveCount(0)
    await app.close()
    app = await launch(home, FAKE_AGENT)
    const again = await app.firstWindow()
    await again.locator('.canvas').waitFor()
    await again.getByRole('button', { name: '问小派', exact: true }).click()
    await expect(again.locator('.ask-panel')).toContainText('加好了。')
  } finally {
    await app.close()
  }
})

/** Leave no other dock for the prompt, whatever the window size. The conversation still folds normally. */
async function coverRuns(window: Page) {
  await window.addStyleTag({
    content: `
      .ask-panel:has(> .agent-line:not([inert])) { inset: 0; max-width: none; --agent-width: 100vw; }
      .ask-panel > .agent-line:not([inert]) { height: 100vh; max-height: none; }
    `,
  })
}

function underConversation(button: Element): boolean {
  const r = button.getBoundingClientRect()
  return !!document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('.ask-panel')
}

test('selecting a free picture behind a paid draft does not let the run shortcut accept the covered draft price', async () => {
  const app = await launch(undefined, FAKE_AGENT)
  try {
    const window = await app.firstWindow()
    await window.emulateMedia({ reducedMotion: 'reduce' })
    await makePicture(window, [0.2, 0.3], '晴空')
    await expect(window.locator('.node.selected .card2d-media img')).toBeVisible()
    await draftAt(window, [0.65, 0.45])
    const draft = window.locator('.draft-card')
    await draft.locator('[data-tip="更多设置"]').click()
    await window.getByRole('menuitemradio', { name: '视频' }).click()
    const prompt = draft.locator('.card2d-field')
    await prompt.fill('渡轮靠岸')
    const button = draft.locator('button.card2d-run')
    await button.focus()
    const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
    await window.keyboard.press(`${mod}+a`)
    await expect(draft.locator('.card2d-estimate')).toHaveText('¥1.00')
    await window.keyboard.press('/')
    const line = window.getByRole('textbox', { name: '对小派说' })
    await expect(line).toBeFocused()
    await coverRuns(window)
    await button.focus()
    await expect(window.locator('.node.selected button.card2d-run')).toBeVisible()
    await expect.poll(() => button.evaluate(underConversation)).toBe(true)

    await window.keyboard.press(`${mod}+Enter`)
    await expect(line).toHaveCount(0)
    await expect(button).toBeFocused()
    await expect(prompt).toHaveValue('渡轮靠岸')
    await expect(window.locator('.node')).toHaveCount(1)
    await window.keyboard.press(`${mod}+Enter`)
    await expect(window.locator('.node video[aria-label="渡轮靠岸"]')).toBeVisible()
    await expect(window.locator('.node')).toHaveCount(2)
  } finally {
    await app.close()
  }
})

test('Enter on a draft, the run shortcut and Space on its finished card uncover a paid run before starting it once', async () => {
  const { app, window, line } = await beside()
  try {
    await window.emulateMedia({ reducedMotion: 'reduce' })
    let runs = 0
    window.on('request', (request) => {
      if (request.url().endsWith('/rpc/run')) runs++
    })
    await line.fill('留到下一轮')
    await draftAt(window, [0.22, 0.3])
    const draft = window.locator('.draft-card')
    await draft.locator('[data-tip="更多设置"]').click()
    await window.getByRole('menuitemradio', { name: '视频' }).click()
    const prompt = draft.locator('.card2d-field')
    await prompt.fill('海边的灯塔')
    await expect(draft.locator('.card2d-estimate')).toHaveText('¥1.00')
    await coverRuns(window)
    const covered = () => window.locator('.card2d.selected .card2d-run').evaluate(underConversation)
    await expect.poll(covered).toBe(true)
    await window.keyboard.down('Enter')
    await window.keyboard.down('Enter') // Holding the key is not a second press.
    await window.keyboard.up('Enter')
    await expect(line).toHaveCount(0)
    await expect.poll(covered).toBe(false)
    await expect(prompt).toBeFocused()
    await expect(prompt).toHaveValue('海边的灯塔')
    await expect(window.locator('.node')).toHaveCount(0)
    expect(runs).toBe(0)
    await window.keyboard.press('Enter')
    const made = window.locator('.node.selected')
    await expect(made.locator('video')).toBeVisible()
    expect(runs).toBe(1)

    await window.keyboard.press('/')
    await expect(line).toHaveValue('留到下一轮')
    await line.evaluate((field: HTMLElement) => field.blur())
    await expect(made.locator('.card2d-estimate')).toHaveText('¥1.00')
    await expect.poll(covered).toBe(true)
    const key = process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter'
    await window.keyboard.press(key)
    await expect(line).toHaveCount(0)
    await expect.poll(covered).toBe(false)
    expect(runs).toBe(1)
    await window.keyboard.press(key)
    await expect(made.getByRole('button', { name: '浏览全部 2 个结果' })).toBeVisible()
    expect(runs).toBe(2)

    // Holding Enter can repeat a native click. Space clicks on release. Either way the button keeps the focus.
    await expect(made.locator('.card2d-estimate')).toHaveText('¥1.00')
    const button = made.locator('button.card2d-run')
    for (const activation of ['Enter', 'Space']) {
      await window.keyboard.press('/')
      await expect(line).toBeFocused()
      await button.focus()
      await expect.poll(covered).toBe(true)
      await window.keyboard.down(activation)
      await window.keyboard.down(activation)
      await window.keyboard.up(activation)
      await expect(line).toHaveCount(0)
      await expect(button).toBeFocused()
      expect(runs).toBe(2)
    }
    await window.keyboard.press('Space')
    await expect(made.getByRole('button', { name: '浏览全部 3 个结果' })).toBeVisible()
    expect(runs).toBe(3)
  } finally {
    await app.close()
  }
})

test('a long conversation leaves the open minimap clear and grows back when it folds', async () => {
  const { app, window, say } = await beside()
  try {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1024, 640))
    await say('雾中灯塔，远处是海岸。\n'.repeat(30))
    await expect(endOf(window)).toBeVisible(TWO_RUNS)
    const talk = window.locator('.ask-panel')
    const bottom = () => talk.evaluate((el) => el.getBoundingClientRect().bottom)
    await window.getByRole('button', { name: /^展开小地图/ }).click()
    const map = window.getByRole('application', { name: '小地图' })
    await expect(map).toBeVisible()
    const top = await map.evaluate((el) => el.getBoundingClientRect().top)
    expect(await bottom()).toBeLessThan(top)
    await window.getByRole('button', { name: /^收起小地图/ }).click()
    await expect(map).toHaveCount(0)
    await expect.poll(bottom).toBeGreaterThan(top)
  } finally {
    await app.close()
  }
})

test('what the agent adds to the sample board lands with its control row clear of the zoom pill', async () => {
  const app = await launch(undefined, FAKE_AGENT)
  try {
    const window = await app.firstWindow()
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1600, 1000))
    await expect.poll(() => window.evaluate(() => [innerWidth, innerHeight])).toEqual([1600, 1000])
    await openSample(window)
    // Opening the board reloads the page, which a CI runner takes 5 to 6 s to draw this big (as its first load).
    await expect(window.getByText('已导入「示例项目」')).toBeVisible({ timeout: 15_000 })
    await stillCamera(window)
    await window.keyboard.press('/')
    const line = window.getByRole('textbox', { name: '对小派说' })
    await line.fill('画一只猫')
    await line.press('Enter')
    await expect(endOf(window)).toBeVisible()
    await stillCamera(window)
    await expect(window.locator(WRONG)).toHaveCount(0)
    const made = window.locator('.node', { hasText: '画一只猫' })
    await made.click()
    await expect(made.locator('.card2d-run')).toBeVisible()
    await stillCamera(window)
    const [card, pill] = [await made.locator('.card2d-stack').boundingBox(), await window.locator('.zoom-cluster').boundingBox()]
    if (!card || !pill) throw new Error('no card or no zoom pill')
    const meets =
      card.x < pill.x + pill.width && pill.x < card.x + card.width && card.y < pill.y + pill.height && pill.y < card.y + card.height
    expect(meets).toBe(false)
  } finally {
    await app.close()
  }
})

test('what the agent made is in sight and clear of the conversation, and Escape on the canvas closes that', async () => {
  const app = await launch(undefined, FAKE_AGENT)
  try {
    const window = await app.firstWindow()
    // A picture in the middle, so the agent's goes somewhere around it.
    await makePicture(window, [0.5, 0.45], '海边的小屋')
    await window.keyboard.press('Escape')
    // Off the canvas's middle, where the new picture may come: hovered, a card shows its control row too.
    await window.mouse.move(700, 24)
    await window.keyboard.press('/')
    const line = window.getByRole('textbox', { name: '对小派说' })
    await line.fill('雾中灯塔')
    await line.press('Enter')
    await expect(endOf(window)).toBeVisible()
    await expect(window.locator(WRONG)).toHaveCount(0)
    await expect(window.locator('.node')).toHaveCount(2)
    await stillCamera(window)
    const made = await window.locator('.node', { hasText: '雾中灯塔' }).locator('.card2d-stack').boundingBox()
    const [shown, size] = [
      await window.locator('.ask-panel').boundingBox(),
      await window.evaluate(() => ({ w: innerWidth, h: innerHeight })),
    ]
    if (!made || !shown) throw new Error('no picture or no line')
    const inside = made.x >= 0 && made.y >= 0 && made.x + made.width <= size.w && made.y + made.height <= size.h
    const covered =
      made.x < shown.x + shown.width && shown.x < made.x + made.width && made.y < shown.y + shown.height && shown.y < made.y + made.height
    expect({ inside, covered }).toEqual({ inside: true, covered: false })

    // The canvas has the keys once the line lets go of them; Escape there folds the line, as nothing else is open.
    await line.evaluate((field: HTMLElement) => field.blur())
    await window.keyboard.press('Escape')
    await expect(line).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('小派 at work is told in its conversation and, closed, by its button, and not in the bar of the other agents', async () => {
  const app = await launch(undefined, FAKE_AGENT)
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    const atWork = window.locator('.at-work')
    await expect(atWork.getByRole('button', { name: /^Agent：/ })).toHaveCount(0)
    await window.keyboard.press('/')
    const line = window.getByRole('textbox', { name: '对小派说' })
    // The fake agent holds a turn asked this until it is stopped.
    await line.fill('用本机画一张插画，等到停止')
    await line.press('Enter')
    const waiting = window.locator('[data-agent-progress="prompt"]')
    await expect(waiting).toContainText('正在想怎么做')
    await expect(window.locator('.talk-spending')).toContainText('用时')
    // It works beside the person: the line they type in keeps the keys.
    await expect(line).toBeFocused()
    await line.press('Escape')
    await expect(line).toHaveCount(0)
    const item = window.getByRole('button', { name: '问小派', exact: true })
    await expect(item).toHaveAttribute('data-tip', /^小派正在做：/)
    await expect(item.locator('.menu-news')).toBeVisible()
    await expect(atWork.getByRole('button', { name: /^Agent：/ })).toHaveCount(0)
    await item.click()
    await expect(line).toBeFocused()
    await stop(window)
  } finally {
    await app.close()
  }
})

test('in 全部审核 the agent asks with a plan, and does the line the person leaves in and not the one struck off', async () => {
  const { app, window, line, say, call, modes, inModes, question, answers } = await beside()
  try {
    await say('你好')
    await expect(endOf(window)).toBeVisible()
    const before = await window.locator('.node').count()
    await inModes(() => modes.getByRole('radio', { name: '全部审核' }).click())
    const calls: [string, object][] = ['灯塔', '海鸥'].map((prompt) => ['create_pictures', { pictures: [{ prompt }] }])
    const lines = calls.map(([tool, args]) => ({ tool, args }))
    // Try both in the same script: another prompt from the person would lift the refusal.
    await call(['propose_plan', { summary: '先加两张图', lines }], ...calls)

    await expect(question).toContainText('先加两张图')
    // Closed, its button says that it waits, at every width.
    await line.press('Escape')
    const ask = window.getByRole('button', { name: '等你决定，问小派', exact: true })
    for (const width of [1440, 1280, 480]) {
      await app.evaluate(({ BrowserWindow }, w) => {
        const main = BrowserWindow.getAllWindows()[0]!
        main.setMinimumSize(360, 600)
        main.setContentSize(w, 720)
      }, width)
      await expect.poll(() => window.evaluate(() => innerWidth)).toBe(width)
      await expect(ask.getByText('等你')).toBeInViewport({ ratio: 1 })
    }
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1280, 720))
    await ask.click()
    await expect(window.locator('.node')).toHaveCount(before)
    const second = question.getByRole('checkbox').nth(1)
    await second.press('Space')
    await expect(second).not.toBeChecked()
    const allow = answers.getByRole('button', { name: '允许添加图片' })
    await allow.press('Enter')
    await expect(answers).toContainText('回车不会回答，请点按钮，或按空格')
    await expect(window.locator('.node')).toHaveCount(before)
    await allow.press('Space')

    await expect(question).toHaveCount(0)
    await expect(window.locator('.node')).toHaveCount(before + 1)

    await line.press('Escape')
    // The first card may appear before the second call reaches the gate. Wait for that call's own outcome.
    await openSidebar(window)
    await window.getByRole('button', { name: '活动', exact: true }).click()
    const task = window.getByRole('region', { name: '任务详情' })
    await expect(task).toContainText('小派说：这次调用未获同意。')
    const declined = task.getByRole('listitem').filter({ hasText: '未同意' })
    await declined.getByRole('button', { name: '详情' }).click()
    await declined.getByRole('button', { name: '原始数据' }).click()
    await expect(declined).toContainText('海鸥')
    await window.keyboard.press('Escape')
    await expect(task).toHaveCount(0)
    await expect(window.locator('.node')).toHaveCount(before + 1)
    await expect(window.locator('.node').filter({ hasText: '灯塔' })).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('in 自动 the agent asks before it spends, saying how much, and goes on by itself after the yes', async () => {
  const { app, window, call, question, answers } = await beside()
  try {
    await call(...PAID)
    await expect(question).toContainText('¥1.00')
    const clip = window.locator(CLIP)
    await expect(clip).toHaveCount(0)
    await answers.getByRole('button', { name: /^允许生成，最多 ¥/ }).click()
    await expect(clip).toBeVisible()
  } finally {
    await app.close()
  }
})

test('全部放行 for an hour is let through by the system’s dialog, asks nothing, and at one press the agent asks again', async () => {
  const { app, window, call, modes, inModes, question } = await beside()
  try {
    // A picture of its own would take the name p1 from the paid one.
    await call(['canvas_view', {}])
    await expect(endOf(window)).toBeVisible()
    await answerWith(app, '全部放行')
    const loosen = window.getByRole('button', { name: '让「小派」全部放行' })
    await inModes(async () => {
      await modes.getByRole('radio', { name: '全部放行' }).click()
      await expect(loosen).toBeVisible()
      await window.getByRole('button', { name: '取消', exact: true }).click()
      await expect(loosen).toHaveCount(0)
      await modes.getByRole('radio', { name: '全部放行' }).click()
      await window.getByRole('radio', { name: '1 小时' }).click()
      await loosen.click()
      await expect(modes.getByRole('radio', { name: '全部放行' })).toBeChecked()
    })
    expect(await answered(app)).toEqual([expect.stringContaining('让「小派」全部放行？')])

    await call(...PAID)
    await expect(window.locator(CLIP)).toBeVisible()
    await expect(question).toHaveCount(0)

    await window.getByRole('button', { name: /^小派：全部放行，还剩 .*，改回「自动」$/ }).click()
    await call(['generate', { items: ['p1'] }])
    await expect(question).toBeVisible()
  } finally {
    await app.close()
  }
})
