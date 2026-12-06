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
  { id: 'nextGroup', title: '下一组', category: '画布', effect: 'read' },
  { id: 'previousGroup', title: '上一组', category: '画布', effect: 'read' },
  { id: 'back', title: '后退', category: '画布', effect: 'read' },
  { id: 'forward', title: '前进', category: '画布', effect: 'read' },
  // One digit per saved view, in their order (shared/savedView.ts), up to nine.
  { id: 'savedView', title: '跳到第 1–9 个视图', category: '画布', effect: 'read' },
  { id: 'tidy', title: '整理', category: '画布', effect: 'edit', when: 'scope.edit' },
  { id: 'minimap', title: '展开或收起小地图', category: '画布', effect: 'read' },
  { id: 'search', title: '搜索', category: '画布', effect: 'read' },
  { id: 'agent', title: '让 Agent 做', category: '画布', effect: 'edit', when: 'scope.edit' },
  // The 2D canvas's tools (the `canvas2d` preference); the old canvas has no tools, so there they do nothing.
  { id: 'add', title: '添加', category: '画布', effect: 'edit', when: 'scope.edit' },
  { id: 'selectTool', title: '选择工具', category: '画布', effect: 'read' },
  { id: 'panTool', title: '平移工具', category: '画布', effect: 'read' },
  { id: 'inspector', title: '展开或收起参数面板', category: '画布', effect: 'read' },
  { id: 'editPicture', title: '编辑所选图片', category: '图片', effect: 'edit', when: 'scope.edit' },
  { id: 'run', title: '生成所选图片', category: '图片', effect: 'run', when: 'scope.run' },
  { id: 'variant', title: '生成变体', category: '图片', effect: 'run', when: 'scope.edit && scope.run' },
  { id: 'like', title: '喜欢所选图片', category: '图片', effect: 'edit', when: 'scope.edit' },
  // The 2D canvas's step through the selected card's results; the old canvas's bar has no keys for it.
  { id: 'previousResult', title: '上一个结果', category: '图片', effect: 'edit', when: 'scope.edit' },
  { id: 'nextResult', title: '下一个结果', category: '图片', effect: 'edit', when: 'scope.edit' },
  { id: 'onlyLiked', title: '只看喜欢的图片', category: '图片', effect: 'read' },
  { id: 'compare', title: '并排对比所选图片', category: '图片', effect: 'read' },
  { id: 'review', title: '检阅结果', category: '图片', effect: 'read' },
  { id: 'export', title: '导出所选图片', category: '图片', effect: 'read' },
  { id: 'selectAll', title: '选中全部图片', category: '图片', effect: 'read' },
  { id: 'group', title: '编组所选图片', category: '图片', effect: 'edit', when: 'scope.edit' },
  { id: 'ungroup', title: '取消编组', category: '图片', effect: 'destructive', when: 'scope.edit' },
  { id: 'remove', title: '删除所选图片或连线', category: '图片', effect: 'destructive', when: 'scope.edit' },
  { id: 'undo', title: '撤销', category: '图片', effect: 'edit', when: 'scope.edit' },
  { id: 'redo', title: '重做', category: '图片', effect: 'edit', when: 'scope.edit' },
  { id: 'escape', title: '退出或取消选择', category: '图片', effect: 'read' },
  { id: 'openDepth', title: '打开细节层', category: '细节层', effect: 'read' },
  // One digit per card in the depth view's stack (LAYERS in the page's canvas/Layers.tsx), or per group of the 2D
  // canvas's focus view (canvas/focus.ts), where ↑/↓ and ←/→ go through the group's cards and Enter takes the one chosen.
  { id: 'layer', title: '跳到第 1–9 层', category: '细节层', effect: 'read' },
  { id: 'layerDown', title: '下一层', category: '细节层', effect: 'read' },
  { id: 'layerUp', title: '上一层', category: '细节层', effect: 'read' },
  { id: 'focusPrevious', title: '上一张卡片', category: '细节层', effect: 'read' },
  { id: 'focusNext', title: '下一张卡片', category: '细节层', effect: 'read' },
  { id: 'focusUse', title: '用这一张', category: '细节层', effect: 'edit', when: 'scope.edit' },
  { id: 'runOpen', title: '生成这张图片', category: '细节层', effect: 'run', when: 'scope.run' },
  { id: 'stepEarlier', title: '前移所选步骤', category: '编辑', effect: 'edit', when: 'scope.edit' },
  { id: 'stepLater', title: '后移所选步骤', category: '编辑', effect: 'edit', when: 'scope.edit' },
  { id: 'compareStep', title: '按住对比编辑前后', category: '编辑', effect: 'read' },
  { id: 'maskBrush', title: '用画笔涂抹遮罩', category: '编辑', effect: 'read' },
  { id: 'maskLasso', title: '用套索圈出遮罩', category: '编辑', effect: 'read' },
  { id: 'maskObject', title: '点选物体作为遮罩', category: '编辑', effect: 'read' },
  { id: 'reviewNext', title: '下一张', category: '检阅', effect: 'read' },
  { id: 'reviewPrevious', title: '上一张', category: '检阅', effect: 'read' },
  { id: 'reviewGrid', title: '网格或单张', category: '检阅', effect: 'read' },
  { id: 'reviewLike', title: '喜欢这一张', category: '检阅', effect: 'edit', when: 'scope.edit' },
  { id: 'reviewLikedOnly', title: '只看喜欢的', category: '检阅', effect: 'read' },
  { id: 'reviewPick', title: '设为当前并返回画布', category: '检阅', effect: 'edit', when: 'scope.edit' },
  { id: 'reviewExport', title: '导出显示的结果', category: '检阅', effect: 'read' },
  { id: 'library', title: '查看所有项目，或回到当前项目', category: '项目', effect: 'read', when: 'scope.own' },
  { id: 'openIsland', title: '打开所选项目', category: '项目', effect: 'read', when: 'scope.own' },
  { id: 'openElsewhere', title: '打开其他位置的项目…', effect: 'read', when: 'scope.own' },
  { id: 'importProject', title: '导入项目文件', effect: 'edit', when: 'scope.own' },
  { id: 'zoomMenu', title: '视图', effect: 'read' },
  { id: 'queue', title: '队列', effect: 'read' },
  { id: 'importRecipes', title: '导入配方', effect: 'edit', when: 'scope.edit' },
  { id: 'exportLiked', title: '导出全部喜欢的图', effect: 'read' },
  { id: 'models', title: '模型库', effect: 'read', when: 'scope.admin' },
  { id: 'engines', title: '引擎与平台', effect: 'read', when: 'scope.admin' },
  { id: 'plugins', title: '插件', effect: 'read', when: 'scope.admin' },
  { id: 'sites', title: '模型网站', effect: 'read', when: 'scope.admin' },
  { id: 'logs', title: '引擎日志', effect: 'read', when: 'scope.admin' },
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
 * `library` or `review` instead of it.
 */
