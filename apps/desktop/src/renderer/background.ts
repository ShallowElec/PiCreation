import type { PrincipalInfo } from '@picreation/kernel/shared/auth'
import { failureOf } from '../shared/failure'
import { DEVICE_BACKGROUND_IMAGE_LIMIT, type DeviceBackground } from '../shared/shell'
import { shell } from './shell'
import type { Store } from './store'
import { toast } from './toast'

export type CanvasBackground = {
  kind: 'solid' | 'image' | 'sky'
  color: string
  brightness: number
  image: Blob | null
}

export const DEFAULT_BACKGROUND: CanvasBackground = { kind: 'solid', color: '#110e0b', brightness: 100, image: null }

const DATABASE = 'picreation-background'
const RECORDS = 'backgrounds'
const RASTER = new Set(['image/jpeg', 'image/png', 'image/webp'])

type BackgroundRecord = { key: string; background: Omit<CanvasBackground, 'image'> }
type ImageRecord = { key: string; image: Blob }
type StoredBackground = { background: unknown; image: unknown }
type Ledger = { revision: number; writes: Promise<void> }

const ledgers = new WeakMap<Store, Ledger>()

const ledger = (store: Store): Ledger => {
  let current = ledgers.get(store)
  if (!current) {
    current = { revision: 0, writes: Promise.resolve() }
    ledgers.set(store, current)
  }
  return current
}

/** Server accounts stay stable across devices; a local principal has no account to share. */
export const backgroundKey = (principal: Pick<PrincipalInfo, 'account' | 'id'>): string => principal.account || principal.id

const accountOf = (store: Store): string => backgroundKey(store.state.principal)
const hex = (value: unknown): value is string => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)
export const isBackgroundImage = (value: unknown): value is Blob =>
  typeof Blob !== 'undefined' && value instanceof Blob && RASTER.has(value.type) && value.size <= DEVICE_BACKGROUND_IMAGE_LIMIT

function patchBackground(current: CanvasBackground, patch: Partial<CanvasBackground>): CanvasBackground | null {
  const next = { ...current }
  if (patch.kind !== undefined) {
    if (patch.kind !== 'solid' && patch.kind !== 'image' && patch.kind !== 'sky') return null
    next.kind = patch.kind
  }
  if (patch.color !== undefined) {
    if (!hex(patch.color)) return null
    next.color = patch.color.toLowerCase()
  }
  if (patch.brightness !== undefined) {
    if (!Number.isInteger(patch.brightness) || patch.brightness < 0 || patch.brightness > 200) return null
    next.brightness = patch.brightness
  }
  if (patch.image !== undefined) {
    if (patch.image !== null && !isBackgroundImage(patch.image)) return null
    next.image = patch.image
  }
  return next
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('此浏览器不支持设备本地背景'))
    const request = indexedDB.open(DATABASE, 1)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(RECORDS)) request.result.createObjectStore(RECORDS, { keyPath: 'key' })
    }
    request.onerror = () => reject(request.error ?? new Error('无法打开设备本地背景'))
    request.onsuccess = () => resolve(request.result)
  })
}

function transaction<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => () => T): Promise<T> {
  return open().then(
    (database) =>
      new Promise((resolve, reject) => {
        const access = database.transaction(RECORDS, mode)
        let result: () => T
        try {
          result = work(access.objectStore(RECORDS))
        } catch (error) {
          access.abort()
          database.close()
          reject(error)
          return
        }
        access.oncomplete = () => {
          database.close()
          resolve(result())
        }
        access.onabort = () => {
          database.close()
          reject(access.error ?? new Error('无法访问设备本地背景'))
        }
        access.onerror = () => reject(access.error ?? new Error('无法访问设备本地背景'))
      }),
  )
}

const recordKey = (key: string): string => `background:${key}`
const imageKey = (key: string): string => `background-image:${key}`

function read(key: string): Promise<StoredBackground> {
  return transaction('readonly', (store) => {
    const savedBackground = store.get(recordKey(key))
    const savedImage = store.get(imageKey(key))
    return () => ({ background: savedBackground.result?.background, image: savedImage.result?.image })
  })
}

