/** A device's canvas background, outside Chromium's origin-scoped storage so a fallback kernel port keeps it. */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DEVICE_BACKGROUND_IMAGE_LIMIT, type DeviceBackground } from '../shared/shell'

const RASTER = new Set(['image/jpeg', 'image/png', 'image/webp'])

type Kept = Omit<DeviceBackground, 'image'> & { image?: { type: string; file: string } }

const validAccount = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512
const validSettings = (value: unknown): value is Omit<DeviceBackground, 'image'> => {
  const background = value as Partial<DeviceBackground>
  return (
    typeof value === 'object' &&
    value !== null &&
    (background.kind === 'solid' || background.kind === 'image' || background.kind === 'sky') &&
    typeof background.color === 'string' &&
    /^#[0-9a-f]{6}$/i.test(background.color) &&
    Number.isInteger(background.brightness) &&
    background.brightness! >= 0 &&
    background.brightness! <= 200
  )
}

const validImage = (value: unknown): value is { type: string; bytes: Uint8Array } => {
  const image = value as { type?: unknown; bytes?: unknown }
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof image.type === 'string' &&
    RASTER.has(image.type) &&
    image.bytes instanceof Uint8Array &&
    image.bytes.byteLength <= DEVICE_BACKGROUND_IMAGE_LIMIT
  )
}

const accountFolder = (root: string, account: string): string => join(root, createHash('sha256').update(account).digest('hex'))
const imageFile = (bytes: Uint8Array): string => `image-${createHash('sha256').update(bytes).digest('hex')}`
const IMAGE_FILE = /^image-[0-9a-f]{64}$/
const rememberedImage = (value: Kept | null): Kept['image'] | undefined =>
  value?.image && RASTER.has(value.image.type) && IMAGE_FILE.test(value.image.file) ? value.image : undefined

async function atomic(file: string, data: string | Uint8Array): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, data, { mode: 0o600, flag: 'wx' })
  await rename(temporary, file)
}

/** Owns the native, device-only records that Chromium cannot retain when the local kernel changes port. */
export class DeviceBackgrounds {
  readonly #root: string

  constructor(root: string) {
    this.#root = root
  }

  async load(account: unknown): Promise<DeviceBackground | null> {
    if (!validAccount(account)) throw new Error('expected an account')
    const folder = accountFolder(this.#root, account)
    const settings = await readFile(join(folder, 'background.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (settings === null) return null
    let kept: Kept
    try {
      kept = JSON.parse(settings) as Kept
    } catch (error) {
      throw new Error('设备背景设置损坏', { cause: error })
    }
    if (!validSettings(kept) || (kept.image !== undefined && (!RASTER.has(kept.image.type) || !IMAGE_FILE.test(kept.image.file))))
      throw new Error('设备背景设置无效')
    const image =
      kept.image === undefined
        ? null
        : await readFile(join(folder, kept.image.file)).then(
            (bytes) => ({ type: kept.image!.type, bytes: new Uint8Array(bytes) }),
            (error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') throw new Error('设备背景图片丢失')
              throw error
            },
          )
    if (image && image.bytes.byteLength > DEVICE_BACKGROUND_IMAGE_LIMIT) throw new Error('设备背景图片过大')
    if (kept.kind === 'image' && image === null) throw new Error('设备背景图片丢失')
    return { kind: kept.kind, color: kept.color, brightness: kept.brightness, image }
  }

  async save(account: unknown, value: unknown): Promise<void> {
    if (!validAccount(account)) throw new Error('expected an account')
    if (!validSettings(value)) throw new Error('设备背景设置无效')
    const requested = value as DeviceBackground
    if (requested.image !== undefined && requested.image !== null && !validImage(requested.image)) throw new Error('设备背景图片无效')
    if (requested.kind === 'image' && requested.image === null) throw new Error('设备背景需有图片')
    const folder = accountFolder(this.#root, account)
    await mkdir(folder, { recursive: true, mode: 0o700 })
    const settings = join(folder, 'background.json')
    let prior: Kept | null = null
    const old = await readFile(settings, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (old !== null) {
      try {
        prior = JSON.parse(old) as Kept
      } catch {
        // A new whole record replaces the unusable old one.
      }
    }
    const priorImage = rememberedImage(prior)
    const supplied = requested.image
    const replacement = supplied === undefined || supplied === null ? undefined : { type: supplied.type, file: imageFile(supplied.bytes) }
    const image = supplied === undefined ? priorImage : replacement
    if (requested.kind === 'image' && image === undefined) throw new Error('设备背景需有图片')
    if (supplied !== undefined && supplied !== null && replacement) await atomic(join(folder, replacement.file), supplied.bytes)
    await atomic(
      settings,
      JSON.stringify({ kind: requested.kind, color: requested.color, brightness: requested.brightness, ...(image && { image }) }),
    )
    if (priorImage && priorImage.file !== image?.file) {
      const latest = await readFile(settings, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      let current: Kept | null = null
      if (latest !== null) {
        try {
          current = JSON.parse(latest) as Kept
        } catch (error) {
          throw new Error('设备背景设置损坏', { cause: error })
        }
      }
      if (rememberedImage(current)?.file === image?.file)
        await rm(join(folder, priorImage.file), { force: true }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') console.warn('[background] could not remove replaced image:', error)
        })
    }
  }
}