export const APP_KEYBINDINGS = [
  bind('fitAll', ['Shift+1'], 'canvas'),
  bind('fitSelection', ['Shift+2'], 'canvas'),
  bind('zoomReset', ['Mod+0'], 'canvas'),
  bind('zoomIn', ['Mod++', 'Mod+='], 'canvas'),
  bind('zoomOut', ['Mod+-'], 'canvas'),
  bind('nextGroup', ['N'], 'canvas'),
  bind('previousGroup', ['Shift+N'], 'canvas'),
  bind('back', ['Alt+ArrowLeft'], 'canvas'),
  bind('forward', ['Alt+ArrowRight'], 'canvas'),
  bind('savedView', ['Alt+1', 'Alt+2', 'Alt+3', 'Alt+4', 'Alt+5', 'Alt+6', 'Alt+7', 'Alt+8', 'Alt+9'], 'canvas'),
  bind('tidy', ['Shift+T'], 'canvas'),
  bind('minimap', ['M'], 'canvas'),
  bind('search', ['Mod+F'], 'canvas'),
  bind('agent', ['/'], 'canvas'),
  // A adds, as N already goes to the next group.
  bind('add', ['A'], 'canvas'),
  bind('selectTool', ['V'], 'canvas'),
  bind('panTool', ['H'], 'canvas'),
  bind('inspector', ['I'], 'canvas'),
  bind('editPicture', ['E'], 'selection || depth'),
  bind('run', ['Mod+Enter'], 'canvas'),
  bind('variant', ['Mod+D'], 'canvas'),
  bind('like', ['L'], 'selection'),
  bind('previousResult', ['ArrowLeft'], 'selection'),
  bind('nextResult', ['ArrowRight'], 'selection'),
  bind('onlyLiked', ['Shift+L'], 'canvas'),
  bind('compare', ['C'], 'selection'),
  bind('review', ['R'], 'selection'),
  bind('export', ['Mod+E'], 'selection'),
  bind('selectAll', ['Mod+A'], 'canvas'),
  bind('group', ['Mod+G'], 'canvas'),
  bind('ungroup', ['Shift+Mod+G'], 'canvas'),
  bind('remove', ['Delete', 'Backspace'], 'canvas'),
  bind('undo', ['Mod+Z'], 'canvas || depth'),
  bind('redo', ['Shift+Mod+Z', 'Mod+Y'], 'canvas || depth'),
  bind('escape', ['Escape'], 'canvas || depth || edit || library || selection || review'),
  bind('openDepth', ['Enter'], 'selection'),
  bind('layer', ['1', '2', '3', '4', '5', '6', '7', '8', '9'], 'depth'),
  bind('layerDown', ['ArrowDown'], 'depth'),
  bind('layerUp', ['ArrowUp'], 'depth'),
  bind('focusPrevious', ['ArrowLeft'], 'depth'),
  bind('focusNext', ['ArrowRight'], 'depth'),
  bind('focusUse', ['Enter'], 'depth'),
  bind('runOpen', ['Mod+Enter'], 'depth'),
  // Brackets, as image editors move a layer up and down with them; ⌥←/→ stay with the camera's history.
  bind('stepEarlier', ['['], 'edit'),
  bind('stepLater', [']'], 'edit'),
  bind('compareStep', ['\\'], 'edit'),
  // Shift+L for the lasso, since L likes the selected picture.
  bind('maskBrush', ['B'], 'mask'),
  bind('maskLasso', ['Shift+L'], 'mask'),
  bind('maskObject', ['O'], 'mask'),
  bind('reviewNext', ['ArrowRight'], 'review'),
  bind('reviewPrevious', ['ArrowLeft'], 'review'),
  bind('reviewGrid', ['G'], 'review'),
  bind('reviewLike', ['L'], 'review'),
  bind('reviewLikedOnly', ['F'], 'review'),
  bind('reviewPick', ['Enter'], 'review'),
  bind('reviewExport', ['Mod+E'], 'review'),
  bind('library', ['Shift+P'], 'canvas || library'),
  bind('openIsland', ['Enter'], 'library'),
] satisfies NonNullable<Contributes['keybindings']>