function write(key: string, background: CanvasBackground, imageChanged: boolean): Promise<void> {
  return transaction('readwrite', (store) => {
    const { image, ...settings } = background
    store.put({ key: recordKey(key), background: settings } satisfies BackgroundRecord)
    if (imageChanged) {
      if (image === null) store.delete(imageKey(key))
      else store.put({ key: imageKey(key), image } satisfies ImageRecord)
    }
    return () => undefined
  })
}

function stored(value: StoredBackground): CanvasBackground | null {
  if (typeof value.background !== 'object' || value.background === null) return null
  const background = patchBackground(DEFAULT_BACKGROUND, {
    ...(value.background as Partial<CanvasBackground>),
    image: isBackgroundImage(value.image) ? value.image : null,
  })
  return background?.kind === 'image' && background.image === null ? null : background
}

async function deviceRecord(background: CanvasBackground, imageChanged: boolean): Promise<DeviceBackground> {
  const record = { kind: background.kind, color: background.color, brightness: background.brightness } as const
  if (!imageChanged) return record
  if (background.image === null) return { ...record, image: null }
  return { ...record, image: { type: background.image.type, bytes: new Uint8Array(await background.image.arrayBuffer()) } }
}

function fromDevice(value: DeviceBackground): CanvasBackground | null {
  const bytes = value.image ? new Uint8Array(value.image.bytes.byteLength) : null
  if (bytes && value.image) bytes.set(value.image.bytes)
  const image =
    bytes && value.image && isBackgroundImage(new Blob([bytes], { type: value.image.type }))
      ? new Blob([bytes], { type: value.image.type })
      : null
  const background = patchBackground(DEFAULT_BACKGROUND, { ...value, image })
  return background?.kind === 'image' && background.image === null ? null : background
}

/** A newer page can still run in an older desktop shell during a development reload. */
const currentShell = () =>
  shell && typeof shell.deviceBackground === 'function' && typeof shell.saveDeviceBackground === 'function' ? shell : undefined

/** Restores this browser's background for the signed-in person without delaying the app's first paint. */
export async function restoreBackground(store: Store): Promise<void> {
  const state = ledger(store)
  const revision = state.revision
  const key = accountOf(store)
  const legacySky = store.state.preferences.sky
  const desktop = currentShell()
  if (desktop) {
    const saved = await desktop.deviceBackground(key)
    if (state.revision !== revision || accountOf(store) !== key) return
    if (saved !== null) {
      const background = fromDevice(saved)
      if (background) store.set({ background })
      return
    }
  }
  const value = await read(key)
  if (value.background === undefined) {
    if (legacySky && state.revision === revision && accountOf(store) === key)
      store.set({ background: { ...DEFAULT_BACKGROUND, kind: 'sky' } })
    return
  }
  const background = stored(value)
  if (background && state.revision === revision && accountOf(store) === key) {
    if (desktop) {
      const record = await deviceRecord(background, true)
      if (state.revision !== revision || accountOf(store) !== key) return
      const written = state.writes.then(() => desktop.saveDeviceBackground(key, record))
      state.writes = written.catch(() => undefined)
      await written
    }
    if (state.revision === revision && accountOf(store) === key) store.set({ background })
  }
}

/** Changes only this device's background. Server preferences and project files never receive it. */
export function saveBackground(store: Store, patch: Partial<CanvasBackground>): void {
  const next = patchBackground(store.state.background, patch)
  if (!next) {
    toast('背景设置无效')
    return
  }
  const before = store.state.background
  if (next.kind === 'image' && next.image === null) {
    toast('先选择一张 PNG、JPEG 或 WebP 图片')
    return
  }
  if (before.kind === next.kind && before.color === next.color && before.brightness === next.brightness && before.image === next.image)
    return
  const state = ledger(store)
  const key = accountOf(store)
  const desktop = currentShell()
  state.revision++
  store.set({ background: next })
  state.writes = state.writes
    .then(() =>
      desktop
        ? deviceRecord(next, patch.image !== undefined).then((record) => desktop.saveDeviceBackground(key, record))
        : write(key, next, patch.image !== undefined),
    )
    .catch((error: unknown) => {
      const { message, detail } = failureOf('无法保存此设备的背景', error)
      toast(message, 8000, undefined, detail)
    })
}
