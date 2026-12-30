import { assetUrl, type Session } from '@picreation/kernel/shared/api'
import { shotShows, shotVersions } from '@picreation/kernel/shared/shots'
import { storyShot } from '@picreation/kernel/shared/shotTable'
import { expect, type Page } from '@playwright/test'
import { launch, openSample, test } from './app'

async function rpc<T>(page: Page, name: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    async ({ name, args }) => {
      const response = await fetch(`/rpc/${name}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(args),
      })
      if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`)
      return (await response.json()) as T
    },
    { name, args },
  )
}

/** Both alley pictures have the same card name. Only the files distinguish them in the cut. */
async function threeShots(page: Page) {
  await openSample(page)
  await page.locator('.import-notice').getByRole('button', { name: '关闭' }).click()
  const cards = Object.values((await rpc<Session>(page, 'session')).document.nodes)
  const names = ['海边灯塔', '雨夜小巷', '白瓷花瓶']
  const shots = names.map((action, i) => storyShot(`shot-${i + 1}`, { action, source: action, duration: '3' }))
  const params = { title: '潮汐来信', script: names.join('\n'), shots }
  const edit = async (command: string, args: object) => {
    expect(await rpc(page, 'execute', { command, args })).toMatchObject({ ok: true })
  }
  await edit('film.save', { put: [{ id: 'story/episode-1', params }], remove: [] })
  for (const shot of shots) {
    const card = cards.find(({ params }) => params['name'] === shot.action)!
    await edit('node.setParams', { id: card.id, params: { shotId: shot.id } })
  }
  const { document, rev } = await rpc<Session>(page, 'session')
  const target = shots[1]!.id
  const originals = shots.map(({ id }) => shotShows(document, id)!.source.asset)
  const other = shotVersions(document, target).find(({ source }) => source.asset !== originals[1])!.source.asset
  return { originals, other, target, rev }
}

test('scrubbing within a context pass resumes to the comparison, while seeking to its out point leaves the pass', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    await threeShots(page)
    await page.getByRole('navigation', { name: '视图' }).getByRole('button', { name: '剪辑', exact: true }).click()
    await page.locator('.film-video').nth(1).click()
    await page.getByRole('button', { name: '对比画面', exact: true }).click()
    const desk = page.getByRole('main', { name: '对比画面' })
    const button = (name: string) => desk.getByRole('button', { name, exact: true })
    const ruler = desk.getByRole('slider', { name: '播放位置' })
    const split = desk.getByRole('slider', { name: '在用与备选的分割线' })
    await split.press('ArrowRight')
    const position = await split.inputValue()
    await button('连看前后').click()
    await ruler.fill('210')
    await expect(button('连看前后')).toHaveAttribute('aria-pressed', 'true')
    await button('播放').click()
    await expect(split).toBeVisible()
    await expect(split).toHaveValue(position)
    await expect(ruler).toHaveValue('72')

    await desk.getByRole('button', { name: /^第 1 镜，/ }).click()
    await expect(desk.getByRole('button', { name: /^第 1 镜，/ })).toBeFocused()
    await button('连看前后').click()
    await ruler.fill('144')
    await expect(button('连看前后')).toHaveAttribute('aria-pressed', 'false')
    await button('播放').click()
    await expect.poll(async () => Number(await ruler.inputValue())).toBeGreaterThan(144)
  } finally {
    await app.close()
  }
})

test('a portrait film is compared in its own shape', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    await threeShots(page)
    await page.getByRole('navigation', { name: '视图' }).getByRole('button', { name: '剪辑', exact: true }).click()
    await page.getByRole('button', { name: '剪辑设置', exact: true }).click()
    await page.getByLabel('分辨率', { exact: true }).selectOption('1080x1920')
    await page.locator('.film-video').nth(1).click()
    await page.getByRole('button', { name: '对比画面', exact: true }).click()
    await expect(page.getByRole('slider', { name: '在用与备选的分割线' })).toBeVisible()
    const { width, height } = (await page.locator('.proof-frame').boundingBox())!
    expect(width / height).toBeCloseTo(9 / 16, 1)
  } finally {
    await app.close()
  }
})

test('auditioning a take preserves the cut; choosing it changes only the middle clip and one undo restores it', async () => {
  const app = await launch()
  try {
    const page = await app.firstWindow()
    const { originals, other, target, rev } = await threeShots(page)
    const current = originals[1]!
    await page.getByRole('navigation', { name: '视图' }).getByRole('button', { name: '剪辑', exact: true }).click()
    const editor = page.getByRole('main', { name: '剪辑', exact: true })
    const clips = editor.locator('.film-video')
    const checkCut = async (middle = current) => {
      await expect(clips).toHaveCount(3)
      for (const [i, asset] of originals.entries()) {
        await expect(clips.nth(i).locator('.film-thumb')).toHaveAttribute('src', assetUrl(i === 1 ? middle : asset))
      }
    }
    const openDesk = async () => {
      await clips.nth(1).click()
      await editor.getByRole('button', { name: '对比画面', exact: true }).click()
    }
    const desk = page.getByRole('main', { name: '对比画面' })
    const button = (name: string) => desk.getByRole('button', { name, exact: true })
    const divider = desk.getByRole('slider', { name: '在用与备选的分割线' })
    await checkCut()
    await openDesk()
    await expect(desk.locator('.take-header').getByLabel('在用画面', { exact: true })).toContainText('雨夜小巷')
    await button('并排').click()
    await expect(divider).toBeHidden()
    for (const asset of [current, other]) await expect(desk.locator(`.take-stage img[src*="${asset}"]`)).toBeVisible()
    await button('滑动对比').click()
    // What is cropped here is what the film crops, whatever the window's shape.
    const { width, height } = (await desk.locator('.proof-frame').boundingBox())!
    expect(width / height).toBeCloseTo(16 / 9, 1)
    for (const layer of await desk.locator('.proof-layer').all()) expect((await layer.boundingBox())!.width).toBeCloseTo(width, 0)
    const initial = await divider.inputValue()
    await divider.press('ArrowRight')
    await expect(divider).not.toHaveValue(initial)
    const split = await divider.inputValue()
    await button('在用').click()
    await expect(button('在用')).toHaveAttribute('aria-pressed', 'true')
    await button('备选').click()
    await expect(button('备选')).toHaveAttribute('aria-pressed', 'true')
    await button('连看前后').click()
    await expect(divider).toBeHidden()
    const reel = desk.locator('.take-clip[data-clip]').nth(1)
    await expect(reel.locator(`img[src*="${current}"]`).first()).toBeVisible()
    await button('返回对比').click()
    await expect(divider).toHaveValue(split)
    await button('返回剪辑').click()
    await expect(editor.getByRole('button', { name: '对比画面', exact: true })).toBeFocused()
    await checkCut()
    expect((await rpc<Session>(page, 'session')).rev).toBe(rev)

    await openDesk()
    await button('替换画面').click()
    await button('返回剪辑').click()
    await checkCut(other)
    await expect
      .poll(async () => {
        const saved = await rpc<Session>(page, 'session')
        return saved.rev > rev && shotShows(saved.document, target)?.source.asset
      })
      .toBe(current)
    await page.getByRole('button', { name: '撤销', exact: true }).click()
    await checkCut()
  } finally {
    await app.close()
  }
})
