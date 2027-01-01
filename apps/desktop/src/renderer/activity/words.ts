/** How 活动 says what was done: its fields and values by the names the rest of the app has for them. */
import { CANCELLED, type ActivityChange, type ActivityValue, type ActivityView } from '@picreation/kernel/shared/activity'
import { MODE_NAMES } from '@picreation/kernel/shared/agentMode'
import { SETTLED, type OpenRequest } from '@picreation/kernel/shared/api'
import type { CreationSnapshot } from '@picreation/kernel/shared/creation'
import type { Cost } from '@picreation/plugin-api'
import { money, RECIPE_TITLES, roleName, type Role } from '@picreation/kernel/shared/image'
import { spaced } from '@picreation/kernel/shared/reason'
import { costsText } from '../agent/receiptText'
import { joinName } from '../canvas/wires'
import { SETTINGS, type SettingId } from '../chrome/settings/settingsIndex'
import { modelTitle, tierName } from '../labels'
import { placeAt, type Where } from '../places/places'
import type { State } from '../store'
import type { Tone } from '../ui/labels'
import { requestWord } from './outcome'
import { costOf, endOf, undoIdOf, type Task } from './tasks'
import type { Read } from './useActivity'

export type Names = Pick<State, 'backend' | 'models' | 'contributions'>

/** The settings the settings place names otherwise than what keeps them. */
const SETTING_IDS: Readonly<Record<string, SettingId>> = {
  'new.model': 'model',
  'new.tier': 'tier',
  'new.width': 'size',
  'new.height': 'size',
  'new.count': 'count',
  'agent.provider': 'agentProvider',
  'agent.model': 'agentModel',
  'agent.effort': 'effort',
  'agent.turnCap': 'turnCap',
  'net.picks': 'mirrors',
}

/** Those the settings place has no row for: each one's name, and the section it is in. */
const UNLISTED: Readonly<Record<string, [string, string?]>> = {
  sky: ['星空背景', 'motion'],
  still: ['动画', 'motion'],
  budget: ['项目预算', 'engine'],
  aiMark: ['AI 标识'],
}

const settingId = (field: string): SettingId | undefined => {
  const id = SETTING_IDS[field] ?? field.replace(/^net\./, '')
  return Object.hasOwn(SETTINGS, id) ? (id as SettingId) : undefined
}

/** What the changed field is called. */
export function fieldName({ field, title }: ActivityChange, { contributions }: Pick<Names, 'contributions'>): string {
  if (title) return title
  if (field === 'new.width' || field === 'new.height') return field === 'new.width' ? '图片宽度' : '图片高度'
  const id = settingId(field)
  if (id) return SETTINGS[id].label
  const [group, ...rest] = field.split('.')
  if (group === 'keys') {
    const command = contributions.entries.find((e) => e.kind === 'commands' && [e.id, `${e.plugin}.${e.id}`].includes(rest.join('.')))
    return `快捷键${command?.kind === 'commands' ? `「${command.data.title}」` : ''}`
  }
  if (group === 'taskModels') return '付费工具确认'
  if (group === 'recipe') {
    const known = RECIPE_TITLES[rest[0] as keyof typeof RECIPE_TITLES] as string | { title: string } | undefined
    return typeof known === 'string' ? known : (known?.title ?? '参数')
  }
  if (group === 'input') return rest[0] === 'prompt' ? '提示词片段' : (roleName[rest[0] as Role] ?? '连线')
  return UNLISTED[field]?.[0] ?? OWN[field] ?? '内容'
}

/** What a card or a film's record keeps of its own. */
const OWN: Readonly<Record<string, string>> = {
  card: '卡片',
  picture: '画面',
  position: '位置',
  name: '名称',
  title: '标题',
  text: '文字',
  script: '剧本',
  size: '大小',
  liked: '喜欢',
  steps: '编辑步骤',
  cast: '参考',
  shots: '镜头',
  note: '备注',
  duration: '时长',
  number: '镜号',
  description: '画面描述',
  dialogue: '对白',
  textMode: '加入方式',
  shotId: '所属镜头',
  width: '画面宽度',
  height: '画面高度',
  fps: '帧率',
  board: '已采用的分镜',
  edited: '手动剪辑',
  clips: '画面片段',
  sounds: '声音片段',
  captions: '字幕',
  captionSize: '字幕大小',
  captionHeight: '字幕高度',
  locked: '轨道锁定',
  muted: '轨道静音',
  solo: '轨道独奏',
  sync: '轨道同步',
  language: '版本语言',
}

