/**
 * What the canvas's add panel lists: one list for every way it opens (A, the rail's ＋, a right-click on empty
 * canvas, an empty port's 添加, a wire let go on empty canvas), filtered by where it opened. From a wire, what can take
 * the picture it carries; from an empty port, what can feed it; from anywhere else, everything the page may do, with the
 * edit steps that apply to the one picture selected.
 */
import type { ProjectDocument } from '@picreation/core'
import { stepKind, when, type MediaKind, type WhenContext } from '@picreation/plugin-api'
import { thumbUrl, type BackendInfo, type BackendModel, type Contribution, type EnvInfo } from '@picreation/kernel/shared/api'
import { contributionId } from '@picreation/kernel/shared/appContributions'
import {
  canMake,
  connectBlocker,
  currentResult,
  kindOf,
  pictureTargets,
  placeOf,
  readImage,
  runnableModels,
  stillOf,
  videoModel,
  type ImageParams,
  type Role,
} from '@picreation/kernel/shared/image'
import { APP, typeOf } from '@picreation/kernel/shared/nodeTypes'
import { videoBlocker } from '@picreation/kernel/shared/standing'
import { capabilityTags, priceText, runSeconds } from '../labels'
import { chordText, type KeyBinding } from '../keymap'
import { availability } from './EditLayer'
import { search } from './search'
import { blockedTip, NO_VIDEO } from '../ui/labels'

/** Where the panel opened, which decides what it lists. */
export type AddFrom =
  /** A, the rail's ＋, or a right-click on empty canvas (`menu`), which also offers 粘贴 and 全选. */
  | { from: 'canvas'; menu?: boolean }
  /** A wire drawn from picture `node` and let go on empty canvas. */
  | { from: 'output'; node: string; category?: Extract<Category, 'image' | 'video'> }
  /** The 添加 of picture `node`'s empty input port `role`. */
  | { from: 'input'; node: string; role: Role }

export type Category = 'image' | 'video' | 'text' | 'edit' | 'plugin'
const CATEGORIES: readonly [Category | 'all', string][] = [
  ['all', '全部'],
  ['image', '图片'],
  ['video', '视频'],
  ['text', '文本'],
  ['edit', '编辑'],
  ['plugin', '插件'],
]

/** The sections, in the order they list; `top` has no label. */
export const SECTIONS = {
  top: '',
  recent: '最近',
  nodes: '卡片',
  models: '模型',
  steps: '编辑步骤',
  commands: '命令',
  pictures: '画布上的图片',
} as const
type Section = keyof typeof SECTIONS

type AddAction =
  /** A new picture or video, with `model` when given, fed by the wire or feeding the port it opened from. */
  | { do: 'picture'; output: MediaKind; model?: string; role?: Role }
  | { do: 'frame' }
  | { do: 'text' }
  | { do: 'note' }
  | { do: 'import' }
  /** Opens the script-to-shots review, which creates no media until its confirmation. */
  | { do: 'story' }
  /** A node of a plugin's `type`. */
  | { do: 'node'; type: string }
  | { do: 'step'; step: Contribution<'editSteps'>; node: string }
  | { do: 'command'; id: string; app: boolean }
  /** Flies the camera to picture `node`. */
  | { do: 'go'; node: string }
  /** Connects picture `node` to the port the panel opened from. */
  | { do: 'connect'; node: string }
  | { do: 'paste' }
  | { do: 'selectAll' }

export interface AddRow {
  /** Unique in the list and the same each time it is made, which is how 最近 remembers it. */
  key: string
  section: Exclude<Section, 'recent'>
  name: string
  /** What its tile is tinted and drawn as. */
  tile: 'image' | 'video' | 'text' | 'note' | 'frame' | 'plugin' | 'step' | 'command' | 'paste' | 'import'
  /** The chip besides 全部 that lists it, if any. */
  category?: Category
  /** Its key, at the right. */
  hint?: string
  /** Extra terms that find this row without changing the visible name. */
  search?: string
  /** Where a model runs, as an icon at the right. */
  runsOn?: 'local' | 'cloud' | 'machine'
  /** Places that can take this precise input when a model's location still needs to be chosen. */
  places?: string[]
  /** Why it cannot be used now; the row stays, saying so. */
  disabled?: string
  /**
   * What must be selected first for it to be used, an edit step's media: the row shows that kind as a badge, and says
   * why in its tip, so a list of steps does not repeat one sentence on every row.
   */
  needs?: 'image' | 'video'
  /** Why it cannot run yet, though it can be added: an edit step no backend here can run, which says so once added. */
  unable?: string
  action: AddAction
  /** What the card beside the panel says of it. */
  about: { text?: string; tags?: readonly string[]; place?: string; cost?: string; seconds?: number; preview?: string }
}

