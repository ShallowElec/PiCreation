/**
 * The app's own commands, keys and menu entries, declared as a plugin's are: APP_MANIFEST carries them into the
 * contributions index, where the page reads them together with the plugins'. The page handles these commands itself,
 * by their bare ids; a plugin's run in its host code.
 */
import type { Action, Place } from '@picreation/core'
import type { Contributes } from '@picreation/plugin-api'
import type { Contribution } from './api'
import { APP } from './nodeTypes'

/** The id a key or a menu entry runs a command by, and a settings section is opened by: bare for the app's own. */
export const contributionId = (entry: Pick<Contribution, 'plugin' | 'id'>): string =>
  entry.plugin === APP ? entry.id : `${entry.plugin}.${entry.id}`

/**
 * Each command the page offers only while its `when` holds; `scope.<scope>` holds while the page's token has that scope,
 * so a page is not offered what the kernel would refuse it: what a command's effect needs (edit or destructive need
 * `edit`, run needs `run`), `own` for the person's other projects and `admin` for the machine. `presence` holds while
 * someone else has a page open on the project.
 */
export const APP_COMMANDS = [
  { id: 'fitAll', title: '显示全部', category: '画布', effect: 'read' },
  { id: 'fitSelection', title: '显示所选', category: '画布', effect: 'read' },
  { id: 'zoomReset', title: '缩放至 100%', category: '画布', effect: 'read' },
  { id: 'zoomIn', title: '放大', category: '画布', effect: 'read' },
  { id: 'zoomOut', title: '缩小', category: '画布', effect: 'read' },
  { id: 'nextGroup', title: '下一个画框', category: '画布', effect: 'read' },
  { id: 'previousGroup', title: '上一个画框', category: '画布', effect: 'read' },
  { id: 'back', title: '后退', category: '画布', effect: 'read' },
  { id: 'forward', title: '前进', category: '画布', effect: 'read' },
  // One digit per saved view, in their order (shared/savedView.ts), up to nine.
  { id: 'savedView', title: '跳到第 1–9 个视图', category: '画布', effect: 'read' },
  { id: 'tidy', title: '整理', category: '画布', effect: 'edit', when: 'scope.edit' },
  { id: 'minimap', title: '展开或收起小地图', category: '画布', effect: 'read' },
  { id: 'search', title: '搜索', category: '画布', effect: 'read' },
  { id: 'agent', title: '问小派', category: '画布', effect: 'edit', when: 'scope.edit' },
  // The tool rail's.
  { id: 'add', title: '添加', category: '画布', effect: 'edit', when: 'scope.edit' },
  { id: 'selectTool', title: '选择工具', category: '画布', effect: 'read' },
  { id: 'panTool', title: '平移工具', category: '画布', effect: 'read' },
  { id: 'inspector', title: '展开或收起更多参数', category: '画布', effect: 'read' },
  { id: 'editPicture', title: '编辑所选图片', category: '图片', effect: 'edit', when: 'scope.edit' },
  { id: 'run', title: '生成所选图片', category: '图片', effect: 'run', when: 'scope.run' },
  { id: 'variant', title: '生成变体', category: '图片', effect: 'run', when: 'scope.edit && scope.run' },
  // Opens the selected picture's grid form in the inspector, whose cells it then makes and runs.
  { id: 'sweep', title: '对比参数…', category: '图片', effect: 'run', when: 'scope.edit && scope.run' },
  { id: 'like', title: '喜欢所选图片', category: '图片', effect: 'edit', when: 'scope.edit' },
  // A step through the selected card's results.
  { id: 'previousResult', title: '上一个结果', category: '图片', effect: 'edit', when: 'scope.edit' },
  { id: 'nextResult', title: '下一个结果', category: '图片', effect: 'edit', when: 'scope.edit' },
  { id: 'onlyLiked', title: '只看喜欢的图片', category: '图片', effect: 'read' },
  { id: 'compare', title: '对比所选图片', category: '图片', effect: 'read' },
  { id: 'review', title: '浏览结果', category: '图片', effect: 'read' },
  { id: 'export', title: '导出所选图片', category: '图片', effect: 'read' },
  { id: 'selectAll', title: '全选', category: '图片', effect: 'read' },
  { id: 'group', title: '编组', category: '图片', effect: 'edit', when: 'scope.edit' },
  { id: 'ungroup', title: '取消编组', category: '图片', effect: 'destructive', when: 'scope.edit' },
  { id: 'toFront', title: '置于顶层', category: '图片', effect: 'edit', when: 'scope.edit' },
  { id: 'toBack', title: '置于底层', category: '图片', effect: 'edit', when: 'scope.edit' },
  { id: 'remove', title: '删除所选项', category: '图片', effect: 'destructive', when: 'scope.edit' },
  { id: 'undo', title: '撤销', category: '通用', effect: 'edit', when: 'scope.edit' },
  { id: 'redo', title: '重做', category: '通用', effect: 'edit', when: 'scope.edit' },
  { id: 'escape', title: '退出或取消选择', category: '通用', effect: 'read' },
  { id: 'prompt', title: '编辑提示词', category: '图片', effect: 'read' },
  { id: 'openDepth', title: '聚焦所选图片', category: '聚焦', effect: 'read' },
  { id: 'focusCard', title: '选择第 1–9 张卡片', category: '聚焦', effect: 'read' },
  { id: 'focusUse', title: '设为当前或打开', category: '聚焦', effect: 'edit', when: 'scope.edit' },
  { id: 'previousStep', title: '上一个步骤', category: '编辑', effect: 'read' },
  { id: 'nextStep', title: '下一个步骤', category: '编辑', effect: 'read' },
  { id: 'putToolAway', title: '完成', category: '编辑', effect: 'read' },
  { id: 'stepEarlier', title: '前移所选步骤', category: '编辑', effect: 'edit', when: 'scope.edit' },
  { id: 'stepLater', title: '后移所选步骤', category: '编辑', effect: 'edit', when: 'scope.edit' },
  { id: 'compareStep', title: '对比编辑前后', category: '编辑', effect: 'read' },
  { id: 'maskBrush', title: '用画笔涂抹蒙版', category: '编辑', effect: 'read' },
  { id: 'maskLasso', title: '用套索圈出蒙版', category: '编辑', effect: 'read' },
  { id: 'maskObject', title: '选择对象作为蒙版', category: '编辑', effect: 'read' },
  { id: 'brushSmaller', title: '缩小笔刷', category: '编辑', effect: 'read' },
  { id: 'brushLarger', title: '放大笔刷', category: '编辑', effect: 'read' },
  { id: 'reviewNext', title: '下一张', category: '浏览结果', effect: 'read' },
  { id: 'reviewPrevious', title: '上一张', category: '浏览结果', effect: 'read' },
  { id: 'reviewGrid', title: '网格或单张', category: '浏览结果', effect: 'read' },
  { id: 'reviewLike', title: '喜欢这一张', category: '浏览结果', effect: 'edit', when: 'scope.edit' },
  { id: 'reviewLikedOnly', title: '只看喜欢的', category: '浏览结果', effect: 'read' },
  { id: 'reviewPick', title: '设为当前并返回画布', category: '浏览结果', effect: 'edit', when: 'scope.edit' },
  { id: 'reviewRemove', title: '删除这张', category: '浏览结果', effect: 'destructive', when: 'scope.edit' },
  { id: 'reviewExport', title: '导出显示的结果', category: '浏览结果', effect: 'read' },
  // The project page. A person's own key for it is saved under this id.
  { id: 'library', title: '项目列表', category: '项目', effect: 'read', when: 'scope.own' },
  { id: 'importRecipes', title: '导入参数…', effect: 'edit', when: 'scope.edit' },
  { id: 'exportLiked', title: '导出喜欢的图片', effect: 'read' },
  // A member's shows the server's models, which its owner manages, and asks for downloads (`Models`).
  { id: 'models', title: '模型库', effect: 'read', when: 'scope.own' },
  // A member's shows the cloud platforms with their own keys.
  { id: 'engines', title: '引擎与平台', effect: 'read', when: 'scope.own' },
  { id: 'plugins', title: '插件', effect: 'read', when: 'scope.admin' },
  { id: 'activity', title: '活动', effect: 'read' },
  { id: 'settings', title: '设置', effect: 'read' },
  // Only a server's page offers it, as the people are its gateway's.
  { id: 'members', title: '成员', effect: 'read', when: 'scope.admin' },
  // Only the desktop app's windows offer it, as the servers are the shell's; a server's own page too, to go back.
  { id: 'servers', title: '服务器', effect: 'read' },
] as const satisfies NonNullable<Contributes['commands']>

