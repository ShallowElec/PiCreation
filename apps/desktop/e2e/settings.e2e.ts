import { copyFile, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect } from '@playwright/test'
import { cameraOf, launch, makePicture, newHome, node, openCurrentProject, stillCamera, test, unfoldPlaces } from './app'

/**
 * Each place beside the canvas, by its icon in the ✦ row, with its sections in the order its side list shows them, or
 * its tabs: the 模型库's; a place of one page has neither. 插件 lays out its own tabs and pages (plugins.e2e.ts).
 */
const PLACES: [string, string[]][] = [
  ['模型库', ['模型', '获取模型', '下载队列']],
  ['引擎与平台', []],
  ['设置', ['通用', '画布与输入', '外观与动画', '新图片默认值', '快捷键', '网络', 'Agent', '外部 Agent']],
]

test('every place opens from its icon, and every section of it from its side list with its heading', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await unfoldPlaces(window)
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
    await unfoldPlaces(window)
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

    await unfoldPlaces(window)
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
      await unfoldPlaces(window)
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
    await openCurrentProject(window)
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
    await unfoldPlaces(window)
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
    await unfoldPlaces(window)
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
    await unfoldPlaces(window)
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
    await unfoldPlaces(window)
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
    await unfoldPlaces(window)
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
    await unfoldPlaces(window)
    await window.getByRole('button', { name: '设置', exact: true }).click()
    const place = window.getByRole('region', { name: '设置' })
    await place.getByRole('searchbox', { name: '搜索设置' }).fill('访问令牌')
    const hits = place.getByRole('list', { name: '搜索结果' })
    await expect(hits.getByRole('button', { name: /^新建访问令牌/ })).toBeVisible()
    await hits.getByRole('button', { name: /^已发出的令牌/ }).click()
    await expect(place.getByRole('heading', { level: 2, name: '外部 Agent' })).toBeVisible()
    await expect(place.getByRole('heading', { level: 3, name: '已发出的令牌' })).toBeInViewport()
  } finally {
    await app.close()
  }
})