export interface AddSources {
  from: AddFrom
  /** The page may edit the project; one that may not lists only the pictures and the commands that only look. */
  mayEdit: boolean
  doc: ProjectDocument
  backend: BackendInfo
  /** The Python environments of this machine's plugins, which say whether an engine is installed. */
  envs: readonly EnvInfo[]
  /** The page may install what an edit step still needs, which the step then offers itself (`taskBlocker`). */
  mayInstall: boolean
  /** The contributions index. */
  entries: readonly Contribution[]
  context: WhenContext
  keymap: readonly KeyBinding[]
  /** The one picture selected, which the edit steps apply to; null when not exactly one is. */
  solo: string | null
  /** Whether picture `id` can be edited now, as its card's 编辑 says. */
  canEdit(id: string): boolean
  query: string
  /** The model a new picture starts with (`newPictureRecipe`), whose facts 新建图片's card shows; empty with none. */
  model: string
  now: number
  /** Why 粘贴 cannot read the clipboard on this page; undefined when it can. */
  pasteBlocked?: string
}

/** What the rows of the models a new node starts with read: the models there are and the runs the project made. */
type Project = Pick<AddSources, 'backend' | 'doc' | 'envs'>

const TEXT_TO_IMAGE = '从提示词生成图片'

/** How many pictures on the canvas it lists at most. */
const PICTURES = 8
/** The app's commands that run from their keys alone: Escape and the digits read the key pressed, A opens this panel. */
const KEYS_ONLY: ReadonlySet<string> = new Set(['escape', 'add', 'savedView', 'layer'])

/** What a picture is now: a video when its current result or its recipe is one. */
function mediaOf(p: ImageParams): MediaKind {
  const shown = currentResult(p)
  return shown ? kindOf(shown) : (p.recipe?.output ?? 'image')
}

/** Every row the panel lists from `s`, before the chips and the query narrow them, but with its pictures found. */
export function addRows(s: AddSources): AddRow[] {
  const { from, mayEdit } = s
  const pictures = pictureRows(s)
  if (!mayEdit) return [...(from.from === 'canvas' ? [...topRows(s), ...commandRows(s)] : []), ...pictures]
  if (from.from === 'input') {
    return [imageRow({ text: '生成一张新图片，接到这里' }), importRow, ...pictures]
  }
  const source = from.from === 'output' ? readImage(s.doc.nodes[from.node]) : null
  // A video feeds nothing a picture takes; only the steps that edit it apply to it.
  const feeds = !source || mediaOf(source) === 'image'
  if (from.from === 'output' && from.category) return feeds ? wireRows(s, from.category) : []
  return [
    ...(from.from === 'canvas' ? topRows(s) : []),
    ...(feeds && from.from !== 'output' ? nodeRows(s) : []),
    ...(from.from === 'canvas' && feeds ? [storyRow] : []),
    ...(feeds ? modelRows(s) : []),
    ...stepRows(s, from.from === 'output' ? from.node : s.solo),
    ...(from.from === 'canvas' ? [...commandRows(s), ...pictures] : []),
  ]
}

const imageRow = (about: AddRow['about']): AddRow => ({
  key: 'node:image',
  section: 'nodes',
  name: '新建图片',
  tile: 'image',
  category: 'image',
  action: { do: 'picture', output: 'image' },
  about,
})

const importRow: AddRow = {
  key: 'node:import',
  section: 'nodes',
  name: '导入图片…',
  tile: 'import',
  category: 'image',
  action: { do: 'import' },
  about: { text: '从电脑里选图片或视频放到画布上' },
}

/** A scene starts with editable text shots, independently of any installed model. */
const storyRow: AddRow = {
  key: 'story:fromScript',
  section: 'nodes',
  name: '写剧本',
  search: '剧本 分镜 故事',
  tile: 'frame',
  category: 'text',
  action: { do: 'story' },
  about: { text: '从剧本创建分镜' },
}

function topRows(s: AddSources): AddRow[] {
  if (s.from.from !== 'canvas' || !s.from.menu) return []
  const keyOf = keyHint(s.keymap)
  const all: AddRow = {
    key: 'top:selectAll',
    section: 'top',
    name: '全选',
    tile: 'command',
    hint: keyOf('selectAll'),
    action: { do: 'selectAll' },
    about: { text: '选中画布上的全部图片' },
  }
  const paste: AddRow = {
    key: 'top:paste',
    section: 'top',
    name: '粘贴',
    tile: 'paste',
    ...(s.pasteBlocked ? { disabled: s.pasteBlocked } : {}),
    action: { do: 'paste' },
    about: { text: '粘贴剪贴板中的图片、参数或文字' },
  }
  return s.mayEdit ? [paste, all] : [all]
}

