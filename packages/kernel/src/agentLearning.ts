/** A private notebook, never part of the project, its activity or a model transcript. */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { requireScope } from './auth'
import { holderOf } from './personal'
import { privateProjectFolder } from './projectFiles'
import { withoutSecrets } from './said'
import { agentVault } from './secrets'
import type { Session } from './session'
import {
  LEARNING_LIMIT,
  learningChangeSchema,
  learningStateSchema,
  type LearningChange,
  type LearningEntry,
  type LearningItem,
  type LearningState,
} from './shared/learning'
import { KernelError, type CallContext } from './shared/rpc'

const stale = () => new KernelError('conflict', '记忆或技能已更改，请刷新后重试')
const pending = new WeakMap<Session, Promise<void>>()

function owner({ principal, agent }: CallContext) {
  requireScope(principal, 'edit')
  if (agent || principal?.acting || principal?.kind === 'agent') throw new KernelError('forbidden', '请从自己的项目页面管理记忆和技能')
  return holderOf(principal)
}

// The log redactor deliberately leaves ambiguous values visible. A notebook can refuse them instead.
const restricted = [
  /\b(?:sk[-_]|hf_|gh[pousr]_|github_pat_)[\w-]{4,}|-----BEGIN [\w ]*PRIVATE KEY-----|\b[\da-f]{64}\b/i,
  /(?:\b(?:api[ _-]?key|token|secret|password|passwd|pwd|cookie|authorization)|密钥|密码|口令)\s*(?:[:=]|是|为|\bis\b)\s*\S/i,
  /\b(?:data:[^\s,]*,|blob:|file:|attachment:)|;base64,|!\[[^\]]*\]\(|<(?:img|image|audio|video|att|attachment)\b/i,
  /\$\$(?:IMG|VID|ATT|SEC)\d+\$\$|https?:\/\/\S+\.(?:jpe?g|png|webp|gif|mov|mp4|mp3|wav|pdf)\b|\b(?=[\w+/-]*\d)[\w+/-]{48,}/i,
  /(?:^|\s)[#>*_]*\[?(?:user|human|assistant|system|developer|tool|用户|助手|小派|系统)(?:[*_]*\s*:|\])|["']role["']\s*:|<\|im_start\|>/i,
]

function privateText(text: string) {
  const value = text.normalize('NFKC')
  return withoutSecrets(value) === value && !restricted.some((pattern) => pattern.test(value))
}

function safe(item: LearningItem) {
  return privateText(item.text) && (item.kind === 'memory' || (privateText(item.name) && privateText(item.description)))
}

const identity = (item: LearningItem) => (item.kind === 'memory' ? item.text.replace(/\s+/gu, ' ') : item.name.toLowerCase())

const notebook = learningStateSchema.refine(({ entries }) => {
  const ids = new Set<string>()
  const keys = { memory: new Set<string>(), skill: new Set<string>() }
  for (const entry of entries) {
    ids.add(entry.id)
    keys[entry.kind].add(identity(entry))
  }
  const { memory, skill } = keys
  return (
    ids.size === entries.length &&
    memory.size + skill.size === ids.size &&
    memory.size <= LEARNING_LIMIT &&
    skill.size <= LEARNING_LIMIT &&
    entries.every(safe)
  )
})

async function load(vault: ReturnType<typeof agentVault>, who: string): Promise<LearningState> {
  try {
    const record = await vault.load((saved) => notebook.parse(JSON.parse(saved[who]!.state!)))
    if (!record) return { enabled: false, revision: 0, entries: [] }
    return record.warning ? { ...record.value, warning: record.warning } : record.value
  } catch {
    // Decryption and parse errors can include the private text.
    throw new KernelError('unavailable', '无法读取记忆和技能。请从备份恢复记录和密钥；旧版记录请在原设备和系统账号下打开。')
  }
}

function apply(state: LearningState, change: LearningChange, source: LearningEntry['source']): boolean {
  if (source === 'agent' && (!state.enabled || change.op !== 'save'))
    throw new KernelError('forbidden', '学习需由你开启，只有你可以关闭或忘记内容')
  if (change.op === 'enable') {
    if (state.enabled === change.enabled) return false
    state.enabled = change.enabled
    return true
  }
  const { entries } = state
  const index = change.id ? entries.findIndex((e) => e.id === change.id) : -1
  const before = entries[index]
  if (change.id && !before) throw stale()
  if (change.op === 'forget') {
    entries.splice(index, 1)
    return true
  }
  const { item } = change
  if (before?.source === 'user' && source === 'agent') throw new KernelError('forbidden', '这条内容由你维护，请在学习设置中修改')
  if (before && before.kind !== item.kind) throw new KernelError('invalid', '记忆和技能不能互相替换')
  if (!safe(item)) throw new KernelError('invalid', '请只保留偏好或操作方法，不要保存密钥、附件或聊天记录')
  const name = identity(item)
  let count = 0
  for (const entry of entries) {
    if (entry.kind !== item.kind) continue
    count++
    if (identity(entry) !== name) continue
    const same =
      item.kind === 'memory' ||
      (entry.kind === 'skill' && entry.name === item.name && entry.text === item.text && entry.description === item.description)
    if (!before && same) return false
    if (entry !== before)
      throw new KernelError('conflict', item.kind === 'memory' ? '已存在相同的记忆' : '已有同名技能，请改名或编辑原技能')
    if (same && entry.source === source && entry.text === item.text) return false
  }
  if (!before && count >= LEARNING_LIMIT) throw new KernelError('refused', `记忆和技能各最多 ${LEARNING_LIMIT} 条，请先整理已有内容`)
  const next = { ...item, id: before?.id ?? randomUUID(), updatedAt: Date.now(), source }
  if (before) entries[index] = next
  else entries.push(next)
  return true
}

export class AgentLearning {
  readonly #root: string

  constructor(dataDir: string) {
    this.#root = dataDir
  }

  read(session: Session, caller: CallContext): Promise<LearningState> {
    return this.#access(session, caller)
  }

  async change(
    session: Session,
    caller: CallContext,
    revision: number,
    change: LearningChange,
    source: LearningEntry['source'],
    signal?: AbortSignal,
  ): Promise<LearningState> {
    const parsed = learningChangeSchema.safeParse(change)
    if (!parsed.success) throw new KernelError('invalid', '请检查记忆或技能的格式和长度')
    return this.#access(session, caller, { revision, change: parsed.data, source }, signal)
  }

  async #access(
    session: Session,
    caller: CallContext,
    write?: { revision: number; change: LearningChange; source: LearningEntry['source'] },
    signal?: AbortSignal,
  ): Promise<LearningState> {
    const holder = owner(caller)
    return session.alongside((ending) => {
      const check = () => {
        if (ending.aborted || signal?.aborted) throw new KernelError('refused', '记忆和技能操作已取消')
        if (holder !== owner(caller)) throw stale()
      }
      const task = (pending.get(session) ?? Promise.resolve()).then(async () => {
        check()
        const folder = join(await privateProjectFolder(this.#root, session.project.dir), 'agent-learning')
        const who = createHash('sha256').update(holder).digest('hex')
        const vault = agentVault(join(folder, `${who}.bin`), this.#root, 'learning')
        const state = await load(vault, who)
        check()
        if (!write) return state
        if (state.warning) throw new KernelError('unavailable', state.warning)
        if (state.revision !== write.revision) throw stale()
        if (!apply(state, write.change, write.source)) return state
        state.revision++
        await mkdir(folder, { recursive: true, mode: 0o700 })
        check()
        await vault.save({ [who]: { state: JSON.stringify(state) } })
        return state
      })
      pending.set(
        session,
        task.then(
          () => undefined,
          () => undefined,
        ),
      )
      return task.catch((error: unknown) => {
        if (error instanceof KernelError) throw error
        throw new KernelError('unavailable', '无法访问记忆和技能，请检查本机存储、密钥和文件权限')
      })
    })
  }
}