test('the default model is one picker showing the model new pictures get, picked in its menu', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await unfoldPlaces(window)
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
  await unfoldPlaces(window)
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
    await unfoldPlaces(window)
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

test('engine performance keeps other hardware folded and links the same-test comparison to its source', async () => {
  const app = await launch()
  try {
    const window = await app.firstWindow()
    await unfoldPlaces(window)
    await window
      .locator('.unfold')
      .getByRole('button', { name: /^引擎与平台/ })
      .click()
    const card = window.locator('.engine-card', { has: window.getByRole('heading', { name: 'Tela', exact: true }) })
    await expect(card.getByRole('link', { name: '上游测试' })).toHaveCount(0)
    await card.getByRole('button', { name: '性能详情', exact: true }).press('Enter')
    await expect(card.getByRole('button', { name: '收起性能详情' })).toHaveAttribute('aria-expanded', 'true')
    const other = card.getByRole('list', { name: '其他硬件记录' })
    await expect(other).toBeHidden()
    const reveal = card.getByRole('button', { name: /^其他硬件记录/ })
    if (await reveal.isVisible()) {
      await reveal.click()
      await expect(other).toBeVisible()
    }
    const pair = card.getByRole('listitem').filter({ hasText: '同组测试' })
    await expect(pair).toContainText('ComfyUI')
    await expect(pair).toContainText('热启动用时')
    await expect(pair).toContainText('26.8 秒')
    await expect(pair).toContainText('INT8 ConvRot')
    await expect(pair).toContainText('4 位 Qwen3-VL')
    await expect(pair.getByRole('link', { name: '上游测试' })).toHaveAttribute('href', /^https:\/\/github\.com\/sfumato-ai\/tela\//)
    await card.getByRole('button', { name: '收起性能详情' }).click()
    await expect(pair).toBeHidden()
  } finally {
    await app.close()
  }
})

test('Tela offers installation until connected and lists its own models alongside SGLang Diffusion', async () => {
  const app = await launch()
  const server = createServer((req, res) => {
    const data =
      req.url === '/tela/v1/models'
        ? [{ id: 'still.safetensors', family: 'h3', capabilities: { image: true } }]
        : [
            { id: 'paint', task_type: 'T2I' },
            { id: 'film', task_type: 'T2V' },
          ]
    res.setHeader('content-type', 'application/json').end(JSON.stringify({ data }))
  })
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('expected a loopback port')
    const window = await app.firstWindow()
    await unfoldPlaces(window)
    await window
      .locator('.unfold')
      .getByRole('button', { name: /^引擎与平台/ })
      .click()
    const card = (name: string) => window.locator('.engine-card', { has: window.getByRole('heading', { name, exact: true }) })
    const tela = card('Tela')
    const install = tela.getByRole('button', { name: /^安装/ })
    await expect(install).toBeVisible()
    if ((await install.getAttribute('aria-disabled')) === 'true') await expect(install).toHaveAttribute('aria-description', /^不支持：.+/)
    else {
      await expect(install).toBeEnabled()
      await expect(install).toContainText(/\d+(\.\d+)? [MG]B/)
    }
    for (const [name, prefix, action] of [
      ['Tela', 'tela', '连接'],
      ['SGLang Diffusion', 'sglang', '版本与设置'],
    ] as const) {
      await card(name).getByRole('button', { name: action, exact: true }).click()
      const field = card(name).getByLabel(`${name} 地址`, { exact: true })
      await field.fill(`http://127.0.0.1:${address.port}/${prefix}`)
      await field.press('Enter')
      await expect(card(name)).toContainText('可运行')
    }
    await expect(tela).toContainText('1 个模型')
    await expect(tela).toContainText('自行安装')
    await expect(install).toBeHidden()
    await expect(card('SGLang Diffusion')).toContainText('2 个模型')
  } finally {
    server.close()
    await app.close()
  }
})

// Opt in on a compatible NVIDIA workstation with the official Linux x64 cu134 tarball, without downloading weights.
test('Tela installs in one click, offers MiniMax-H3 and reopens its real server until removed', async () => {
  const archive = process.env['PICREATION_TELA_CUDA_ARCHIVE'] ?? ''
  test.skip(!archive || process.platform !== 'linux' || process.arch !== 'x64', 'Set PICREATION_TELA_CUDA_ARCHIVE on Linux x64')
  expect(isAbsolute(archive), 'PICREATION_TELA_CUDA_ARCHIVE must be an absolute path').toBe(true)
  test.slow() // Two Electron launches, a 504 MB digest, extraction and two native server starts.
  const home = newHome()
  const cache = join(home, 'user-data', 'plugins', 'picreation.diffusion-servers', 'tela', 'downloads')
  await mkdir(cache, { recursive: true })
  await copyFile(archive, join(cache, 'tela-linux-x86_64-cu134.tar.gz'))
  for (const first of [true, false]) {
    const app = await launch(home)
    try {
      const window = await app.firstWindow()
      await unfoldPlaces(window)
      await window
        .locator('.unfold')
        .getByRole('button', { name: /^引擎与平台/ })
        .click()
      const card = window.locator('.engine-card', { has: window.getByRole('heading', { name: 'Tela', exact: true }) })
      const install = card.getByRole('button', { name: /^安装/ })
      if (first) {
        // Only the recommended build is cached. Never fetch the fallback on an older driver.
        await expect(card.locator('.engine-chips')).toContainText('CUDA 13.4')
        await install.click()
      }
      await expect(card).toContainText(/PiCreation 安装|安装失败|启动失败|未启动/, { timeout: 45_000 })
      await expect(card).toContainText('PiCreation 安装')
      await expect(card).toContainText('缺少模型')
      await expect(install).toBeHidden()
      if (first) {
        await card.getByRole('button', { name: '获取模型', exact: true }).click()
        const library = window.getByRole('region', { name: '模型库' })
        await expect(library.getByRole('tab', { name: '获取模型' })).toHaveAttribute('aria-selected', 'true')
        const offer = library.locator('.models-offered .library-item', { hasText: 'MiniMax-H3 Ref2VA' }).first()
        await expect(offer).toBeInViewport()
        await expect(offer.getByRole('button', { name: '下载', exact: true })).toBeEnabled()
      } else {
        await card.getByRole('button', { name: '版本与设置', exact: true }).click()
        await card.getByRole('button', { name: '删除', exact: true }).click()
        await expect(install).toBeEnabled()
        await expect(card).not.toContainText('PiCreation 安装')
      }
    } finally {
      await app.close()
    }
  }
})

const NCNN_CORE = [
  'zimage-ncnn-vulkan-20260626-linux.zip',
  'qwenimage-ncnn-vulkan-20261010-linux.zip',
  'h3image-ncnn-vulkan-20261118-linux.zip',
  'h3-ncnn-vulkan-20261222-linux.zip',
]

// Opt in with the four official Linux x64 ZIPs. RIFE includes weights, so it must stay a separate download.
test('NCNN installs in one click without models, survives a restart and can be removed', async () => {
  const archives = process.env['PICREATION_NCNN_ARCHIVES'] ?? ''
  test.skip(!archives || process.platform !== 'linux' || process.arch !== 'x64', 'Set PICREATION_NCNN_ARCHIVES on Linux x64')
  expect(isAbsolute(archives), 'PICREATION_NCNN_ARCHIVES must be an absolute directory').toBe(true)
  test.slow() // Two Electron launches and four real archive verifications and extractions.
  const home = newHome()
  const cache = join(home, 'user-data', 'plugins', 'picreation.backend-ncnn', 'downloads')
  await mkdir(cache, { recursive: true })
  for (const file of NCNN_CORE) await copyFile(join(archives, file), join(cache, file))
  for (const first of [true, false]) {
    const app = await launch(home)
    try {
      const window = await app.firstWindow()
      await unfoldPlaces(window)
      await window
        .locator('.unfold')
        .getByRole('button', { name: /^引擎与平台/ })
        .click()
      const card = window.locator('.engine-card', { has: window.getByRole('heading', { name: 'NCNN 本地引擎', exact: true }) })
      const install = card.getByRole('button', { name: /^安装/ })
      if (first) await install.click()
      // The first click verifies, extracts and launches all four real tools.
      await expect(card).toContainText('PiCreation 安装', { timeout: 30_000 })
      await expect(card).toContainText('缺少模型')
      await expect(install).toBeHidden()
      if (first) {
        await card.getByRole('button', { name: '获取模型', exact: true }).click()
        const library = window.getByRole('region', { name: '模型库' })
        await expect(library.getByRole('tab', { name: '获取模型' })).toHaveAttribute('aria-selected', 'true')
        const group = library.locator('.models-offered .settings-group', { has: window.getByRole('heading', { name: /NCNN 本地引擎/ }) })
        const offers = group.locator('.library-item')
        await expect(offers.first().locator('.library-name')).toContainText('Z-Image Turbo')
        const download = offers.first().getByRole('button', { name: '下载', exact: true })
        await expect(download).toBeInViewport()
        await expect(download).toBeEnabled()
        for (const name of [/^Qwen-Image 2\.1/, /^MiniMax-H3(?!-Image)/, /^RIFE 4\.6/]) {
          await expect(group.locator('.library-name', { hasText: name }).first()).toBeVisible()
        }
        await expect(offers.filter({ hasNot: window.getByText('未安装', { exact: true }) })).toHaveCount(0)
        await library.getByRole('tab', { name: /^下载队列/ }).click()
        const queue = library.getByRole('region', { name: '下载队列', exact: true })
        await expect(queue).toBeVisible()
        await expect(queue.locator('.download:not(.done)')).toHaveCount(0)
      } else {
        await card.getByRole('button', { name: '版本与设置', exact: true }).click()
        await card.getByRole('button', { name: '删除', exact: true }).click()
        await expect(install).toBeEnabled()
        await expect(card).not.toContainText('PiCreation 安装')
      }
    } finally {
      await app.close()
    }
  }
})

/** Seed only the download cache, so the real queue still verifies and installs each requested archive. */
async function mediaHome(plugin: string, files: string[]) {
  const fixtures = process.env['PICREATION_MEDIA_FIXTURES'] ?? ''
  test.skip(!fixtures || process.platform !== 'linux' || process.arch !== 'x64', 'Set PICREATION_MEDIA_FIXTURES on Linux x64')
  expect(isAbsolute(fixtures), 'PICREATION_MEDIA_FIXTURES must be an absolute directory').toBe(true)
  test.slow() // Several native archive checks and extractions, or two Electron launches.
  const home = newHome()
  const cache = join(home, 'user-data', 'plugins', plugin, 'downloads')
  await mkdir(cache, { recursive: true })
  for (const file of files) await copyFile(join(fixtures, file), join(cache, file))
  return home
}

async function mediaEngine(app: Awaited<ReturnType<typeof launch>>, name: string) {
  const window = await app.firstWindow()
  await unfoldPlaces(window)
  await window
    .locator('.unfold')
    .getByRole('button', { name: /^引擎与平台/ })
    .click()
  const card = window.locator('.engine-card', { has: window.getByRole('heading', { name, exact: true }) })
  const library = window.getByRole('region', { name: '模型库' })
  const group = library.locator('.models-offered .settings-group', { has: window.getByRole('heading', { name }) })
  const offer = (model: string) => group.locator('.library-item', { has: window.locator('.library-name', { hasText: model }) })
  return { card, library, offer }
}

test('NCNN offers Real-ESRGAN and Real-CUGAN separately and holds both after their downloads', async () => {
  const home = await mediaHome('picreation.backend-ncnn', [
    ...NCNN_CORE,
    'realesrgan-ncnn-vulkan-20220424-ubuntu.zip',
    'realcugan-ncnn-vulkan-20220728-ubuntu.zip',
  ])
  const app = await launch(home)
  try {
    const { card, library, offer } = await mediaEngine(app, 'NCNN 本地引擎')
    await card.getByRole('button', { name: /^安装/ }).click()
    await expect(card).toContainText('缺少模型', { timeout: 30_000 })
    await card.getByRole('button', { name: '获取模型', exact: true }).click()
    const models = ['Real-ESRGAN', 'Real-CUGAN']
    const download = (model: string) => offer(model).getByRole('button', { name: '下载', exact: true })
    for (const model of models) await expect(download(model)).toBeEnabled()
    for (const model of models) {
      await download(model).click()
      // An engine-held model leaves 获取模型 once it joins the catalog.
      await expect(offer(model)).toHaveCount(0, { timeout: 30_000 })
    }
    await library.getByRole('tab', { name: '模型', exact: true }).click()
    for (const model of models) {
      const held = library.locator('.library-item', { hasText: model })
      await expect(held.getByRole('button', { name: '移除', exact: true })).toBeEnabled()
    }
  } finally {
    await app.close()
  }
})

test('audio.cpp installs its recommended CPU build, offers Kokoro without pulling weights and reopens until removed', async () => {
  const home = await mediaHome('picreation.diffusion-servers/audio-cpp', ['audio-v0.9.9-bin-ubuntu-x64-cpu-portable.tar.gz'])
  const dir = join(home, 'user-data', 'models', 'audio.cpp')
  const weight = 'dbs-tiger-dnr-f32.gguf'
  for (const first of [true, false]) {
    if (!first) {
      await mkdir(dir, { recursive: true })
      await copyFile(join(process.env['PICREATION_MEDIA_FIXTURES']!, weight), join(dir, weight))
    }
    const app = await launch(home)
    try {
      const { card, library, offer } = await mediaEngine(app, 'audio.cpp')
      await expect(card.getByRole('button', { name: '连接', exact: true })).toHaveCount(0)
      const install = card.getByRole('button', { name: /^安装/ })
      if (first) {
        await expect(card.locator('.engine-chips')).toContainText('CPU')
        await install.click()
      }
      await expect(card).toContainText('PiCreation 安装', { timeout: 30_000 })
      await expect(card).toContainText(first ? '缺少模型' : '1 个模型')
      await expect(install).toBeHidden()
      if (first) {
        await card.getByRole('button', { name: '获取模型', exact: true }).click()
        await expect(library.getByRole('tab', { name: '获取模型' })).toHaveAttribute('aria-selected', 'true')
        await expect(offer('Kokoro')).toBeInViewport()
        for (const model of ['Kokoro', 'ControlFoley', 'DBS-TIGER', 'Overtone', 'Qwen3-TTS', 'Cohere Transcribe']) {
          await expect(offer(model).getByRole('button', { name: '下载', exact: true })).toBeEnabled()
        }
        await library.getByRole('tab', { name: /^下载队列/ }).click()
        const queue = library.getByRole('region', { name: '下载队列', exact: true })
        await expect(queue).toBeVisible()
        await expect(queue.locator('.download:not(.done)')).toHaveCount(0)
      } else {
        await card.getByRole('button', { name: '版本与设置', exact: true }).click()
        await expect(card.getByLabel(/地址|API 密钥/)).toHaveCount(0)
        await card.getByRole('button', { name: '删除', exact: true }).click()
        await expect(install).toBeEnabled()
        await expect(card).not.toContainText('PiCreation 安装')
        expect((await stat(join(dir, weight))).size).toBe(4150052)
      }
    } finally {
      await app.close()
    }
  }
})

// Opt in with the official Linux x64 CPU tarball. The real queue verifies cached files too; no model is pulled.
test('Multimodal.cpp installs in one click, reopens its real server and keeps weights when removed', async () => {
  const archive = process.env['PICREATION_MULTIMODAL_CPU_ARCHIVE']
  test.skip(!archive || process.platform !== 'linux' || process.arch !== 'x64', 'Set PICREATION_MULTIMODAL_CPU_ARCHIVE on Linux x64')
  test.slow() // Two real Electron launches, a 124 MB digest, extraction and two native server starts.
  const home = newHome()
  const root = join(home, 'user-data', 'plugins', 'picreation.diffusion-servers', 'multimodal')
  const cache = join(root, 'downloads')
  await mkdir(cache, { recursive: true })
  await copyFile(archive!, join(cache, 'multimodal-v0.1.5-linux-x64-cpu.tar.gz'))
  // Even on NVIDIA workstations the primary button must select this fixture, never download the CUDA package.
  await symlink('/usr/bin/false', join(home, 'nvidia-smi'))
  const env = { PATH: `${home}:${process.env['PATH']}` }
  const retained = join(root, 'home', 'keep')
  for (const first of [true, false]) {
    const app = await launch(home, env)
    try {
      const window = await app.firstWindow()
      await unfoldPlaces(window)
      await window
        .locator('.unfold')
        .getByRole('button', { name: /^引擎与平台/ })
        .click()
      const card = window.locator('.engine-card', { has: window.getByRole('heading', { name: 'Multimodal.cpp', exact: true }) })
      if (first) {
        await expect(card).toContainText('CPU')
        await card.getByRole('button', { name: /^安装/ }).click()
      }
      await expect(card).toContainText(/PiCreation 安装|安装失败|启动失败|未启动/, { timeout: 45_000 })
      await expect(card).toContainText('PiCreation 安装')
      await expect(card).toContainText('缺少模型')
      if (first) {
        await writeFile(retained, 'model cache')
        await card.getByRole('button', { name: '获取模型' }).click()
        const offer = window.locator('.models-offered .library-item', { hasText: /Qwen Image|FLUX|Z-Image/i }).first()
        await expect(offer.getByRole('button', { name: '下载', exact: true })).toBeEnabled()
      } else {
        await card.getByRole('button', { name: '版本与设置' }).click()
        await card.getByRole('button', { name: '删除', exact: true }).click()
        await expect(card.getByRole('button', { name: /^安装/ })).toBeVisible()
        expect(await readFile(retained, 'utf8')).toBe('model cache')
      }
    } finally {
      await app.close()
    }
  }
})

test('Multimodal.cpp offers 安装 beside 连接 and leads a service without weights straight to 获取模型', async () => {
  const app = await launch()
  const device = { id: 'cpu' }
  const server = createServer((req, res) => {
    const json = (body: unknown) => res.setHeader('content-type', 'application/json').end(JSON.stringify(body))
    if (req.url === '/v1/system') json({ device, devices: [device] })
    else if (req.url === '/v1/models') {
      const entry = {
        id: 'qwen-image-2.1',
        name: 'Qwen Image 2.1',
        kind: 'image',
        device: device.id,
        pulled_precisions: [],
        precisions: [{ id: 'q4_k', available: true, missing_bytes: 80_000_000 }],
      }
      json({ object: 'list', data: [entry] })
    } else res.writeHead(404).end()
  })
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('expected a loopback port')
    const window = await app.firstWindow()
    await unfoldPlaces(window)
    await window
      .locator('.unfold')
      .getByRole('button', { name: /^引擎与平台/ })
      .click()
    const card = window.locator('.engine-card', { has: window.getByRole('heading', { name: 'Multimodal.cpp', exact: true }) })
    // The installer targets a release, not the loopback service. Inspect the offer without fetching the package.
    const install = card.getByRole('button', { name: /^安装/ })
    await expect(install).toBeVisible()
    if ((await install.getAttribute('aria-disabled')) === 'true') await expect(install).toHaveAttribute('aria-description', /^不支持：.+/)
    else await expect(install).toContainText(/\d+(\.\d+)? [MG]B/)
    await card.getByRole('button', { name: '连接', exact: true }).click()
    const field = card.getByLabel('Multimodal.cpp 地址', { exact: true })
    await field.fill(`http://127.0.0.1:${address.port}/v1`)
    await field.press('Enter')
    await card.getByRole('button', { name: '获取模型', exact: true }).click()
    const library = window.getByRole('region', { name: '模型库' })
    await expect(library.getByRole('tab', { name: '获取模型' })).toHaveAttribute('aria-selected', 'true')
    const offer = library.locator('.models-offered .library-item', { hasText: /Qwen Image 2\.1.*Q4_K/i })
    await expect(offer).toBeInViewport()
    await expect(offer.getByRole('button', { name: '下载', exact: true })).toBeEnabled()
  } finally {
    server.close()
    await app.close()
  }
})

