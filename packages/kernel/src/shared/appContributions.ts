/**
 * The app's own commands, keys and menu entries, declared as a plugin's are: APP_MANIFEST carries them into the
 * contributions index, where the page reads them together with the plugins'. The page handles these commands itself,
 * by their bare ids; a plugin's run in its host code.
 */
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
  { id: 'agent', title: '交给 Agent', category: '画布', effect: 'edit', when: 'scope.edit' },
  // The tool rail's.
  { id: 'add', title: '添加', category: '画布', effect: 'edit', when: 'scope.edit' },
  { id: 'selectTool', title: '选择工具', category: '画布', effect: 'read' },
  { id: 'panTool', title: '平移工具', category: '画布', effect: 'read' },
  { id: 'inspector', title: '展开或收起参数面板', category: '画布', effect: 'read' },
  { id: 'editPicture', title: '编辑所选图片', category: '图片', effect: 'edit', when: 'scope.edit' },
  { id: 'run', title: '生成所选图片', category: '图片', effect: 'run', when: 'scope.run' },
  { id: 'variant', title: '生成变体', category: '图片', effect: 'run', when: 'scope.edit && scope.run' },
  // Opens the selected picture's grid form in the inspector, whose cells it then makes and runs.
  { id: 'sweep', title: '参数网格…', category: '图片', effect: 'run', when: 'scope.edit && scope.run' },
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
  { id: 'openDepth', title: '聚焦所选图片', category: '聚焦', effect: 'read' },
  // One digit per group of the focus view (the page's canvas/focus.ts), where ↑/↓ and ←/→ go through the group's cards
  // and Enter takes the one chosen.
  { id: 'layer', title: '跳到第 1–9 组', category: '聚焦', effect: 'read' },
  { id: 'layerDown', title: '组里的下一张', category: '聚焦', effect: 'read' },
  { id: 'layerUp', title: '组里的上一张', category: '聚焦', effect: 'read' },
  { id: 'focusPrevious', title: '上一项', category: '聚焦', effect: 'read' },
  { id: 'focusNext', title: '下一项', category: '聚焦', effect: 'read' },
  { id: 'focusUse', title: '设为当前', category: '聚焦', effect: 'edit', when: 'scope.edit' },
  { id: 'runOpen', title: '生成这张图片', category: '聚焦', effect: 'run', when: 'scope.run' },
  { id: 'previousStep', title: '上一个步骤', category: '编辑', effect: 'read' },
  { id: 'nextStep', title: '下一个步骤', category: '编辑', effect: 'read' },
  { id: 'applyStep', title: '运行到所选步骤', category: '编辑', effect: 'run', when: 'scope.run' },
  { id: 'stepEarlier', title: '前移所选步骤', category: '编辑', effect: 'edit', when: 'scope.edit' },
  { id: 'stepLater', title: '后移所选步骤', category: '编辑', effect: 'edit', when: 'scope.edit' },
  { id: 'compareStep', title: '按住对比编辑前后', category: '编辑', effect: 'read' },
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
  { id: 'library', title: '项目列表', category: '项目', effect: 'read', when: 'scope.own' },
  { id: 'openIsland', title: '打开所选项目', category: '项目', effect: 'read', when: 'scope.own' },
  { id: 'openElsewhere', title: '打开其他位置的项目…', effect: 'read', when: 'scope.own' },
  { id: 'importProject', title: '导入项目…', effect: 'edit', when: 'scope.own' },
  { id: 'queue', title: '队列', effect: 'read' },
  { id: 'importRecipes', title: '导入参数…', effect: 'edit', when: 'scope.edit' },
  { id: 'exportLiked', title: '导出喜欢的图片', effect: 'read' },
  // A member's shows the server's models, which its owner manages, and asks for downloads (`Models`).
  { id: 'models', title: '模型库', effect: 'read', when: 'scope.own' },
  // A member's shows the cloud platforms with their own keys.
  { id: 'engines', title: '引擎与平台', effect: 'read', when: 'scope.own' },
  { id: 'plugins', title: '插件', effect: 'read', when: 'scope.admin' },
  { id: 'settings', title: '设置', effect: 'read' },
  // Only a server's page offers it, as the people are its gateway's.
  { id: 'members', title: '成员', effect: 'read', when: 'scope.admin' },
  // Only the desktop app's windows offer it, as the servers are the shell's; a server's own page too, to go back.
  { id: 'servers', title: '服务器', effect: 'read' },
  { id: 'presence', title: '在线', effect: 'read', when: 'presence' },
] as const satisfies NonNullable<Contributes['commands']>

