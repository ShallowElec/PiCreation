/** The same sealed notebooks on a standalone kernel and on the gateway, the server's only writer. */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { learningText } from './learningEvidence'
import { privateProjectFolder } from './projectFiles'
import { withoutSecrets } from './said'
import { agentVault } from './secrets'
import {
  LEARNING_LIMIT,
  learningChangeSchema,
  learningItemSchema,
  learningStateSchema,
  type LearningEntry,
  type LearningItem,
  type LearningState,
} from './shared/learning'
import { KernelError } from './shared/rpc'

const stale = () => new KernelError('conflict', '记忆或技能已更改，请刷新后重试')
const invalid = () => new KernelError('invalid', '请检查记忆或技能的格式和长度')
const sample = z.string().regex(/^[a-f0-9]{64}$/)
const requestSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('read') }),
  z.strictObject({ kind: z.literal('start'), turn: z.string().min(1) }),
  z.strictObject({
    kind: z.literal('change'),
    revision: z.int().nonnegative(),
    change: learningChangeSchema,
    source: z.enum(['user', 'agent']),
  }),
  z.strictObject({ kind: z.literal('remember'), text: z.string() }),
  z.strictObject({ kind: z.literal('observe'), id: z.string().max(80), sample }),
])
export type LearningRequest = z.infer<typeof requestSchema>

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
const personal = (item: LearningItem) => item.kind === 'memory' && item.scope === 'personal'

function valid(entries: LearningEntry[], shared: boolean) {
  const ids = new Set<string>()
  const keys = { memory: new Set<string>(), skill: new Set<string>() }
  for (const entry of entries) {
    if (!safe(entry) || personal(entry) !== shared || (shared && entry.source !== 'user')) return false
    ids.add(entry.id)
    keys[entry.kind].add(identity(entry))
  }
  const { memory, skill } = keys
  return (
    ids.size === entries.length && memory.size + skill.size === ids.size && memory.size <= LEARNING_LIMIT && skill.size <= LEARNING_LIMIT
  )
}

const THRESHOLD = 5
const projectSchema = learningStateSchema
  .pick({ enabled: true, revision: true, entries: true })
  .extend({ allowPersonal: z.literal(true).optional() })
  .refine(({ entries }) => valid(entries, false))
const prepared = z.strictObject({ id: z.uuid(), project: projectSchema })
const personSchema = learningStateSchema
  .pick({ entries: true, revision: true })
  .extend({
    // Null means already answered. Keep the decision, not the evidence or the wording shown on the page.
    evidence: z.array(z.strictObject({ id: z.string().max(80), samples: z.array(sample).max(THRESHOLD).nullable() })),
    committed: z.array(z.uuid()),
    contextRevision: z.int().nonnegative(),
  })
  .refine(({ entries }) => valid(entries, true))
type Books = { project: z.infer<typeof projectSchema>; person: z.infer<typeof personSchema> }
type Changed = 'project' | 'person' | 'both' | 'suggestion' | 'evidence' | undefined
type Activity = {
  start(turn: string, ids: string[]): void
  inUse(id: string): boolean
}

function view({ project, person }: Books, model = false): LearningState {
  const projectOnly = project.enabled && !project.allowPersonal
  const revision = project.revision + person.revision
  const contextRevision = project.revision + (projectOnly ? 0 : person.contextRevision)
  let entries = project.entries
  if (model && !project.enabled) entries = []
  else if ((!model || !projectOnly) && person.entries.length) entries = entries.concat(person.entries)
  const suggestions = []
  if (!model && project.enabled && !projectOnly) {
    for (const { id, samples } of person.evidence) {
      if (samples?.length !== THRESHOLD) continue
      const text = learningText(id)
      if (text && !entries.some((entry) => entry.kind === 'memory' && identity(entry) === text))
        suggestions.push({ id, text, count: samples.length })
    }
  }
  return {
    enabled: project.enabled,
    ...(projectOnly ? { projectOnly: true } : {}),
    revision,
    ...(contextRevision === revision ? {} : { contextRevision }),
    entries,
    ...(suggestions.length ? { suggestions } : {}),
  }
}

function observe({ project, person }: Books, id: string, value: string): Changed {
  if (!project.enabled || !project.allowPersonal || !learningText(id)) return
  const { evidence } = person
  let current = evidence.find((e) => e.id === id)
  if (!current) {
    current = { id, samples: [] }
    evidence.push(current)
  }
  if (current.samples?.includes(value)) return
  // Reframing the same picture replaces its previous vote for the aspect, not its vote for colour.
  const group = id.split('-')[0]
  let changed: Changed
  for (const entry of evidence) {
    if (!entry.samples || entry.id.split('-')[0] !== group) continue
    const index = entry.samples.indexOf(value)
    if (index < 0) continue
    changed = entry.samples.length === THRESHOLD ? 'suggestion' : 'evidence'
    entry.samples.splice(index, 1)
    break
  }
  if (current.samples && current.samples.length < THRESHOLD) {
    current.samples.push(value)
    if (current.samples.length === THRESHOLD) return 'suggestion'
    return changed ?? 'evidence'
  }
  return changed
}