/**
 * Why a new video cannot be started, from the add panel or from a video's menu alike: why the models that make videos
 * cannot run (`videoBlocker`), a key a platform refused reading as its card says it, 密钥无效, or that none does;
 * undefined while one can.
 */
function videoBlocked(info: BackendInfo, envs: readonly EnvInfo[]): string | undefined {
  if (videoModel(info)) return undefined
  const blocker = videoBlocker(info, envs)
  return blocker ? blockedTip(blocker.refused ? 'invalidKey' : blocker.state, blocker.why) : NO_VIDEO
}

/** A new video, with a model that makes videos; it says why it cannot be added while none can run. */
function videoRow(s: Project): AddRow {
  const video = videoModel(s.backend)
  const blocked = videoBlocked(s.backend, s.envs)
  return {
    key: 'node:video',
    section: 'nodes',
    name: '新建视频',
    tile: 'video',
    category: 'video',
    ...(blocked ? { disabled: blocked } : {}),
    action: { do: 'picture', output: 'video', ...(video ? { model: video } : {}) },
    about: startsWith(s, video, '从提示词或图片生成视频'),
  }
}

const textRow: AddRow = {
  key: 'node:text',
  section: 'nodes',
  name: '新建提示词片段',
  tile: 'text',
  category: 'text',
  action: { do: 'text' },
  about: { text: '写一次，加到多张图片的提示词里' },
}

const noteRow: AddRow = {
  key: 'node:note',
  section: 'nodes',
  name: '新建便签',
  tile: 'note',
  category: 'text',
  action: { do: 'note' },
  about: { text: '写给人看的备注，不参与生成' },
}

/** What the empty canvas's starters add (Starters.tsx), as the panel's rows of the same names do. */
export const starterRows = (s: Project): AddRow[] => [imageRow({ text: TEXT_TO_IMAGE }), videoRow(s), textRow, importRow]

function nodeRows(s: AddSources): AddRow[] {
  const plugins = s.entries.filter((e): e is Contribution<'nodeTypes'> => e.kind === 'nodeTypes' && e.enabled && e.plugin !== APP)
  return [
    imageRow(startsWith(s, s.model, TEXT_TO_IMAGE)),
    videoRow(s),
    // A wire's picture feeds a picture; a text, a note, a frame, a file or a plugin's node takes no wire.
    ...(s.from.from === 'output'
      ? []
      : [
          textRow,
          noteRow,
          {
            key: 'node:frame',
            section: 'nodes',
            name: '新建画框',
            tile: 'frame',
            action: { do: 'frame' },
            about: { text: '把几张图片框在一起，一起移动和整理' },
          } satisfies AddRow,
          importRow,
          ...plugins.map((e): AddRow => ({
            key: `node:${typeOf(e)}`,
            section: 'nodes',
            name: e.data.name,
            tile: 'plugin',
            category: 'plugin',
            action: { do: 'node', type: typeOf(e) },
            about: { text: `来自插件「${e.plugin}」` },
          })),
        ]),
  ]
}

/**
 * What a row that starts a picture with model `m` shows of it: where it runs, as an icon, and on the card what it can
 * do, where it runs, and its price or about how long a run takes, from the project's own runs when its backend does
 * not say.
 */
function modelFacts(s: Project, m: BackendModel, at = placeOf(s.backend, m.id)): Pick<AddRow, 'runsOn'> & { about: AddRow['about'] } {
  const { backend, doc } = s
  const results = Object.values(doc.nodes).flatMap((n) => readImage(n)?.results ?? [])
  const where = at === undefined ? undefined : backend.backends.find((b) => b.id === at)
  const here = backend.models.find((x) => x.id === m.id && x.backend === at) ?? m
  const prices = where ? (here.prices ?? []) : []
  const lowest = prices.reduce((min, p) => (min && min.amount <= p.amount ? min : p), prices[0])
  const priceLabel = () => {
    if (!lowest) return where && !where.cloud && !where.billed ? '免费' : '价格未知'
    if (prices.every((p) => !p.amount)) return '免费'
    if (prices.some((p) => p.per !== lowest.per || p.currency !== lowest.currency)) return '按档位计费'
    return priceText(lowest) + (prices.some((p) => p.amount > lowest.amount) ? '起' : '')
  }
  const seconds = runSeconds(here, results)
  return {
    // Where it runs is never guessed: with no place chosen yet, no icon, and the card says it is chosen on first use.
    ...(where ? { runsOn: where.machine ? 'machine' : where.cloud ? 'cloud' : 'local' } : {}),
    about: {
      tags: capabilityTags(here.capabilities),
      place: where?.name ?? '第一次用时选择',
      cost: priceLabel(),
      ...(seconds === undefined ? {} : { seconds }),
    },
  }
}

