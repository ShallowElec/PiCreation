/**
 * A start of the app while its data folder is in use, or seems to be. One of an app that runs has that one bring its
 * window to the front. Otherwise the kernel's lock on the folder decides (`packages/kernel/src/lock.ts`): where the
 * process it names is certainly a PiCreation there is nothing to do but leave, and where that cannot be told, as after a
 * crash of a version before the lock could, or with a home that a network shares, the person knows better.
 */
import { readlinkSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import type { FolderHeld } from '@picreation/kernel'

/**
 * Whether another start of the app on `userData` runs, which `request` (Electron's `requestSingleInstanceLock`) told to
 * come to the front. Off Windows, Chromium refuses too, with nobody told, when its own mark, a link to
 * `<computer>-<pid>`, names another computer: one sharing the home over a network, or this one before it was renamed.
 */
export function toldTheFirst(request: () => boolean, userData: string): boolean {
  if (request()) return false
  if (process.platform === 'win32') return true
  try {
    return readlinkSync(join(userData, 'SingletonLock')).startsWith(`${hostname()}-`)
  } catch {
    // The first ended just now; should it still run, the kernel's lock says so.
    return false
  }
}

/** The kernel did not start, as another has the data folder. */
export class FolderInUse extends Error {
  readonly held: FolderHeld

  constructor(message: string, held: FolderHeld) {
    super(message)
    this.held = held
  }
}

const LEAVE = '退出'
const START = '仍要启动'

function heldDialog({ sure, host }: FolderHeld): Electron.MessageBoxOptions {
  const title = sure ? 'PiCreation 已在运行' : host ? `「${host}」可能正在运行 PiCreation` : 'PiCreation 可能已在运行'
  const detail = sure
    ? '请使用已打开的窗口。如果刚刚退出，请稍后再启动。'
    : host
      ? `两台电脑共用这个数据文件夹，同时运行会损坏数据。确认「${host}」上的 PiCreation 已退出后，再选择「${START}」。`
      : `同时运行两个会损坏数据。如果上次没有正常退出，确认没有别的 PiCreation 窗口后，再选择「${START}」。`
  const buttons = sure ? [LEAVE] : [LEAVE, START]
  return { type: sure ? 'info' : 'warning', title, message: title, detail, buttons, defaultId: 0, cancelId: 0, noLink: true }
}

/**
 * Starts the kernel (`start`), asking (`ask`, which answers with the button chosen) while its data folder may be in use;
 * null when the person leaves. `start` is given the pid they said is no PiCreation's.
 */
export async function startOrLeave<T>(
  start: (over?: number) => Promise<T>,
  ask: (question: Electron.MessageBoxOptions) => Promise<number>,
): Promise<T | null> {
  let over: number | undefined
  for (;;) {
    try {
      return await start(over)
    } catch (error) {
      if (!(error instanceof FolderInUse)) throw error
      if ((await ask(heldDialog(error.held))) !== 1) return null
      over = error.held.pid
    }
  }
}
