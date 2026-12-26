/** Files and folders the user chooses or is handed: projects, plugins, recipe files, and pictures for other apps. */
import { readImage, shownResult } from '@picreation/kernel/shared/image'
import { stillOf } from '@picreation/kernel/shared/media'
import { assetUrl } from '@picreation/kernel/shared/api'
import { choicesNamed } from '@picreation/kernel/shared/exported'
import { importRecipes, RECIPE_EXTENSION, recipeFile } from '@picreation/kernel/shared/recipe'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { api, uploadPluginArchive } from '../bridge'
import { recipesTransfer } from '../canvas/clipboard'
import { stepFieldsOf } from '../registry'
import { pickPath, shell } from '../shell'
import type { Store } from '../store'
import { toast } from '../toast'
import { failed, savePreferences, send, UNDO_MS, written } from './commands'
import { pngOf } from './incoming'
import { ACTION_MS, projects } from './projects'

/** Asks for a project folder and opens it; the page loads anew with it. */
export async function openProject(): Promise<void> {
  const dir = await pickPath('folder', '打开项目')
  if (dir) await projects.open(dir)
}

/** Asks for a new folder for new projects; returns it, or null when the user cancels. */
export async function moveProjects(): Promise<string | null> {
  const dir = await pickPath('folder', '新项目放在哪里')
  return dir && api.moveProjects(dir)
}

/**
 * Moves the projects in `dirs`, left in `from` when the projects folder moved, into `to`, the new one. A notice says
 * how many moved, and those the kernel left where they were, with 撤销, which moves them back.
 */
export async function bringProjects(dirs: string[], from: string, to: string): Promise<void> {
  const moved = await api.relocateProjects(dirs, to)
  const kept = dirs.length - moved.length
  const back = () =>
    void api
      .relocateProjects(
        moved.map((m) => m.to),
        from,
      )
      .catch(failed)
  toast(
    kept ? `已移动 ${moved.length} 个项目，${kept} 个未移动` : `已移动 ${moved.length} 个项目`,
    UNDO_MS,
    moved.length ? { label: '撤销', run: back } : undefined,
  )
}

/**
 * Asks for a plugin folder or archive and installs it; returns its name, or null when the user cancels. On a server the
 * archive is one on the person's own computer, sent to the server's worker, which installs nothing from a path of its own.
 */
export async function installPlugin(kind: 'folder' | 'archive', onServer = false): Promise<string | null> {
  if (onServer) {
    const file = await chooseFile('.zip,.tgz,.gz')
    return file && api.installPlugin(await uploadPluginArchive(file))
  }
  const source =
    kind === 'archive'
      ? await pickPath('file', '选择插件压缩包', ['zip', 'tgz', 'gz'], true)
      : await pickPath('folder', '选择插件文件夹', undefined, true)
  return source && api.installPlugin(source)
}

/** Hands the user a file: a browser downloads it, the desktop app asks where to save it. */
export function download(url: string, name = ''): void {
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
}

/** The recipe file of the pictures among `ids`, or null, said in a toast, when all are imported and have no recipe. */
function recipesOf(store: Store, ids: string[]) {
  const { doc, backend, contributions } = store.state
  try {
    const file = recipeFile(doc, ids, backend.models, stepFieldsOf(contributions.entries))
    if (!file) toast('所选图片均为导入，没有生成参数')
    return file
  } catch (error) {
    if (!(error instanceof KernelError)) throw error
    toast(error.message)
    return null
  }
}

/**
 * Saves the recipes of the pictures among `ids` as a recipe file; imported pictures have none and are left out. The
 * desktop app's own window has the kernel save it into `folder`, else into one chosen in the system's chooser, as the
 * export cards save, keeps that folder as the one saved to last, which 保存参数到上次的文件夹 saves to again, and says
 * so with 在文件夹中显示: a download there would show a browser's save dialog and the file's address. Elsewhere it
 * downloads, and says nothing once the download starts: the page does not hear whether the file was saved or the save
 * dialog cancelled.
 */
export async function exportRecipeFile(store: Store, ids: string[], folder?: string): Promise<void> {
  const file = recipesOf(store, ids)
  if (!file) return
  if (shell) {
    const into = folder ?? (await pickPath('folder', '保存参数到文件夹'))
    if (!into) return
    if (!(await written(store, ids, '导出'))) return
    const saved = await api.saveRecipes(ids, into)
    if (store.state.preferences.exportFolder !== into) savePreferences(store, { exportFolder: into })
    toast('已保存参数', ACTION_MS, { label: '在文件夹中显示', run: () => void shell?.reveal(saved.folder).catch(failed) })
    return
  }
  const { project } = store.state
  const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' }))
  download(url, `${file.pictures.length === 1 ? (file.pictures[0]?.name ?? '') : project.name}${RECIPE_EXTENSION}`)
  // The download has its own copy once it starts; the address is only needed until then.
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

/**
 * Puts the settings of the pictures among `ids` on the clipboard: as the text other tools read, which the kernel has a
 * plugin's exporter write (`recipeText`, A1111's form from the built-in formats), and as the recipe file in the HTML
 * beside it (`recipesTransfer`), which a paste here brings back as new pictures. With no exporter giving text, or the
 * kernel not answering, the text is the recipe file too.
 */
export function copyRecipes(store: Store, ids: string[]): void {
  const file = recipesOf(store, ids)
  if (!file) return
  const json = JSON.stringify(file)
  // While something set on them cannot be saved, the kernel would write the old settings.
  const said = written(store, ids).then((has) => (has ? api.recipeText(ids) : null))
  const copied = said.then(
    (text) => recipesTransfer(json, text ?? json),
    (error: unknown) => {
      console.warn('[clipboard] copied the recipe file as the text, as the kernel gave none:', error)
      return recipesTransfer(json, json)
    },
  )
  // The write starts within the click with the text still to come: a browser tab allows a write only while it lasts.
  const item = new ClipboardItem({
    'text/plain': copied.then(({ text }) => new Blob([text], { type: 'text/plain' })),
    'text/html': copied.then(({ html }) => new Blob([html], { type: 'text/html' })),
  })
  void navigator.clipboard.write([item]).then(() => toast(`已复制 ${file.pictures.length} 张图片的参数`), failed)
}

/** Lets the user choose one file; null when they cancel. In the desktop app the chooser is the system's own. */
export function chooseFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    input.addEventListener('change', () => resolve(input.files?.[0] ?? null))
    input.addEventListener('cancel', () => resolve(null))
    input.click()
  })
}