/** The card's facts of the model a new picture or video starts with, beside `text`; `text` alone when none can run. */
function startsWith(s: Project, model: string | undefined, text: string): AddRow['about'] {
  const m = runnableModels(s.backend).find((x) => x.id === model)
  return { text, ...(m ? modelFacts(s, m).about : {}) }
}

function wireRows(s: AddSources, shortcut?: 'image' | 'video'): AddRow[] {
  const groups = Map.groupBy(
    pictureTargets(s.backend, shortcut),
    ({ model, output, input }) => `model:${model.id}:${output}:${input.name === '原图' ? 'source' : input.role}`,
  )
  return [...groups].map(([key, targets]) => {
    const { model, output, input } = targets[0]!
    const at = placeOf(s.backend, model.id)
    // A single eligible place already has a price, even if the user still needs to confirm that location.
    const { runsOn, about } = modelFacts(s, model, targets.length === 1 ? model.backend : at)
    return {
      key,
      section: 'models',
      name: `${model.name} · ${input.name}`,
      search: `${model.name} ${input.name}`,
      tile: output,
      category: output,
      ...(runsOn && { runsOn }),
      ...(at === undefined && { places: targets.map((t) => t.model.backend) }),
      action: { do: 'picture', output, model: model.id, role: input.role },
      about: { text: model.note ? `作为${input.name}。${model.note}` : `作为${input.name}`, ...about },
    }
  })
}

function modelRows(s: AddSources): AddRow[] {
  const { backend, from } = s
  if (from.from === 'output') return wireRows(s)
  const seen = new Set<string>()
  return runnableModels(backend).flatMap((m): AddRow[] => {
    if (seen.has(m.id)) return []
    seen.add(m.id)
    const { runsOn, about } = modelFacts(s, m)
    const outputs = (['image', 'video'] as const).filter((output) => canMake(backend, m.id, output))
    return outputs.map((output) => ({
      key: `model:${m.id}:${output}`,
      section: 'models',
      name: m.name,
      tile: output,
      category: output,
      ...(runsOn ? { runsOn } : {}),
      action: { do: 'picture', output, model: m.id },
      about: { ...(m.note ? { text: m.note } : {}), ...about },
    }))
  })
}

/** What to select first for a step of these media, as a row that cannot be used yet says it. */
const SELECT_FIRST = { image: '先选中一张图片', video: '先选中一个视频', both: '先选中一张图片或一个视频' }

/**
 * The edit steps that edit picture `node`'s kind of media; without one, all of them, each saying what to select: a
 * picture, or for a video step a video. Those no backend here can run say why, as the edit timeline's do.
 */
function stepRows(s: AddSources, node: string | null): AddRow[] {
  const p = node ? readImage(s.doc.nodes[node]) : null
  const media = p && mediaOf(p)
  const steps = s.entries.filter(
    (e): e is Contribution<'editSteps'> => e.kind === 'editSteps' && e.enabled && (!media || e.data.media.some((m) => m === media)),
  )
  const unable = availability(steps, s.backend, s.mayInstall)
  const locked = node && p && !s.canEdit(node) ? '这张图现在不能编辑' : undefined
  return steps.map((e): AddRow => {
    const reason = unable.get(stepKind(e.plugin, e.id))
    const image = e.data.media.includes('image')
    const needs = p ? undefined : image ? 'image' : 'video'
    const blocked = needs ? SELECT_FIRST[image && e.data.media.includes('video') ? 'both' : needs] : locked
    return {
      key: `step:${e.plugin}:${e.id}`,
      section: 'steps',
      name: e.data.name,
      tile: 'step',
      category: 'edit',
      ...(blocked ? { disabled: blocked } : {}),
      ...(needs ? { needs } : {}),
      ...(reason ? { unable: reason } : {}),
      action: { do: 'step', step: e, node: node ?? '' },
      about: { ...(e.data.description ? { text: e.data.description } : {}) },
    }
  })
}

/** The first key of command `id`, as its hints write it; empty when it has none. */
const keyHint = (keymap: readonly KeyBinding[]) => (id: string) => {
  const chord = keymap.find((b) => b.command === id)?.keys[0]
  return chord ? chordText(chord) : ''
}