/** The words of the settings that are one of a few. */
const CHOICES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  wheel: { zoom: '缩放画布', pan: '平移画布' },
  minimap: { auto: '自动', shown: '展开', hidden: '收起' },
  motion: { system: '跟随系统', slow: '慢', normal: '标准', fast: '快', off: '关闭' },
  updateChannel: { stable: '稳定版', nightly: '预览版' },
  newAgentMode: MODE_NAMES,
  'agent.effort': { low: '低', medium: '中', high: '高' },
  'net.mirrors': { auto: '自动', off: '关闭' },
  textMode: joinName,
  'recipe.output': { image: '图片', video: '视频', audio: '声音' },
}

const isCost = (v: unknown): v is Cost => typeof v === 'object' && v !== null && 'amount' in v && 'currency' in v

/** `value` of `field` in words; undefined for a picture, and for what has none, as a list. */
export function valueText(field: string, value: ActivityValue | undefined, names: Names): string | undefined {
  // An id says nothing to anyone, nor does it that a card shows something.
  if (!value || 'asset' in value || field === 'shotId' || field === 'picture') return undefined
  const v = 'text' in value ? value.text : value.value
  if (typeof v === 'boolean') return v ? '开' : '关'
  if (v === null) return field === 'budget' ? '不限' : field.startsWith('agent.') ? '自动' : '无'
  if (isCost(v)) return money(v)
  if (typeof v === 'number') return String(v)
  if (typeof v !== 'string') return undefined
  const choice = CHOICES[field]?.[v]
  if (choice) return choice
  if (/^(?:recipe|new)\.tier$/.test(field)) return tierName(v)
  if (/^(?:recipe|new)\.model$/.test(field)) return modelTitle(names.backend, names.models.models, { model: v, refs: [] })
  return v || '空'
}

/** A change in one line, 「数量：1 → 4」; with a picture or a value that has no words, the field alone. */
export function changeText(change: ActivityChange, names: Names): string {
  const name = fieldName(change, names)
  if (change.field.startsWith('agentLogin.')) return `${name}：${change.secret === 'removed' ? '已退出登录' : '已登录'}`
  if (change.secret) return `${name}：${change.secret === 'replaced' ? '已更换' : '已移除'}`
  if (change.field === 'card') return change.after ? (change.before ? name : '新建') : '删除'
  const [was, is] = [valueText(change.field, change.before, names), valueText(change.field, change.after, names)]
  if (was === undefined && is === undefined) return name
  return `${name}：${was ?? '无'} → ${is ?? '无'}`
}

/** What was done to what: 「修改提示词「灯塔」」, and of several, how many. */
export function entryTitle({ title, kind, targets = [], changes, outside }: ActivityView, names: Names): string {
  if (kind === 'end') return '任务结束'
  if (kind === 'run' && outside) return title
  if (kind === 'setting' && changes?.[0]) return `${title}「${fieldName(changes[0], names)}」`
  const verb = kind === 'undo' ? `撤销：${title}` : kind === 'redo' ? `重做：${title}` : title
  const name = targets[0]?.name
  if (!name) return verb
  const said = name.includes('「') ? name : `「${name}」`
  return `${verb}${said}${targets.length > 1 ? ` 等 ${targets.length} 项` : ''}`
}

/** What a task is called: as its agent named it, else after the first thing it changed, else the first it did. */
export function titleOf({ entries }: Task, names: Names): string {
  const named = entries.find((e) => e.task)?.task
  if (named) return named
  const first = entries.find((e) => e.changes?.length && e.outcome === 'done') ?? entries.find((e) => e.effect !== 'read')
  return first ? entryTitle(first, names) : `看了 ${entries.length} 处`
}

/** The kernel includes an empty total for a visible turn but omits other people's totals. Neither means a job was free. */
export function taskCostText(task: Task, { turns, own, project, again }: Read, requests: readonly OpenRequest[]): string {
  const cost = costOf(task.entries, turns)
  if (cost.length)
    return costsText(
      cost.filter(({ amount }) => amount > 0),
      false,
    )
  if (again) return ''
  const turn = undoIdOf(task)
  if (turn === undefined) return task.entries.every((entry) => own.has(entry)) ? '无费用记录' : ''
  if (!Object.hasOwn(turns, turn)) return ''
  if (project.some((e) => e.turn === turn && e.stopped && (e.stopped.charged || e.stopped.unsure || e.stopped.submitted))) return ''
  // A reconnect updates the request time but keeps the run's original start and only the latest duration.
  // Without a turn id a later request on the same card can neither be assigned to this run nor ruled out.
  let uncertain = false
  for (const { node, status, at, by } of requests) {
    if (!node || by !== undefined || SETTLED.has(status)) continue
    for (const entry of task.entries) {
      if (entry.kind !== 'run' || entry.outside || at < entry.at || !entry.targets?.some((target) => target.id === node)) continue
      if (entry.ms !== undefined && at <= endOf(entry)) return '待确认'
      uncertain = true
    }
  }
  return uncertain ? '' : '无费用记录'
}