export type AppCommand = (typeof APP_COMMANDS)[number]['id']

const look = (at: Place) => ({ at, risks: [], undo: 'look' }) as const
/** What the person holds in their own hand or puts away: it changes neither the project nor what is looked at. */
const HAND = { plumbing: 'A tool in the person’s hand' } as const

/**
 * What each command is, for the catalogue of actions: one of its own, by its title above, or `of` the call, document
 * command or other command it is a way to. It stands beside the list, as that is the app's manifest, which takes no more
 * than a plugin's does; a command left out fails to compile.
 */
export const APP_COMMAND_ACTIONS: Record<AppCommand, Omit<Action, 'title'> | { of: string } | { plumbing: string }> = {
  fitAll: look('canvas'),
  fitSelection: look('canvas'),
  zoomReset: look('canvas'),
  zoomIn: look('canvas'),
  zoomOut: look('canvas'),
  nextGroup: look('canvas'),
  previousGroup: look('canvas'),
  back: look('canvas'),
  forward: look('canvas'),
  savedView: look('canvas'),
  tidy: { of: 'node.move' },
  minimap: look('canvas'),
  search: look('canvas'),
  agent: { of: 'agentPrompt' },
  add: { of: 'node.create' },
  selectTool: HAND,
  panTool: HAND,
  inspector: look('canvas'),
  editPicture: look('canvas'),
  run: { of: 'run' },
  variant: {
    at: 'canvas',
    risks: ['money', 'send', 'code'],
    undo: 'step',
    note: '复制这张图片并生成；撤销会去掉新图片，已花的钱不退；视频和本机引擎缺少运行环境（如 FFmpeg）时会先下载安装',
  },
  sweep: {
    at: 'canvas',
    risks: ['money', 'send', 'code'],
    undo: 'step',
    note: '打开对比参数，点击生成网格后每种组合新建一张卡片，按原数量生成；撤销会去掉新卡片，已花的钱不退；视频和本机引擎缺少运行环境（如 FFmpeg）时会先下载安装',
  },
  like: { of: 'image.like' },
  previousResult: { of: 'image.setCurrent' },
  nextResult: { of: 'image.setCurrent' },
  onlyLiked: look('canvas'),
  compare: look('canvas'),
  review: look('canvas'),
  export: { of: 'exportPictures' },
  selectAll: look('canvas'),
  group: { of: 'node.create' },
  ungroup: { of: 'node.delete' },
  toFront: { of: 'node.reorder' },
  toBack: { of: 'node.reorder' },
  remove: { of: 'node.delete' },
  undo: { of: 'undo' },
  redo: { of: 'redo' },
  escape: HAND,
  prompt: HAND,
  openDepth: look('canvas'),
  focusCard: look('canvas'),
  focusUse: { of: 'image.setCurrent' },
  previousStep: look('canvas'),
  nextStep: look('canvas'),
  putToolAway: HAND,
  stepEarlier: { of: 'image.setSteps' },
  stepLater: { of: 'image.setSteps' },
  compareStep: look('canvas'),
  maskBrush: HAND,
  maskLasso: HAND,
  maskObject: { of: 'selectObject' },
  brushSmaller: HAND,
  brushLarger: HAND,
  reviewNext: look('canvas'),
  reviewPrevious: look('canvas'),
  reviewGrid: look('canvas'),
  reviewLike: { of: 'image.like' },
  reviewLikedOnly: look('canvas'),
  reviewPick: { of: 'image.setCurrent' },
  reviewRemove: { of: 'image.removeResults' },
  reviewExport: { of: 'exportPictures' },
  library: { of: 'listProjects' },
  importRecipes: { at: 'canvas', risks: [], undo: 'step', note: '从图片、JSON 或 ComfyUI 工作流读出参数，新建卡片' },
  exportLiked: { of: 'exportPictures' },
  models: look('models'),
  engines: look('engines'),
  plugins: look('plugins'),
  activity: look('activity'),
  settings: look('settings'),
  members: look('members'),
  servers: look('servers'),
}

