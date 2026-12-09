import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { expect } from '@playwright/test'
import { launch, test } from './app'

const CONTENT = Buffer.alloc(64 * 1024, 7)

/**
 * A download source the test steers: it holds each request until `release`, and while `corrupt` it serves other bytes
 * than the file's, as a broken mirror would.
 */
async function source() {
  const steer = { hold: true, corrupt: true }
  const held: (() => void)[] = []
  const server = createServer((request, response) => {
    const [, start = 0, end = CONTENT.length - 1] = /bytes=(\d+)-(\d+)/.exec(request.headers.range ?? '')?.map(Number) ?? []
    const respond = () => {
      // A request the app called off while held has nowhere to go.
      if (response.destroyed) return
      const bytes = steer.corrupt ? Buffer.alloc(end + 1 - start, 8) : CONTENT.subarray(start, end + 1)
      response.writeHead(206, { 'content-range': `bytes ${start}-${end}/${CONTENT.length}` })
      response.end(bytes)
    }
    if (steer.hold) held.push(respond)
    else respond()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    steer,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/model.safetensors`,
    release() {
      steer.hold = false
      for (const respond of held.splice(0)) respond()
    },
    close() {
      server.closeAllConnections()
      server.close()
    },
  }
}

test('a download pauses and resumes, says why it failed, and finishes when retried', async () => {
  const fake = await source()
  const sha256 = createHash('sha256').update(CONTENT).digest('hex')
  const app = await launch(undefined, {
    PICREATION_PLUGIN_DIRS: fileURLToPath(new URL('fixtures/downloads', import.meta.url)),
    PICREATION_TEST_DOWNLOAD: JSON.stringify({ url: fake.url, size: CONTENT.length, sha256 }),
  })
  try {
    const window = await app.firstWindow()
    await window.locator('.canvas').waitFor()
    await window.getByRole('button', { name: '更多' }).click()
    await window.getByRole('button', { name: '下载测试模型', exact: true }).click()
    // The library's icon counts the download, and opens at the downloads while there is one.
    await window.getByRole('button', { name: '页面' }).click()
    await window.locator('.unfold').getByRole('button', { name: '模型库：1 项下载中' }).click()
    const row = window.locator('.download', { hasText: '测试模型' })
    // Measured once the place has slid in and the disk's figure has come.
    await expect.poll(() => window.getByRole('region', { name: '模型库' }).boundingBox()).toMatchObject({ x: 0, y: 0 })
    await expect(window.locator('.downloads-disk')).toBeVisible()
    const pause = await row.getByRole('button', { name: '暂停' }).boundingBox()
    await row.getByRole('button', { name: '暂停' }).click()
    await expect(row).toContainText('已暂停')
    // Pausing moves nothing on the page: 继续 comes where 暂停 was, under the pointer.
    expect(await row.getByRole('button', { name: '继续' }).boundingBox()).toEqual(pause)
    fake.release()
    await row.getByRole('button', { name: '继续' }).click()
    await expect(row).toContainText('失败')
    await expect(row).toContainText('文件校验失败')
    fake.steer.corrupt = false
    await row.getByRole('button', { name: '换源重试' }).click()
    await expect(window.locator('.downloads-done-head')).toContainText('今天完成 1 个')
    await expect(row).toHaveCount(0)
  } finally {
    await app.close()
    fake.close()
  }
})