export type AppCommand = (typeof APP_COMMANDS)[number]['id']

/** A key binding of one of the app's commands, keeping which, so the page can require a handler for each. */
const bind = <C extends AppCommand>(command: C, keys: string[], when: string) => ({ command, keys, when })

/**
 * The page's modes: `canvas` alone or with `selection` and `edit` (and `mask` while a mask step is chosen), or `depth`,
 * `library` or `review` instead of it. The edit view keeps `canvas` for the camera's keys, so a key that acts on the
 * canvas's pictures says `!edit`: there it would act on the picture being edited, or on others hidden behind it.
 */
export const APP_KEYBINDINGS = [
  bind('fitAll', ['Shift+1'], 'canvas && !edit'),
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
  bind('inspector', ['I'], 'canvas'),
  bind('editPicture', ['E'], 'selection || depth'),
  bind('run', ['Mod+Enter'], 'canvas'),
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
  bind('escape', ['Escape'], 'canvas || depth || edit || library || selection || review'),
  bind('openDepth', ['Enter'], 'selection && !edit'),
  bind('layer', ['1', '2', '3', '4', '5', '6', '7', '8', '9'], 'depth'),
  bind('layerDown', ['ArrowDown'], 'depth'),
  bind('layerUp', ['ArrowUp'], 'depth'),
  bind('focusPrevious', ['ArrowLeft'], 'depth'),
  bind('focusNext', ['ArrowRight'], 'depth'),
  bind('focusUse', ['Enter'], 'depth'),
  bind('runOpen', ['Mod+Enter'], 'depth'),
  // Brackets, as image editors move a layer up and down with them; ⌥←/→ stay with the camera's history.
  // The arrows go along the timeline, as they go through a picture's results on the canvas. The edit view is never
  // open with the focus view, which ranks the same and has the arrows too; `!depth` says so.
  bind('previousStep', ['ArrowLeft'], 'edit && !depth'),
  bind('nextStep', ['ArrowRight'], 'edit && !depth'),
  // Enter applies the chosen step, as an image editor applies a crop; `!depth` as for the arrows.
  bind('applyStep', ['Enter'], 'edit && !depth'),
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
  bind('library', ['Shift+P'], 'canvas || library'),
  bind('openIsland', ['Enter'], 'library'),
  // As in most apps; a place takes the canvas's keys, so Stage.tsx opens 设置 by this chord from the others.
  bind('settings', ['Mod+,'], 'canvas || depth || library || review'),
] satisfies NonNullable<Contributes['keybindings']>

/** The app's commands that keys run. */
export type KeyCommand = (typeof APP_KEYBINDINGS)[number]['command']

type Entry = NonNullable<Contributes['menus']>[number] & { command: AppCommand }

/**
 * The entries of menu `star.row`, which the page spreads over the tool rail, the top clusters and the ✦'s places (its
 * chrome/homes.ts), at orders ten apart so a plugin's entry can go between two. What only makes sense inside a project
 * leaves while the library shows (`library`). Downloads are a section of 模型库, whose icon counts them.
 */
const STAR_ROW: [AppCommand, string?][] = [
  ['library'],
  ['openElsewhere', 'library'],
  ['importProject', 'library'],
  ['undo', '!library'],
  ['redo', '!library'],
  ['search', '!library'],
  ['agent', '!library'],
  ['onlyLiked', '!library'],
  ['queue', '!library'],
  // Neither belongs to a picture being edited on its own, whose rail holds only what edits it, nor to one in focus.
  ['importRecipes', '!library && !edit && !depth'],
  ['exportLiked', '!library && !edit && !depth'],
  ['models'],
  ['engines'],
  ['plugins'],
  ['settings'],
  ['members'],
  ['servers'],
  ['presence'],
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