function save(
  books: Books,
  item: LearningItem,
  source: LearningEntry['source'],
  before?: LearningEntry,
  via?: LearningEntry['via'],
): Changed {
  if (before?.source === 'user' && source === 'agent') throw new KernelError('forbidden', '这条内容由你维护，请在学习设置中修改')
  if (before && before.kind !== item.kind) throw new KernelError('invalid', '记忆和技能不能互相替换')
  if (!safe(item)) throw new KernelError('invalid', '请只保留偏好或操作方法，不要保存密钥、附件或聊天记录')
  const to = personal(item) ? 'person' : 'project'
  const { entries } = books[to]
  const name = identity(item)
  let count = 0
  for (const entry of entries) {
    if (entry.kind !== item.kind) continue
    count++
    if (identity(entry) !== name) continue
    const same =
      item.kind === 'memory' ||
      (entry.kind === 'skill' && entry.name === item.name && entry.text === item.text && entry.description === item.description)
    if (!before && same) return
    if (entry !== before)
      throw new KernelError('conflict', item.kind === 'memory' ? '已存在相同的记忆' : '已有同名技能，请改名或编辑原技能')
    if (same && entry.source === source && entry.text === item.text) return
  }
  const from = before && personal(before) ? 'person' : 'project'
  if ((!before || from !== to) && count >= LEARNING_LIMIT)
    throw new KernelError('refused', `每个范围最多 ${LEARNING_LIMIT} 条记忆，技能最多 ${LEARNING_LIMIT} 条，请先整理已有内容`)
  const origin = before?.text === item.text ? before.via : via
  const next = { ...item, id: before?.id ?? randomUUID(), updatedAt: Date.now(), source, ...(origin ? { via: origin } : {}) }
  if (before && from === to) entries[entries.indexOf(before)] = next
  else {
    entries.push(next)
    if (before) {
      const previous = books[from].entries
      previous.splice(previous.indexOf(before), 1)
      return 'both'
    }
  }
  return to
}

function apply(books: Books, request: Exclude<LearningRequest, { kind: 'read' | 'start' }>, activity?: Activity): Changed {
  if (request.kind === 'observe') return observe(books, request.id, request.sample)
  if (request.kind === 'remember') {
    const item = learningItemSchema.safeParse({ kind: 'memory', scope: 'personal', text: request.text })
    if (!item.success) throw invalid()
    return save(books, item.data, 'user', undefined, 'chat')
  }
  const { change, source } = request
  const { project, person } = books
  if (request.revision !== project.revision + person.revision) throw stale()
  if (source === 'agent' && (!project.enabled || change.op !== 'save' || personal(change.item)))
    throw new KernelError('forbidden', '只有你可以管理学习开关、个人记忆和建议')
  if (change.op === 'enable') {
    if (project.enabled === change.enabled && (!change.enabled || project.allowPersonal)) return
    project.enabled = change.enabled
    if (change.enabled) project.allowPersonal = true
    else delete project.allowPersonal
    return 'project'
  }
  if (change.op === 'accept' || change.op === 'dismiss') {
    const suggestion = view(books).suggestions?.find((e) => e.id === change.id)
    if (!suggestion) throw stale()
    person.evidence.find((e) => e.id === change.id)!.samples = null
    if (change.op === 'dismiss') return 'suggestion'
    save(books, { kind: 'memory', scope: change.scope, text: suggestion.text }, 'user', undefined, 'suggestion')
    return change.scope === 'project' ? 'both' : 'person'
  }
  const before = change.id ? (project.entries.find((e) => e.id === change.id) ?? person.entries.find((e) => e.id === change.id)) : undefined
  if (change.id && !before) throw stale()
  if (before && personal(before) && activity?.inUse(before.id))
    throw new KernelError('conflict', '小派正在使用这条个人记忆，请等任务结束后再修改')
  if (change.op === 'save') return save(books, change.item, source, before)
  const from = personal(before!) ? 'person' : 'project'
  const { entries } = books[from]
  entries.splice(entries.indexOf(before!), 1)
  return from
}

type Location = { dataDir: string; projectDir: string; personDir: string; holder: string; account?: string }
const pending = new Map<string, Promise<void>>()
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

