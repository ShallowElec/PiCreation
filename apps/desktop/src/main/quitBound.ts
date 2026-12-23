/**
 * A bound on the end of the app's own process. After the app's last code, Electron waits without a limit for background
 * work of V8 and Chromium, which at times never ends (nodejs/node#64274, electron/electron#55647). No window is left
 * then, but a Mac's Dock keeps an app that opens nothing, and on Windows an update cannot replace its files. As nothing
 * of the app runs in that process any more, another one watches it end.
 */
import { spawn, type StdioOptions } from 'node:child_process'

const LOOK_MS = 250

/**
 * Off Windows. The app is the watcher's parent only while it runs, so another process that gets its number is never
 * ended. The watcher is the system's shell because an AppImage's files are gone with the app, and a Node from there
 * then crashes.
 */
const shellWatcher = (app: number, looks: number, said: string) => `
  looks=0
  while [ "$(ps -o ppid= -p $$)" -eq ${app} ]; do
    [ $looks -lt ${looks} ] || { kill -9 ${app} && echo '${said}' >&2; exit; }
    looks=$((looks + 1))
    sleep ${LOOK_MS / 1000}
  done
`

/**
 * On Windows, where the number of a parent outlives it. A child that is not detached is ended with its parent (a job of
 * libuv's), so it meets no other process of that number, and an update's installer finds nothing of the app running.
 * Should the system refuse the job, it ends at the first look that finds no app.
 */
const nodeWatcher = (app: number, looks: number, said: string) => `
  let looks = 0
  setInterval(() => {
    try {
      process.kill(${app}, 0)
    } catch {
      process.exit()
    }
    if (looks++ < ${looks}) return
    console.error('${said}')
    process.kill(${app}, 'SIGKILL')
    process.exit()
  }, ${LOOK_MS})
`

/**
 * Gives this process `most` ms from now to end, counted in looks, as a clock goes on while the computer sleeps. `node`
 * is the app's, used on Windows.
 */
export function boundQuit(node: string, most = 10_000): void {
  const looks = most / LOOK_MS
  const said = `[quit] the app had not ended after ${most / 1000} s and was killed`
  const stdio: StdioOptions = ['ignore', 'ignore', 'inherit']
  const watcher =
    process.platform === 'win32'
      ? spawn(node, ['--eval', nodeWatcher(process.pid, looks, said)], { stdio, windowsHide: true })
      : // Detached, or a terminal that closes would end the watcher too.
        spawn('/bin/sh', ['-c', shellWatcher(process.pid, looks, said)], { stdio, detached: true })
  watcher.once('error', (error) => console.error('[quit] could not watch the app end:', error))
  watcher.unref()
}