/** A key binding of one of the app's commands, keeping which, so the page can require a handler for each. */
const bind = <C extends AppCommand>(command: C, keys: string[], when: string) => ({ command, keys, when })

/**
 * The page's modes: `canvas` alone or with `selection` and `edit` (and `mask` while a mask step is chosen), `depth` with
 * `edit` while a picture's page shows it in 3D, or `review` instead of them. The page of a picture shown flat keeps
 * `canvas` for the camera's keys, so a key that acts on the canvas's pictures says `!edit`: there it would act on the
 * picture whose page it is, or on others hidden behind it.
 */
export const APP_KEYBINDINGS = [
  bind('fitAll', ['Shift+1'], 'canvas'),
  bind('fitSelection', ['Shift+2'], 'canvas && !edit'),
  bind('zoomReset', ['Mod+0'], 'canvas'),
  bind('zoomIn', ['Mod++', 'Mod+='], 'canvas'),
  bind('zoomOut', ['Mod+-'], 'canvas'),
  bind('nextGroup', ['N'], 'canvas'),
  bind('previousGroup', ['Shift+N'], 'canvas'),
  bind('back', ['Alt+ArrowLeft'], 'canvas'),
  bind('forward', ['Alt+ArrowRight'], 'canvas'),
  bind('savedView', ['Alt+1', 'Alt+2', 'Alt+3', 'Alt+4', 'Alt+5', 'Alt+6', 'Alt+7', 'Alt+8', 'Alt+9'], 'canvas'),
  bind('tidy', ['Shift+T'], 'canvas && !edit'),
  bind('minimap', ['M'], 'canvas'),
  bind('search', ['Mod+F'], 'canvas'),
  bind('agent', ['/'], 'canvas && !edit'),
  // A adds, as N already goes to the next group.
  bind('add', ['A'], 'canvas && !edit'),
  bind('selectTool', ['V'], 'canvas'),
  bind('panTool', ['H'], 'canvas'),
  bind('inspector', ['I'], 'canvas || depth'),
  bind('editPicture', ['E'], 'selection || depth'),
  bind('run', ['Mod+Enter'], 'canvas || depth'),
  bind('variant', ['Mod+D'], 'canvas && !edit'),
  // Shift+G for the grid of settings, as G alone is the review's grid; the add panel lists only the app's commands that
  // have a key.
  bind('sweep', ['Shift+G'], 'selection && !edit'),
  bind('like', ['L'], 'selection'),
  bind('previousResult', ['ArrowLeft'], 'selection && !edit'),
  bind('nextResult', ['ArrowRight'], 'selection && !edit'),
  // F, as the review's 只看喜欢的 is; Shift+L is the lasso's alone.
  bind('onlyLiked', ['F'], 'canvas && !edit'),
  bind('compare', ['C'], 'selection && !edit'),
  bind('review', ['R'], 'selection && !edit'),
  bind('export', ['Mod+E'], 'selection'),
  bind('selectAll', ['Mod+A'], 'canvas && !edit'),
  bind('group', ['Mod+G'], 'canvas && !edit'),
  bind('ungroup', ['Shift+Mod+G'], 'canvas && !edit'),
  // Brackets, as design tools stack with them; the edit view's bare ones move a step instead.
  bind('toFront', ['Mod+]'], 'selection && !edit'),
  bind('toBack', ['Mod+['], 'selection && !edit'),
  bind('remove', ['Delete', 'Backspace'], 'canvas && !edit'),
  bind('undo', ['Mod+Z'], 'canvas || depth'),
  bind('redo', ['Shift+Mod+Z', 'Mod+Y'], 'canvas || depth'),
  bind('escape', ['Escape'], 'canvas || depth || edit || selection || review'),
  bind('prompt', ['P'], 'selection && !edit'),
  bind('openDepth', ['Enter'], 'selection && !edit'),
  bind('focusCard', ['1', '2', '3', '4', '5', '6', '7', '8', '9'], 'depth'),
  bind('focusUse', ['Enter'], 'depth'),
  // Brackets, as image editors move a layer up and down with them; ⌥←/→ stay with the camera's history.
  // The arrows go along the states, as they go through a picture's results on the canvas.
  bind('previousStep', ['ArrowLeft'], 'edit'),
  bind('nextStep', ['ArrowRight'], 'edit'),
  // Enter ends a tool that works at once, as an image editor ends a crop. In 3D no tool is in hand, and Enter takes the
  // older result chosen.
  bind('putToolAway', ['Enter'], 'edit && !depth'),
  bind('stepEarlier', ['['], 'edit'),
  bind('stepLater', [']'], 'edit'),
  bind('compareStep', ['\\'], 'edit'),
  // Bound in the whole edit view, as the rail shows them there: on a step without a mask they choose or add one. Shift+L
  // for the lasso, since L likes the selected picture.
  bind('maskBrush', ['B'], 'edit'),
  bind('maskLasso', ['Shift+L'], 'edit'),
  bind('maskObject', ['O'], 'edit'),
  // The brackets size the brush, as in image editors, while a mask step is chosen; elsewhere in edit they move the step.
  bind('brushSmaller', ['['], 'mask'),
  bind('brushLarger', [']'], 'mask'),
  bind('reviewNext', ['ArrowRight'], 'review'),
  bind('reviewPrevious', ['ArrowLeft'], 'review'),
  bind('reviewGrid', ['G'], 'review'),
  bind('reviewLike', ['L'], 'review'),
  bind('reviewLikedOnly', ['F'], 'review'),
  bind('reviewPick', ['Enter'], 'review'),
  bind('reviewRemove', ['Delete', 'Backspace'], 'review'),
  bind('reviewExport', ['Mod+E'], 'review'),
  bind('library', ['Shift+P'], 'canvas'),
  // As in most apps; a place takes the canvas's keys, so Stage.tsx opens 设置 by this chord from the others.
  bind('settings', ['Mod+,'], 'canvas || depth || review'),
] satisfies NonNullable<Contributes['keybindings']>