/** What an agent said it did, told apart from what the record says was done. */
export const saidText = ({ name = '小派', said }: Pick<ActivityView, 'name' | 'said'>): string => `${spaced(name)}说：${said ?? ''}`

/** How it ended, for what did not simply come to be done. */
const OUTCOMES: Partial<Record<ActivityView['outcome'], { word: string; tone: Tone }>> = {
  running: { word: '进行中', tone: 'info' },
  paused: { word: '已暂停', tone: 'warn' },
  failed: { word: '失败', tone: 'warn' },
  refused: { word: '被拒', tone: 'warn' },
  declined: { word: '未同意', tone: 'warn' },
  unanswered: { word: '没人回答', tone: 'warn' },
  unfinished: { word: '没有做完', tone: 'warn' },
}

/** Of a whole task: stopped by a person, or left by its agent without a word. */
const ENDS: typeof OUTCOMES = { declined: { word: '已停止', tone: 'neutral' }, unanswered: { word: '已离开', tone: 'neutral' } }

/** A turn may only have checked the film. Its result and the state of the film are separate. */
export const CREATION_STATUS: Record<CreationSnapshot['state'], { word: string; tone: Tone }> = {
  running: { word: '创作中', tone: 'info' },
  waiting: { word: '待你确认', tone: 'warn' },
  blocked: { word: '创作受阻', tone: 'warn' },
  partial: { word: '尚未交付', tone: 'neutral' },
  interrupted: { word: '创作中断', tone: 'warn' },
  delivered: { word: '成片已交付', tone: 'ok' },
}

export const deliveryOf = (progress: CreationSnapshot | undefined) =>
  progress?.steps.find(({ done, delivery }) => delivery && progress.state === (done ? 'delivered' : 'partial'))?.delivery

const REVIEW = { word: '已导出，待复核', tone: 'warn' } as const

/** A historical snapshot records what existed then. The live plan also checks the file against the open project. */
export function creationStatus(progress: CreationSnapshot, available = !!deliveryOf(progress)) {
  return progress.state === 'partial' && available ? REVIEW : CREATION_STATUS[progress.state]
}

/** How `entry` ended in a word, for what did not simply come to be done. */
export function outcomeOf(entry: ActivityView): { word: string; tone: Tone } | undefined {
  const { kind, outcome, reason, outside } = entry
  if (kind === 'end' && outcome === 'done' && entry.creation) {
    if (entry.creation.checksOnly) return { word: '检查已结束', tone: 'neutral' }
    if (entry.creation.state !== 'running') return creationStatus(entry.creation)
  }
  const word = requestWord(entry)
  if (word === '询问已取消' || word === '已有相同申请') return { word, tone: 'neutral' }
  if (word) return { word, tone: word === '已允许' ? 'info' : 'warn' }
  if (entry.materialsKept && outcome === 'failed') return { word: '部分失败', tone: 'warn' }
  if (kind === 'run' && outside) {
    if (outcome === 'unanswered') return { word: '待你操作', tone: 'warn' }
    if (outcome === 'failed' && reason === CANCELLED) return { word: '已取消', tone: 'neutral' }
  }
  return (kind === 'end' ? ENDS[outcome] : undefined) ?? OUTCOMES[outcome]
}

/** The page the setting `field` is on; undefined for one kept where it is used, as the export card's. */
export function settingPlace(field: string): Where | undefined {
  const [group, plugin] = [field.split('.')[0], field.replace(/^(?:plugin|credential)\.|\.[^.]+$/g, '')]
  if (group === 'plugin' || group === 'credential') return { place: 'plugins', plugin }
  if (group === 'keys') return placeAt('keys')
  if (group === 'agentLogin') return placeAt('agent')
  const id = settingId(field)
  if (id) return { ...placeAt(SETTINGS[id].section), setting: id }
  const section = UNLISTED[field]?.[1]
  return section === undefined ? undefined : placeAt(section)
}

const CLOCK = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
export const clock = (at: number): string => CLOCK.format(at)

/** The day `at` is on, as the list's heads say it. */
export function dayOf(at: number, now = Date.now()): string {
  const [day, today] = [new Date(at), new Date(now)]
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1)
  if (day.toDateString() === today.toDateString()) return '今天'
  if (day.toDateString() === yesterday.toDateString()) return '昨天'
  const words = `${day.getMonth() + 1} 月 ${day.getDate()} 日`
  return day.getFullYear() === today.getFullYear() ? words : `${day.getFullYear()} 年 ${words}`
}