test('Multimodal.cpp offers a missing precision for download and draws only with the installed, runnable one', async () => {
  const ncnn = process.platform === 'linux' && process.arch === 'x64' && !!process.env['PICREATION_MEDIA_FIXTURES']
  const app = await launch(ncnn ? await mediaHome('picreation.backend-ncnn', NCNN_CORE) : undefined)
  const model = { id: 'qwen-image-2.1', name: 'Qwen Image 2.1', kind: 'image' }
  const device = { id: 'cuda:0' }
  const side = { type: 'int', min: 64, max: 2048, step: 16, default: 512 }
  const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNoAAAAggCBd81ytgAAAABJRU5ErkJggg=='
  let request = ''
  let pulls = 0
  const server = createServer((req, res) => {
    if (req.url === '/v1/models/pull') pulls++
    const json = (body: unknown) => res.setHeader('content-type', 'application/json').end(JSON.stringify(body))
    if (req.url === '/v1/system') json({ device, devices: [device] })
    else if (req.url === '/v1/models') {
      const entry = {
        ...model,
        object: 'model',
        device: device.id,
        devices: [device.id],
        pulled: true,
        pulled_precisions: ['f32', 'bf16'],
        default_precision: 'bf16',
        precisions: [
          { id: 'f32', available: false },
          { id: 'bf16', available: true, missing_bytes: 0 },
          { id: 'q4_k', available: true, download_bytes: 100_000_000, missing_bytes: 80_000_000 },
        ],
      }
      json({ object: 'list', data: [entry] })
    } else if (req.url === `/v1/models/${model.id}`) {
      json({
        ...model,
        schema: 'multimodal.model.v1',
        route: '/v1/images/generations',
        tasks: ['t2i'],
        inputs: { prompt: { types: ['txt'], main: true } },
        params: { width: side, height: side, steps: { type: 'int', min: 1, max: 100, default: 12 }, seed: { type: 'int' } },
        outputs: { formats: ['png'], stream: true },
      })
    } else if (req.method === 'POST' && req.url === '/v1/images/generations') {
      req.setEncoding('utf8').on('data', (chunk: string) => {
        request += chunk
      })
      req.on('end', () => {
        res.setHeader('content-type', 'text/event-stream')
        res.end(`data: {"type":"image_generation.completed","b64_json":"${pixel}","format":"png"}\n\n`)
      })
    } else res.writeHead(404).end()
  })
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('expected a loopback port')
    const window = await app.firstWindow()
    await unfoldPlaces(window)
    const places = window.locator('.unfold')
    await places.getByRole('button', { name: /^引擎与平台/ }).click()
    if (ncnn) {
      const engine = window.locator('.engine-card', { has: window.getByRole('heading', { name: 'NCNN 本地引擎', exact: true }) })
      await engine.getByRole('button', { name: /^安装/ }).click()
      await expect(engine).toContainText('缺少模型', { timeout: 30_000 })
    }
    const card = window.locator('.engine-card', { has: window.getByRole('heading', { name: 'Multimodal.cpp', exact: true }) })
    await card.getByRole('button', { name: '版本与设置', exact: true }).click()
    const field = card.getByLabel('Multimodal.cpp 地址', { exact: true })
    await field.fill(`http://127.0.0.1:${address.port}/v1`)
    await field.press('Enter')
    await expect(card).toContainText('1 个模型')

    await places.getByRole('button', { name: /^模型库/ }).click()
    const library = window.getByRole('region', { name: '模型库' })
    await library.getByRole('tab', { name: '获取模型' }).click()
    const offer = library.locator('.models-offered .library-item', { hasText: /Qwen Image 2\.1.*Q4_K/i })
    await expect(offer.getByRole('button', { name: '下载', exact: true })).toBeEnabled()
    const group = library.locator('.models-offered .settings-group', { has: window.getByRole('heading', { name: 'Multimodal.cpp' }) })
    const compare = group.getByRole('button', { name: '比较本机方案', exact: true })
    await expect(compare).toHaveAttribute('aria-expanded', 'false')
    await compare.click()
    const panel = library.getByRole('group', { name: '本机运行方案', exact: true })
    const options = panel.getByRole('listitem')
    await expect(options).toHaveCount(ncnn ? 3 : 2)
    const ready = options.filter({ hasText: 'Multimodal.cpp' }).filter({ hasText: 'BF16' })
    await expect(ready).toContainText('GGUF')
    const missing = options.filter({ hasText: 'Q4_K' })
    await expect(missing).toContainText('80 MB')
    await expect(missing.getByRole('button', { name: '新建图片' })).toHaveCount(0)
    if (ncnn) await expect(options.filter({ hasText: 'NCNN' })).toContainText('BF16')
    // Neither a different GPU's small image nor a single diffusion step is a time for this picture.
    await expect(panel).not.toContainText(/F32|Turbo|100 MB|\d\s*秒|显存(?:峰值)?\s*[:：]?\s*\d/i)
    expect(pulls).toBe(0)

    await ready.getByRole('button', { name: '新建图片', exact: true }).click()
    await expect.poll(() => window.locator('.canvas').boundingBox()).toMatchObject({ x: 0 })
    const draft = window.locator('.draft-card')
    await expect(draft.locator('.card2d-field')).toBeInViewport()
    await expect(draft.getByRole('button', { name: '生成', exact: true })).toBeInViewport()
    await draft.locator('[data-tip^="模型："]').click()
    await window.getByRole('searchbox', { name: '搜索模型' }).fill(model.name)
    const choice = window.getByRole('menuitemradio', { name: model.name })
    await expect(choice).toHaveCount(1)
    await expect(choice).toContainText(/BF16/i)
    await expect(choice).toHaveAttribute('aria-checked', 'true')
    await choice.press('Escape')
    await draft.locator('.card2d-field').click()
    await window.keyboard.type('雾中灯塔')
    await window.keyboard.press('Enter')
    const image = node(window, '雾中灯塔').locator('.card2d-media img')
    await expect(image).toBeVisible()
    await expect.poll(() => image.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0)
    expect(JSON.parse(request) as unknown).toMatchObject({ model: 'qwen-image-2.1:bf16', prompt: '雾中灯塔', stream: true })
    expect(pulls).toBe(0)
  } finally {
    server.close()
    await app.close()
  }
})

test('an engine’s card opens its log, and a platform’s card takes a key once the platform does', async () => {
  const app = await launch(undefined, { PICREATION_PLUGIN_DIRS: fileURLToPath(new URL('fixtures/platforms', import.meta.url)) })
  try {
    const window = await app.firstWindow()
    await makePicture(window, [0.5, 0.5], '雾中灯塔')
    await expect(node(window, '雾中灯塔')).toBeVisible()
    await unfoldPlaces(window)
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
    await unfoldPlaces(window)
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