/** The app's commands that keys run. */
export type KeyCommand = (typeof APP_KEYBINDINGS)[number]['command']

type Entry = NonNullable<Contributes['menus']>[number] & { command: AppCommand }

/**
 * The entries of menu `star.row`, which the page spreads over the tool rail, the header and the sidebar (its
 * chrome/homes.ts), at orders ten apart so a plugin's entry can go between two. Downloads are a section of 模型库, whose
 * icon counts them.
 */
const STAR_ROW: [AppCommand, string?][] = [
  ['undo'],
  ['redo'],
  ['search'],
  ['agent'],
  ['onlyLiked'],
  // Neither belongs to a picture being edited on its own, whose rail holds only what edits it, nor to one in focus.
  ['importRecipes', '!edit && !depth'],
  ['exportLiked', '!edit && !depth'],
  ['models'],
  ['engines'],
  ['plugins'],
  ['activity'],
  ['settings'],
  ['members'],
  ['servers'],
]

export const APP_MENUS: Entry[] = STAR_ROW.map(([command, when], i) => ({
  menu: 'star.row',
  command,
  order: (i + 1) * 10,
  ...(when ? { when } : {}),
}))

/**
 * The sections of a picture's details that follow its own settings cards (画面 … 输入), which the page draws itself by
 * their bare ids: 提交内容 is what the picture would run as, read-only.
 */
export const APP_DETAIL_SECTIONS = [{ id: 'flow', title: '提交内容' }] as const satisfies NonNullable<Contributes['detailSections']>