/**
 * Adds the pictures of a recipe file's `text` centred on `at`, not made yet, with the lines among them, as one undo
 * step. A model the backend does not have is kept and shows as unavailable on its picture; a step model or ControlNet the
 * file names by its file's name is the choice of that name here (`choicesNamed`). Returns the new pictures' ids.
 */
export async function pasteRecipes(store: Store, text: string, at: { x: number; y: number }): Promise<string[]> {
  const plan = importRecipes(text, at)
  if (typeof plan === 'string') {
    toast(plan)
    return []
  }
  const fields = stepFieldsOf(store.state.contributions.entries)
  const nodes = plan.nodes.map((n) => ({ ...n, params: { ...n.params, ...choicesNamed(n.params, store.state.backend, fields) } }))
  const outcome = await send('canvas.paste', { ...plan, nodes }, { store })
  if (!outcome.ok) return []
  const models = new Set(store.state.backend.models.map((m) => m.id))
  const missing = plan.nodes.filter((n) => n.params.recipe && !models.has(n.params.recipe.model)).length
  const count = plan.nodes.length
  toast(missing ? `已导入 ${count} 张图片的参数，${missing} 张的模型不可用` : `已导入 ${count} 张图片的参数`)
  return (outcome.result as { ids: string[] }).ids
}

/** Asks for a recipe file and adds its pictures centred on `at` as `pasteRecipes` does. */
export async function importRecipeFile(store: Store, at: { x: number; y: number }): Promise<string[]> {
  const file = await chooseFile(`${RECIPE_EXTENSION},.json,application/json`)
  return file ? pasteRecipes(store, await file.text(), at) : []
}

/** Whether the page has said it cannot copy pictures: the origin stays the same until it reloads, so once is enough. */
let toldNoPictureClipboard = false

/** How many pictures have started on their way to the clipboard; only the latest may still write. */
let copies = 0

/**
 * Puts picture `id`'s image, as it shows, on the system clipboard as a PNG for other apps, with `words` beside it: through
 * the desktop app's shell, or where a browser allows a page to write pictures.
 */
export async function copyImage(store: Store, id: string, words: { text: string; html: string }): Promise<void> {
  const p = readImage(store.state.doc.nodes[id])
  const shown = p && shownResult(p)
  // A video goes on the clipboard as its poster, the picture other apps can take.
  const still = shown && stillOf(shown)
  if (!still) return
  // Without a secure origin (a kernel reached over the network by its address) the browser keeps the clipboard to text:
  // the pictures still copy for pasting here, but other apps get no image, which the person would not know otherwise.
  if (!shell && !navigator.clipboard?.write) {
    if (!toldNoPictureClipboard) toast('浏览器只允许 https 或 localhost 页面复制图片')
    toldNoPictureClipboard = true
    return
  }
  // A PNG goes as it is stored. Drawing it again encodes it in the page's idle time, which an animating canvas leaves
  // little of, so the image reached the clipboard up to about 7 s after the copy.
  const png = fetch(assetUrl(still)).then(async (res) => {
    const blob = await res.blob()
    return blob.type === 'image/png' ? new Uint8Array(await blob.arrayBuffer()) : pngOf(blob)
  })
  // A JPEG or WebP still takes seconds to encode, so a later copy of a PNG can finish first; the older one then writes
  // nothing, or it would put its picture back over the newer one.
  const mine = ++copies
  if (shell) {
    const bytes = await png
    if (mine === copies) await shell.copyImage(bytes, words.text, words.html)
    return
  }
  // The picture is handed over as a promise, so the write starts while the copy still counts as the user's. A copy
  // overtaken by a later one rejects it, and the browser then writes neither the picture nor the text.
  const item = new ClipboardItem({
    'image/png': png.then((b) => {
      if (mine !== copies) throw new Error('overtaken by a later copy')
      return new Blob([b as Uint8Array<ArrayBuffer>], { type: 'image/png' })
    }),
    'text/plain': new Blob([words.text], { type: 'text/plain' }),
    'text/html': new Blob([words.html], { type: 'text/html' }),
  })
  await navigator.clipboard.write([item]).catch((error: unknown) => {
    if (mine === copies) throw error
  })
}
