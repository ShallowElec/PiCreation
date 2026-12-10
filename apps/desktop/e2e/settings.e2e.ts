import { fileURLToPath } from 'node:url'
import { expect } from '@playwright/test'
import { cameraOf, launch, makePicture, node, stillCamera, test } from './app'

/**
 * Each place beside the canvas, by its icon in the ✦ row, with its sections in the order its side list shows them, or
 * its tabs: the 模型库's; a place of one page has neither. 插件 lays out its own tabs and pages (plugins.e2e.ts).
 */
const PLACES: [string, string[]][] = [
  ['模型库', ['模型', '下载', '发现']],
  ['引擎与平台', []],
  ['设置', ['通用', '画布与输入', '外观与动画', '新图片默认值', '快捷键', '网络', 'Agent']],
]

test('every place opens from its icon, and every section of it from its side list with its heading', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.getByRole('button', { name: '页面' }).click()
    for (const [place, sections] of PLACES) {
      await test.step(place, async () => {
        // An icon's name goes on to say what is new there, such as the engines' new log lines.
        await window
          .locator('.unfold')
          .getByRole('button', { name: new RegExp(`^${place}(：|$)`) })
          .click()
        const page = window.getByRole('region', { name: place })
        await expect(page.getByRole('heading', { level: 1 })).toHaveText(place)
        const tabbed = place === '模型库'
        const list = page.locator('.place-nav-group')
        const entry = (name: string) =>
          tabbed ? page.getByRole('tab', { name, exact: true }) : list.getByRole('button', { name, exact: true })
        // As shown: a tab's hidden badge that holds its width for a count to come is not part of its name.
        if (!sections.length) await expect(page.locator('nav')).toHaveCount(0)
        else await expect(tabbed ? page.getByRole('tab') : list.getByRole('button')).toHaveText(sections, { useInnerText: true })
        for (const name of sections) {
          await entry(name).click()
          const shown = tabbed ? page.getByRole('tabpanel', { name }) : page.getByRole('heading', { level: 2, name, exact: true })
          await expect(shown).toBeVisible()
        }
      })
    }
  } finally {
    await app.close()
  }
})

test('every place has its heading and Esc 回到画布 at the same spots, so they stay put going from one to another', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.getByRole('button', { name: '页面' }).click()
    const spots = new Set<string>()
    for (const place of [...PLACES.map(([name]) => name), '插件']) {
      await window
        .locator('.unfold')
        .getByRole('button', { name: new RegExp(`^${place}(：|$)`) })
        .click()
      const page = window.getByRole('region', { name: place })
      await expect.poll(() => page.boundingBox()).toMatchObject({ x: 0 })
      const heading = await page.getByRole('heading', { level: 1 }).boundingBox()
      const back = await page.getByRole('button', { name: '回到画布' }).boundingBox()
      spots.add(`${heading?.x} ${back?.x}`)
    }
    expect([...spots]).toHaveLength(1)
  } finally {
    await app.close()
  }
})

test('settings slide the canvas off the window with nothing laid over it, and Escape slides it back as it was', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const canvas = window.locator('.canvas')
    await canvas.waitFor()
    const [w = 0, h = 0] = await window.evaluate(() => [innerWidth, innerHeight])
    await window.mouse.move(w / 2, h / 2)
    await window.mouse.wheel(0, -200)
    // The wheel's zoom eases in over frames; until it has begun, the camera stands still at the zoom it had.
    let camera = { x: 0, y: 0, z: 1 }
    await expect.poll(async () => (camera = await stillCamera(window)).z).not.toBe(1)

    await window.getByRole('button', { name: '页面' }).click()
    await window.getByRole('button', { name: '设置', exact: true }).click()
    const place = window.getByRole('region', { name: '设置' })
    // The place takes the window but for the band of the ✦ row, so nothing on its page scrolls under the row.
    const row = await window.locator('.corner').boundingBox()
    const top = row?.y ?? 0
    await expect.poll(() => place.boundingBox()).toEqual({ x: 0, y: 0, width: w, height: expect.any(Number) })
    const shown = await place.boundingBox()
    expect(shown && shown.height).toBeLessThanOrEqual(top)
    expect(shown && shown.height).toBeGreaterThan(h - 100)
    const box = await canvas.boundingBox()
    expect(box && box.x + box.width).toBeLessThanOrEqual(0)
    await expect(window.locator('.settings-scrim')).toHaveCount(0)

    await window.keyboard.press('Escape')
    await expect(place).toHaveCount(0)
    await expect.poll(() => canvas.boundingBox()).toEqual({ x: 0, y: 0, width: w, height: h })
    expect(await cameraOf(window)).toEqual(camera)
  } finally {
    await app.close()
  }
})