/** The app's commands that keys run. */
export type KeyCommand = (typeof APP_KEYBINDINGS)[number]['command']

type Entry = NonNullable<Contributes['menus']>[number] & { command: AppCommand }

/**
 * The row the ✦ unfolds, at orders ten apart so a plugin's entry can go between two. What only makes sense inside a
 * project leaves it while the library shows (`library`). Downloads are a section of 模型库, whose icon counts them.
 */
const STAR_ROW: [AppCommand, string?][] = [
  ['library'],
  ['openElsewhere', 'library'],
  ['importProject', 'library'],
  ['undo', '!library'],
  ['redo', '!library'],
  ['back', '!library'],
  ['forward', '!library'],
  ['zoomMenu', '!library'],
  ['search', '!library'],
  ['agent', '!library'],
  ['onlyLiked', '!library'],
  ['queue', '!library'],
  ['importRecipes', '!library'],
  ['exportLiked', '!library'],
  ['models'],
  ['engines'],
  ['plugins'],
  ['settings'],
  ['members'],
  ['servers'],
  ['sites'],
  ['logs'],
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
 * their bare ids: 流程 is what the picture would run as, read-only.
 */
export const APP_DETAIL_SECTIONS = [{ id: 'flow', title: '流程' }] as const satisfies NonNullable<Contributes['detailSections']>
