import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it } from 'vitest'
import { DEVICE_BACKGROUND_IMAGE_LIMIT } from '../shared/shell'
import { DeviceBackgrounds } from './deviceBackground'

let folder = ''

afterEach(async () => {
  if (folder) await rm(folder, { recursive: true, force: true })
  folder = ''
})

async function backgrounds() {
  folder = await mkdtemp(join(tmpdir(), 'picreation-background-'))
  return new DeviceBackgrounds(folder)
}

it('keeps each account’s device background apart outside the browser origin', async () => {
  const device = await backgrounds()
  await device.save('lin', { kind: 'sky', color: '#123456', brightness: 72, image: null })
  await device.save('rui', { kind: 'solid', color: '#654321', brightness: 120, image: null })
  await expect(device.load('lin')).resolves.toEqual({ kind: 'sky', color: '#123456', brightness: 72, image: null })
  await expect(device.load('rui')).resolves.toEqual({ kind: 'solid', color: '#654321', brightness: 120, image: null })
})

it('keeps a remembered image when a later setting change does not send it again', async () => {
  const device = await backgrounds()
  const image = { type: 'image/png', bytes: new Uint8Array([1, 2, 3]) }
  await device.save('lin', { kind: 'image', color: '#123456', brightness: 72, image })
  await device.save('lin', { kind: 'sky', color: '#123456', brightness: 120 })
  await expect(device.load('lin')).resolves.toEqual({ kind: 'sky', color: '#123456', brightness: 120, image })
})

it('does not accept a corrupt record as a background', async () => {
  const device = await backgrounds()
  await device.save('lin', { kind: 'solid', color: '#123456', brightness: 72, image: null })
  const [account] = await readdir(folder)
  await writeFile(join(folder, account!, 'background.json'), '{')
  await expect(device.load('lin')).rejects.toThrow('设备背景设置损坏')
})

it('writes its settings whole rather than leaving a partial JSON file', async () => {
  const device = await backgrounds()
  await device.save('lin', { kind: 'solid', color: '#123456', brightness: 72, image: null })
  const [account] = await readdir(folder)
  await expect(readFile(join(folder, account!, 'background.json'), 'utf8')).resolves.toBe(
    '{"kind":"solid","color":"#123456","brightness":72}',
  )
})

it('forgets an unreferenced local image only after its settings no longer name it', async () => {
  const device = await backgrounds()
  await device.save('lin', { kind: 'image', color: '#123456', brightness: 72, image: { type: 'image/png', bytes: new Uint8Array([1]) } })
  await device.save('lin', { kind: 'solid', color: '#123456', brightness: 72, image: null })
  const [account] = await readdir(folder)
  await expect(readdir(join(folder, account!))).resolves.toEqual(['background.json'])
})

it('refuses a background image over the device limit', async () => {
  const device = await backgrounds()
  await expect(
    device.save('lin', {
      kind: 'image',
      color: '#123456',
      brightness: 72,
      image: { type: 'image/png', bytes: new Uint8Array(DEVICE_BACKGROUND_IMAGE_LIMIT + 1) },
    }),
  ).rejects.toThrow('设备背景图片无效')
})