test('a setting found by search is changed in its row, and keeps its value and its 已修改 mark after a reload', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    const open = async () => {
      await window.locator('.canvas').waitFor()
      await window.getByRole('button', { name: '页面' }).click()
      await window.getByRole('button', { name: '设置', exact: true }).click()
    }
    await open()
    const place = window.getByRole('region', { name: '设置' })
    await place.getByRole('searchbox', { name: '搜索设置' }).fill('滚轮')
    await place.getByRole('list', { name: '搜索结果' }).getByRole('button').first().click()
    // The result opens the section that holds the row, another than the one shown, which slides in, and marks the row.
    await expect(place.getByRole('heading', { level: 2, name: '画布与输入', exact: true })).toBeVisible()
    const row = place.locator('.pref[data-setting="wheel"]')
    await expect(row).toHaveAttribute('data-found', 'true')
    await expect(row.getByText('已修改')).toHaveCount(0)
    await row.getByRole('radio', { name: '平移画布' }).click()
    await expect(row.getByText('已修改')).toBeVisible()

    await window.reload()
    await open()
    await place.locator('.place-nav-group').getByRole('button', { name: '画布与输入', exact: true }).click()
    await expect(row.getByRole('radio', { name: '平移画布' })).toHaveAttribute('aria-checked', 'true')
    await expect(row.getByText('已修改')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('a search result chosen keeps the search and its results, so the next is one click away', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.getByRole('button', { name: '页面' }).click()
    await window.getByRole('button', { name: '设置', exact: true }).click()
    const place = window.getByRole('region', { name: '设置' })
    const field = place.getByRole('searchbox', { name: '搜索设置' })
    await field.fill('星空')
    await place.getByRole('list', { name: '搜索结果' }).getByRole('button').first().click()
    await expect(place.locator('.pref[data-setting="sky"]')).toHaveAttribute('data-found', 'true')
    await expect(field).toHaveValue('星空')
    await expect(place.getByRole('list', { name: '搜索结果' })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('Escape after a search result was clicked empties the search and stays in settings', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.getByRole('button', { name: '页面' }).click()
    await window.getByRole('button', { name: '设置', exact: true }).click()
    const place = window.getByRole('region', { name: '设置' })
    const field = place.getByRole('searchbox', { name: '搜索设置' })
    await field.fill('星空')
    await place.getByRole('list', { name: '搜索结果' }).getByRole('button').first().click()
    await window.keyboard.press('Escape')
    await expect(field).toHaveValue('')
    await expect(place.getByRole('list', { name: '搜索结果' })).toHaveCount(0)
    await expect(place.getByRole('heading', { level: 1, name: '设置' })).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(place).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('只看已修改的 on a fresh home says every setting is at its default', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.getByRole('button', { name: '页面' }).click()
    await window.getByRole('button', { name: '设置', exact: true }).click()
    const place = window.getByRole('region', { name: '设置' })
    await place.getByRole('button', { name: /^只看已修改的/ }).click()
    await expect(place.getByText('所有设置都是默认值。')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('只看已修改的 shows an upstream whose download source was picked, marked 已修改', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.getByRole('button', { name: '页面' }).click()
    await window.getByRole('button', { name: '设置', exact: true }).click()
    const place = window.getByRole('region', { name: '设置' })
    await place.locator('.place-nav-group').getByRole('button', { name: '网络', exact: true }).click()
    const row = place.locator('.pref', { hasText: 'Hugging Face' })
    await row.getByRole('radio', { name: /^hf-mirror/ }).click()
    await expect(row.getByText('已修改')).toBeVisible()
    await place.getByRole('button', { name: /^只看已修改的/ }).click()
    await expect(place.locator('.only-modified .pref', { hasText: 'Hugging Face' })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('the switch for share links on the local network, found by search, opens the share card over the canvas', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.getByRole('button', { name: '页面' }).click()
    await window.getByRole('button', { name: '设置', exact: true }).click()
    const place = window.getByRole('region', { name: '设置' })
    await place.getByRole('searchbox', { name: '搜索设置' }).fill('局域网')
    await place
      .getByRole('list', { name: '搜索结果' })
      .getByRole('button', { name: /^允许局域网打开分享链接/ })
      .click()
    await expect(place).toHaveCount(0)
    const card = window.getByRole('dialog', { name: '分享链接' })
    await expect(card.getByRole('switch', { name: '允许局域网打开分享链接' })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('a search for 访问令牌 finds the external agents’ tokens, and choosing one opens 外部 Agent at them', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.getByRole('button', { name: '页面' }).click()
    await window.getByRole('button', { name: '设置', exact: true }).click()
    const place = window.getByRole('region', { name: '设置' })
    await place.getByRole('searchbox', { name: '搜索设置' }).fill('访问令牌')
    const hits = place.getByRole('list', { name: '搜索结果' })
    await expect(hits.getByRole('button', { name: /^新建访问令牌/ })).toBeVisible()
    await hits.getByRole('button', { name: /^已发出的令牌/ }).click()
    const plugins = window.getByRole('region', { name: '插件' })
    await expect(plugins.getByRole('heading', { level: 2, name: '外部 Agent' })).toBeVisible()
    await expect(plugins.getByRole('heading', { level: 3, name: '已发出的令牌' })).toBeInViewport()
  } finally {
    await app.close()
  }
})

test('the default model is one picker showing the model new pictures get, picked in its menu', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.getByRole('button', { name: '页面' }).click()
    await window.getByRole('button', { name: '设置', exact: true }).click()
    const place = window.getByRole('region', { name: '设置' })
    await place.locator('.place-nav-group').getByRole('button', { name: '新图片默认值', exact: true }).click()
    const chip = place.locator('.pref[data-setting="model"]').locator('.chip')
    await expect(chip).toHaveCount(1)
    const shown = (await chip.textContent()) ?? ''
    expect(shown).not.toBe('选择模型')
    await chip.click()
    await expect(window.getByRole('menuitemradio', { name: shown, checked: true })).toBeVisible()
  } finally {
    await app.close()
  }
})

/** Settings opened in a window too short for a section of nine rows, so the last of them starts below the fold. */
async function shortSettings(app: Awaited<ReturnType<typeof launch>>) {
  const window = await app.firstWindow()
  await window.locator('.canvas').waitFor()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1200, 480))
  await window.getByRole('button', { name: '页面' }).click()
  await window.getByRole('button', { name: '设置', exact: true }).click()
  return window.getByRole('region', { name: '设置' })
}

test('a setting found by search in another section is brought into view once its section has slid in', async () => {
  const app = await launch()
  try {
    const place = await shortSettings(app)
    await place.getByRole('searchbox', { name: '搜索设置' }).fill('星光粒子')
    await place.getByRole('list', { name: '搜索结果' }).getByRole('button').first().click()
    await expect(place.getByRole('heading', { level: 2, name: '外观与动画', exact: true })).toBeVisible()
    const row = place.locator('.pref[data-setting="still.sparkle"]')
    await expect(row).toHaveAttribute('data-found', 'true')
    await expect(row).toBeInViewport()
  } finally {
    await app.close()
  }
})

test('a section scrolled down slides out from where it shows when another is chosen', async () => {
  const app = await launch()
  try {
    const place = await shortSettings(app)
    await place.locator('.place-nav-group').getByRole('button', { name: '外观与动画', exact: true }).click()
    const row = place.locator('.pref[data-setting="still.sparkle"]')
    await expect(row).toBeVisible()
    await expect(place.locator('.place-page.leaving')).toHaveCount(0)
    const scrolled = await place.evaluate((el) => {
      el.scrollTo({ top: el.scrollHeight })
      return el.scrollTop
    })
    expect(scrolled).toBeGreaterThan(100)
    // How far the row is from where it showed on the first frame of the slide, but for the slide's own move.
    const moved = await row.evaluate(async (el) => {
      const before = el.getBoundingClientRect().top
      const button = [...document.querySelectorAll<HTMLElement>('.place-nav-group button')].find((b) => b.textContent === '通用')
      button?.click()
      await new Promise(requestAnimationFrame)
      const page = el.closest('.place-page')
      const translate = page ? getComputedStyle(page).translate : 'none'
      const slid = translate === 'none' ? 0 : parseFloat(translate.split(' ')[1] ?? '0')
      return { leaving: !!page?.classList.contains('leaving'), by: el.getBoundingClientRect().top - slid - before }
    })
    expect(moved.leaving).toBe(true)
    expect(Math.abs(moved.by)).toBeLessThan(2)
  } finally {
    await app.close()
  }
})

test('on a fresh home, the WebUI the person would run themselves shows 未连接, and says why only once asked to connect', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.getByRole('button', { name: '页面' }).click()
    await window
      .locator('.unfold')
      .getByRole('button', { name: /^引擎与平台/ })
      .click()
    const card = window.getByRole('region', { name: '引擎与平台' }).locator('.engine-card', { hasText: 'AUTOMATIC1111' })
    await expect(card.locator('.ui-status')).toHaveText('未连接')
    await expect(card).not.toContainText('可运行')
    await expect(card).not.toContainText('无法连接')
    await card.getByRole('button', { name: '连接', exact: true }).click()
    await expect(card.getByLabel('WebUI 地址')).toBeVisible()
    await expect(card).toContainText('无法连接')
  } finally {
    await app.close()
  }
})

test('an engine’s card opens its log, and a platform’s card takes a key once the platform does', async () => {
  const app = await launch(undefined, { PICREATION_PLUGIN_DIRS: fileURLToPath(new URL('fixtures/platforms', import.meta.url)) })
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.5], '雾中灯塔')
    await expect(node(window, '雾中灯塔')).toBeVisible()
    await window.getByRole('button', { name: '页面' }).click()
    await window
      .locator('.unfold')
      .getByRole('button', { name: /^引擎与平台/ })
      .click()
    const place = window.getByRole('region', { name: '引擎与平台' })

    const engine = place.locator('.engine-card', { hasText: '演示引擎' })
    await engine.getByRole('button', { name: '日志', exact: true }).click()
    await expect(engine.getByRole('log').locator('.log-line', { hasText: '雾中灯塔' })).toBeVisible()

    const platform = place.locator('.engine-card', { hasText: '测试平台' })
    await expect(platform.getByText('需密钥')).toBeVisible()
    const key = platform.getByLabel('API 密钥')
    await key.fill('good-0123456789')
    await key.press('Enter')
    await expect(platform.getByText('密钥有效')).toBeVisible()
    await expect(platform.getByText('余额')).toBeVisible()
    await platform.getByRole('button', { name: '显示末四位' }).click()
    await expect(platform.getByText('•••• 6789')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('a platform that cannot be reached keeps its card in the grid with 未连接, over nothing else on the page', async () => {
  const app = await launch(undefined, { PICREATION_PLUGIN_DIRS: fileURLToPath(new URL('fixtures/platforms', import.meta.url)) })
  try {
    const window = await app.firstWindow()
    await window.getByRole('button', { name: '页面' }).click()
    await window
      .locator('.unfold')
      .getByRole('button', { name: /^引擎与平台/ })
      .click()
    const place = window.getByRole('region', { name: '引擎与平台' })
    const platform = place.locator('.engine-card', { hasText: '测试平台' })
    const key = platform.getByLabel('API 密钥')
    await key.fill('offline-0123456789')
    await key.press('Enter')
    await expect(platform.locator('.ui-status')).toHaveText('未连接')
    await expect(platform).toHaveCSS('position', 'static')
    const card = await platform.boundingBox()
    const grid = await place.locator('.engine-grid', { has: window.locator('.engine-card', { hasText: '测试平台' }) }).boundingBox()
    expect(card && grid && card.y >= grid.y && card.y + card.height <= grid.y + grid.height + 1).toBe(true)
    // An engine's button stays the one a click lands on.
    await place.locator('.engine-card', { hasText: '演示引擎' }).getByRole('button', { name: '日志', exact: true }).click({ timeout: 5000 })
  } finally {
    await app.close()
  }
})
