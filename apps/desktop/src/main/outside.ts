import { dialog, shell, type BaseWindow } from 'electron'

/** Opens `url`, which the person asked for in `window`, in their browser; one that cannot be opened is told, to open by hand. */
export function openOutside(url: string, window: BaseWindow): void {
  shell.openExternal(url).catch((error: unknown) => {
    console.error('[links] could not open the browser:', error)
    const options = { type: 'error' as const, message: '无法打开浏览器', detail: `请手动打开这个网址：\n${url}` }
    void (window.isDestroyed() ? dialog.showMessageBox(options) : dialog.showMessageBox(window, options))
  })
}