/**
 * The commands that apply now: the app's that have keys (the rest are the rail's and the ✦'s), and every plugin's;
 * for a page that may not edit, only those that look.
 */
function commandRows(s: AddSources): AddRow[] {
  const keyOf = keyHint(s.keymap)
  return s.entries.flatMap((e): AddRow[] => {
    if (e.kind !== 'commands' || !e.enabled || !when(e.data.when).test(s.context)) return []
    const id = contributionId(e)
    const app = e.plugin === APP
    const keyed = s.keymap.find((b) => b.command === id && when(b.when).test(s.context))
    if ((app && (!keyed || KEYS_ONLY.has(id))) || (!s.mayEdit && e.data.effect !== 'read')) return []
    return [
      {
        key: `command:${id}`,
        section: 'commands',
        name: e.data.title,
        tile: 'command',
        ...(app ? {} : { category: 'plugin' as const }),
        ...(keyOf(id) ? { hint: keyOf(id) } : {}),
        action: { do: 'command', id, app },
        about: { ...(e.data.category ? { text: e.data.category } : {}) },
      },
    ]
  })
}

/**
 * The pictures the query finds; from an empty port, also the first ones on the canvas before anything is typed, to
 * feed it. Never the port's own picture. From a port, those that cannot feed it (a video, one it feeds already, one
 * that would close a loop) come last, saying why.
 */
function pictureRows(s: AddSources): AddRow[] {
  const { doc, from } = s
  const own = from.from === 'input' ? from.node : null
  const found = s.query.trim()
    ? search(s.query, { doc, models: s.backend.models, now: s.now }).map((h) => h.node)
    : from.from === 'input'
      ? Object.values(doc.nodes).flatMap((n) => (readImage(n)?.results.length ? [n.id] : []))
      : []
  const blocker = (id: string) => (from.from === 'input' ? connectBlocker(doc, id, from.node, from.role, s.backend) : null)
  return (
    found
      // The search finds texts too, which are not pictures to add.
      .filter((id) => id !== own && readImage(doc.nodes[id]))
      .map((id) => ({ id, why: blocker(id) }))
      .sort((a, b) => Number(!!a.why) - Number(!!b.why))
      .slice(0, PICTURES)
      .flatMap(({ id, why }): AddRow[] => {
        const p = readImage(doc.nodes[id])
        if (!p) return []
        const shown = currentResult(p)
        const still = shown && stillOf(shown)
        return [
          {
            key: `picture:${id}`,
            section: 'pictures',
            name: p.name || '未命名',
            tile: mediaOf(p) === 'video' ? 'video' : 'image',
            category: mediaOf(p) === 'video' ? 'video' : 'image',
            ...(why ? { disabled: why } : {}),
            action: own ? { do: 'connect', node: id } : { do: 'go', node: id },
            about: { ...(p.recipe?.prompt ? { text: p.recipe.prompt } : {}), ...(still ? { preview: thumbUrl(still) } : {}) },
          },
        ]
      })
  )
}

/** Matched without case and with full-width forms as half-width ones. */
const fold = (text: string) => text.normalize('NFKC').toLowerCase()

/**
 * The rows shown for `category` and `query`, in the order they list: 最近 first (those used last, newest first) while
 * nothing narrows the list, then each section. The pictures were found by the query already; the rest match by name.
 */
export function shownRows(rows: readonly AddRow[], category: Category | 'all', query: string, recent: readonly string[]) {
  const q = fold(query.trim())
  const kept = rows.filter(
    (r) =>
      (category === 'all' || r.category === category) &&
      (r.section === 'pictures' || !q || fold(`${r.name} ${r.search ?? ''}`).includes(q)),
  )
  const latest = !q && category === 'all' ? recent.flatMap((key) => kept.find((r) => r.key === key && r.section !== 'top') ?? []) : []
  const order = Object.keys(SECTIONS) as Section[]
  return [
    ...kept.filter((r) => r.section === 'top').map((row) => ({ row, section: 'top' as Section })),
    ...latest.map((row) => ({ row, section: 'recent' as Section })),
    ...kept
      .filter((r) => r.section !== 'top' && !latest.includes(r))
      .sort((a, b) => order.indexOf(a.section) - order.indexOf(b.section))
      .map((row) => ({ row, section: row.section as Section })),
  ]
}

/** The chips worth showing: 全部, and each category some row is in. */
export const chipsOf = (rows: readonly AddRow[]) => CATEGORIES.filter(([c]) => c === 'all' || rows.some((r) => r.category === c))