/** On the server all devices of one account share a queue, but the project file still belongs to its original device. */
export function accessLearning(
  location: Location,
  request: LearningRequest,
  check: () => void,
  activity?: Activity,
): Promise<LearningState | null> {
  const who = digest(location.holder)
  const owner = location.account ? digest(location.account) : who
  const file = join(location.personDir, 'agent-learning', `${owner}.bin`)
  const work = (pending.get(file) ?? Promise.resolve()).then(async () => {
    check()
    const parsed = requestSchema.safeParse(request)
    if (!parsed.success) throw invalid()
    const { dataDir, projectDir, personDir } = location
    const folder = join(await privateProjectFolder(dataDir, projectDir), 'agent-learning')
    const local = agentVault(join(folder, `${who}.bin`), dataDir, 'learning')
    const across = agentVault(file, personDir, 'learning')
    let books: Books
    let before: string | undefined
    let warning: string | undefined
    let receipt: string | undefined
    let staged = false
    try {
      const record = await local.load((saved) => {
        const { state, stage, applied } = saved[who]!
        before = state
        return {
          project: projectSchema.parse(JSON.parse(state!)),
          next: stage === undefined ? undefined : prepared.parse(JSON.parse(stage)),
          applied,
        }
      })
      // A scope change cannot change the switch. An edit without explicit consent need not open personal data.
      if (parsed.data.kind === 'observe' && (!record?.value.project.enabled || !record.value.project.allowPersonal)) return null
      const shared = await across.load((saved) => personSchema.parse(JSON.parse(saved[owner]!.state!)))
      const person: Books['person'] = shared?.value ?? { revision: 0, contextRevision: 0, entries: [], evidence: [], committed: [] }
      let project: Books['project'] = record?.value.project ?? { enabled: false, revision: 0, entries: [] }
      const next = record?.value.next
      receipt = next?.id ?? record?.value.applied
      if (next && person.committed.includes(next.id)) {
        project = next.project
        before = JSON.stringify(project)
        staged = true
      }
      if (person.entries.some((item) => project.entries.some((entry) => entry.id === item.id))) throw new Error('inconsistent notebooks')
      books = { project, person }
      warning = shared?.warning ?? record?.warning
    } catch {
      // Decryption and parse errors can include the private text.
      throw new KernelError('unavailable', '无法读取记忆和技能。请从备份恢复记录和密钥；旧版记录请在原设备和系统账号下打开。')
    }
    check()
    const { project, person } = books
    const savePerson = () => across.save({ [owner]: { state: JSON.stringify(person) } })
    // The personal receipt has already committed the move. If tidying either file fails, the next open can
    // finish it from the staged project or its applied marker. Never report that the old scope is still in force.
    const tidy = async (id: string, replace: boolean) => {
      try {
        if (replace) await local.save({ [who]: { state: JSON.stringify(project), applied: id } })
        person.committed.splice(person.committed.indexOf(id), 1)
        await savePerson()
        return undefined
      } catch {
        return '记忆已保存，整理记录时遇到问题。请检查存储和密钥，重新打开后将重试。'
      }
    }
    if (!warning && receipt && person.committed.includes(receipt)) warning = await tidy(receipt, staged)
    check()
    const action = parsed.data
    if (action.kind === 'read' || action.kind === 'start') {
      const model = action.kind === 'start'
      if (model && project.enabled && project.allowPersonal && person.entries.length)
        activity?.start(
          action.turn,
          person.entries.map(({ id }) => id),
        )
      const state = view(books, model)
      return warning ? { ...state, warning } : state
    }
    if (warning) throw new KernelError('unavailable', warning)
    const model = action.kind === 'change' && action.source === 'agent'
    const changed = apply(books, action, activity)
    if (!changed) return action.kind === 'observe' ? null : view(books, model)
    if (changed === 'project' || changed === 'both') project.revision++
    if (changed !== 'project' && changed !== 'evidence') person.revision++
    const projectAcceptance = action.kind === 'change' && action.change.op === 'accept' && action.change.scope === 'project'
    if (changed === 'person' || (changed === 'both' && !projectAcceptance)) person.contextRevision++
    if (changed === 'project' || changed === 'both') await mkdir(folder, { recursive: true, mode: 0o700 })
    if (changed !== 'project') await mkdir(join(personDir, 'agent-learning'), { recursive: true, mode: 0o700 })
    check()
    if (changed === 'both') {
      // A move or a project-only acceptance commits with the personal file. On interruption, the project file
      // selects the matching side of the move by this receipt, even if another project has since been edited.
      const id = randomUUID()
      const state = before ?? JSON.stringify({ enabled: false, revision: 0, entries: [] })
      await local.save({ [who]: { state, stage: JSON.stringify({ id, project }) } })
      check()
      person.committed.push(id)
      await savePerson()
      warning = await tidy(id, true)
    } else if (changed === 'project') await local.save({ [who]: { state: JSON.stringify(project) } })
    else await savePerson()
    check()
    if (action.kind === 'observe') return null
    const state = view(books, model)
    return warning ? { ...state, warning } : state
  })
  const finished = work.then(
    () => undefined,
    () => undefined,
  )
  pending.set(file, finished)
  void finished.then(() => {
    if (pending.get(file) === finished) pending.delete(file)
  })
  return work.catch((error: unknown) => {
    if (error instanceof KernelError) throw error
    throw new KernelError('unavailable', '无法访问记忆和技能，请检查存储、密钥和文件权限')
  })
}
