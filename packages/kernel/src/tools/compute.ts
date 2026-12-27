/** A task's next setup step comes from the same catalogues as the engine cards. Only do_actions can start it. */
import { totalmem } from 'node:os'
import type { GpuDevice, LibraryItem } from '@picreation/plugin-api'
import { z } from 'zod'
import { OWNER } from '../auth'
import { computeModels, computeRefusal, matchesCompute, type ComputeScope } from '../computeTarget'
import { cudaDevice, diskOf, fits } from '../firstRun'
import type { Machine } from '../machines/machine'
import type { KernelParts, LocalCompute } from '../parts'
import { plain } from '../plain'
import { shownWith } from '../said'
import type { BackendModel, BackendSummary, EnvInfo, GpuState } from '../shared/api'
import { RESERVE, SERVER_MACHINE, type MachineInfo } from '../shared/calls/machines'
import { canMake, canMakeFromText, inputIssue, placeOf } from '../shared/image'
import { costsNothing } from '../shared/models'
import { KernelError } from '../shared/rpc'
import { sizeText } from '../shared/size'
import { engineBuilds, engineState, envsOf, keyReason, localStart, notApproved, runsOn } from '../shared/standing'
import { matchPage } from '../sites/kit'
import type { ToolContext, ToolRegistry, ToolResult } from './registry'

const HASH_WAIT_S = 60
const outputs = ['image', 'video'] as const
type Output = (typeof outputs)[number]
const noun = { image: '图片', video: '视频' }
const input = z.strictObject({
  capability: z.enum(outputs).optional().describe('Omit to check both image and video generation.'),
  source: z
    .enum(['text', 'image', 'any'])
    .optional()
    .describe('text: prompt alone (image default); image: base picture or first frame; any: default for video or a named model.'),
  machine: z.string().min(1).optional().describe('local or an exact machine id from this tool. Never a host or login.'),
  model: z.string().min(1).optional().describe('An exact model id or name to check.'),
  waitForHash: z
    .boolean()
    .optional()
    .describe(
      `For generation only: wait up to ${HASH_WAIT_S}s for SHA-256 verification. Requires exact remote machine, model and capability.`,
    ),
})

type WorkerIndex = Pick<Machine, 'refreshModels' | 'hashingModels' | 'catalogueChanged'>

interface Parts {
  backends: Pick<KernelParts['backends'], 'info'>
  plugins: Pick<KernelParts['plugins'], 'running'>
  machines: Pick<KernelParts['machines'], 'list'> & { reachable(id: string): WorkerIndex | undefined }
  machinePreferences(): { remoteMachines: boolean }
  gateway?: KernelParts['gateway']
  gpuMonitor?: Pick<LocalCompute['gpuMonitor'], 'devices'>
  envs?: Pick<LocalCompute['envs'], 'list' | 'installProblem'>
  contributions: Pick<KernelParts['contributions'], 'list'>
  sites: Pick<KernelParts['sites'], 'sites'>
  library: { dir: string }
  downloads(): Pick<ReturnType<KernelParts['downloads']>, 'downloads'>
}

type Line = { id: string; args: unknown[]; once?: string }
interface Setup {
  name: string
  capability?: Output
  runsOn?: string
  bytes: number | null
  lines: Line[]
  licence?: { name: string; commercial: boolean } | undefined
}

const cut = shownWith(() => [])
const say = (text: string) => plain(cut(text), 100)
// An id must round-trip. Never disclose or return a shortened file path as a usable model id.
const usable = (id: string) => id.length <= 240 && cut(id) === id && plain(id, 240) === id
const gpu = ({ index, name, totalBytes, usedBytes, unified }: GpuState['devices'][number] & { unified?: boolean }) => ({
  index,
  name: say(name),
  totalBytes,
  usedBytes,
  unified,
})
const unknownSize = '无法确认完整下载大小，已按下载限制暂停，请确认下载额度或改用大小已知的模型'
const over = (bytes: number, limit: number) => `需要下载 ${sizeText(bytes)}，超过剩余的 ${limit ? sizeText(limit) : '0 B'} 限额`
const installed = (i: LibraryItem) => i.state === 'installed' || i.state === 'update'

/** What the installer would reject, before recommending a gigabyte-scale environment. */
async function envProblem(parts: Parts, env: EnvInfo, devices: readonly GpuDevice[]) {
  if (env.state === 'installing') return '运行环境正在安装'
  if (env.state === 'failed') return env.problem ?? '运行环境安装失败'
  if (env.state !== 'ready') return parts.envs!.installProblem(env.plugin, env.id, devices)
  return undefined
}

function available(parts: Parts, b: BackendSummary, machines: MachineInfo[]): string | undefined {
  if (b.machine !== undefined) {
    const m = machines.find((m) => m.id === b.machine)
    if (!m) return '找不到远程机器'
    if (b.machineOffline || m.state.state !== 'connected') return '远程机器未连接'
    if (m.unanswered) return '远程引擎尚未停止'
  } else if (!b.cloud && !parts.plugins.running(b.plugin)) return b.starting ? '插件正在启动' : '引擎插件未安装、已停用或启动失败'
  return b.library?.unsupported ?? keyReason(b)
}

/** A worker may offer workflows without owning their files. Neither a template count nor an engine's file list proves readiness. */
export function remoteModelIssue(
  backends: BackendSummary[],
  models: BackendModel[],
  matches: (m: BackendModel) => boolean,
  expected: boolean,
  awaitingHash?: ReadonlySet<string>,
  textImage = false,
) {
  const remote = backends.filter((b) => b.machine && !b.cloud && !b.machineOffline)
  if (!remote.length)
    return expected
      ? { reason: '未收到远程生成引擎的模型目录', next: '检查远程机器连接，在远程机器上安装或启用生成引擎后重新检查算力。' }
      : undefined
  const running = remote.filter((b) => b.ready || b.noModels)
  if (!running.length) {
    const absent = remote.find((b) => !b.library?.unsupported && engineBuilds(b).length && engineState(b) === 'absent')
    if (absent) return { reason: `远程引擎「${say(absent.name)}」尚未安装`, next: '在远程机器上安装或连接兼容的引擎，然后重新检查算力。' }
    const first = remote[0]!
    return {
      reason: say(first.library?.unsupported ?? first.problem ?? first.busy ?? '远程引擎尚未就绪'),
      next: '检查远程引擎的启动状态，待引擎报告模型后重新检查算力。',
    }
  }
  const offered = models.filter((m) => running.some((b) => b.id === m.backend))
  const matched = offered.filter(matches)
  const choices = matched.length ? matched : offered
  const incomplete = choices.length > 0 && choices.every((m) => !m.approval && (m.lacking?.length || m.unfit))
  const templates = choices.length > 0 && choices.every((m) => m.opensInEngine)
  const gap = running.find((b) => b.unindexed && awaitingHash?.has(b.id)) ?? running.find((b) => b.unindexed)
  if (gap && (!matched.length || incomplete)) {
    const prefix = templates ? '仅列出不匹配或未就绪的工作流模板；' : ''
    if (awaitingHash?.has(gap.id))
      return {
        reason: `${prefix}Worker 模型库已找到远程引擎列出的文件，尚未完成 SHA-256 校验`,
        next: '等待 Worker 完成 SHA-256 校验后重新检查算力，无需重复添加文件。若一直未完成，请检查文件是否完整、可读。',
      }
    return {
      reason: `${prefix}远程引擎发现 ${gap.unindexed} 个文件未索引，${awaitingHash ? 'Worker 未报告匹配的 SHA-256 校验任务' : '尚未确认 SHA-256 校验状态'}`,
      next: '检查完整文件是否在该 Worker 的模型库内、文件名是否唯一，然后重新检查算力。',
    }
  }
  if (incomplete) {
    const model = choices.find((m) => !m.opensInEngine) ?? choices[0]!
    const why = say(model.unfit ?? `缺少${model.lacking!.join('、')}`)
    return {
      reason: templates ? `远程引擎只列出了未就绪的工作流模板：${why}` : `远程模型${why}`,
      next: '补齐所需的模型文件和节点，或在远程引擎和 Worker 模型库中添加兼容模型，再重新检查算力。',
    }
  }
  if (!matched.length) {
    const empty = running.find((b) => b.noModels && b.problem)
    if (textImage && !empty && offered.some((m) => !canMakeFromText(m, 'image') && supports(m, 'image', 'any')))
      return {
        reason: `远程引擎没有匹配的文生图模型，${templates ? '现有工作流模板' : '部分模型'}不接收提示词或需要输入图片`,
        next: '在远程引擎和 Worker 模型库中添加能仅凭提示词生成图片的模型，再重新检查算力。',
      }
    return {
      reason: empty ? say(empty.problem!) : '远程引擎未列出匹配的可用模型',
      next: '核对模型名称和生成类型；确认远程引擎和 Worker 模型库都能识别该文件，再重新检查算力。',
    }
  }
}

/** Only an already connected admin client can refresh the worker's configured roots. Hashing finishes via normal catalogue events. */
const scans = new WeakMap<WorkerIndex, { turn: string; done: Promise<void> }>()

type Source = NonNullable<z.infer<typeof input>['source']>

function supports(model: BackendModel, output: Output, source: Source): boolean {
  if (source === 'text') return canMakeFromText(model, output)
  const offer = { models: [model], backends: [] }
  if (source === 'image') {
    const role = output === 'image' ? 'init' : 'first'
    return model.capabilities.includes(`image-to-${output}`) && !inputIssue(offer, model.id, output, [role])
  }
  return canMake(offer, model.id, output)
}

/** An item without declared capabilities is not a generator, except for the plugin's recommended first picture. */
function offers(item: LibraryItem, output: Output, source: Source, starter: LibraryItem | undefined, listed: BackendModel[]): boolean {
  if (item.kind !== 'model') return false
  const model = listed.find((m) => m.id === item.id)
  if (model && (model.unfit || model.approval || model.lacking?.length || !supports(model, output, source))) return false
  if (!item.capabilities) return output === 'image' && source !== 'image' && item === starter
  return source === 'any'
    ? item.capabilities.some((c) => c === `text-to-${output}` || c === `image-to-${output}`)
    : item.capabilities.includes(`${source}-to-${output}`)
}

/** The engine build and model are separate items. Installed files never count as a runnable catalogue entry. */
function librarySetup(b: BackendSummary, envs: EnvInfo[], capability: Output, model?: LibraryItem): Setup | string | undefined {
  const builds = engineBuilds(b)
  const build = builds.find((i) => i.recommended)
  const needEngine = !b.ready && !b.noModels && !builds.some(installed)
  const download = (i: LibraryItem): Line => ({ id: 'libraryCall', args: ['download', [i.id], b.id] })
  if (needEngine && builds.length && !build) return '没有适配此机器的推荐引擎版本'
  const items = [...(needEngine && build ? [build] : []), ...(model && !installed(model) ? [model] : [])]
  const stuck = items.find((i) => i.state !== 'available')
  if (stuck) return stuck.problem ?? (stuck.state === 'failed' ? '下载失败' : stuck.paused ? '下载已暂停' : '正在下载，请等待已有任务')
  if (items.some((i) => !usable(i.id))) return '没有可安全使用的下载编号'
  const lines = items.map(download)
  // A managed engine build brings its own Python environment. Only a standalone environment needs envInstall.
  const env = !builds.length && !b.ready && envs.find((e) => e.state !== 'ready')
  if (env) lines.unshift({ id: 'envInstall', args: [env.plugin, env.id] })
  if (!lines.length) return model && installed(model) ? '模型已下载，但引擎尚未报告就绪' : undefined
  return {
    name: say(model ? `${b.name} · ${model.name}` : b.name),
    capability,
    runsOn: b.id,
    // Python's declared bytes are an estimate, excluding Python itself and uv, not a bound.
    bytes: env || items.some((i) => i.size === undefined) ? null : items.reduce((sum, i) => sum + i.size!, 0),
    lines,
    licence: model?.licence && { name: say(model.licence.name), commercial: model.licence.commercial },
  }
}

async function prepare(parts: Parts, query: z.infer<typeof input>, ctx: ToolContext, signal: AbortSignal): Promise<ToolResult> {
  const exact =
    query.machine?.trim() &&
    query.machine !== 'local' &&
    query.machine !== SERVER_MACHINE &&
    query.capability &&
    query.model?.trim() &&
    usable(query.model)
  if (query.waitForHash && !exact)
    throw new KernelError('invalid', 'waitForHash 需要指定远程机器 machine、模型 model 和生成类型 capability')
  const target = ctx.compute ?? 'owned'
  const check = () => {
    ctx.signal.throwIfAborted()
    if (signal.aborted) throw new KernelError('unavailable', '项目已关闭，已停止检查远程模型')
    const now = ctx.compute ?? 'owned'
    if (target !== now) throw computeRefusal(now)
  }
  const admin = !!ctx.principal?.scopes.includes('admin')
  const local = admin && !parts.gateway && (target === 'owned' || target === 'local') && (!query.machine || query.machine === 'local')
  const remote = admin && (target === 'owned' || target === 'remote') && query.machine !== 'local'
  const enabled = remote && (!!parts.gateway || parts.machinePreferences().remoteMachines)
  const devices = local ? (parts.gpuMonitor?.devices() ?? []) : []
  const ramBytes = local ? totalmem() : 0
  const envs = local ? (parts.envs?.list() ?? []) : []
  const requested = query.capability ? [query.capability] : outputs
  const sourceFor = (output: Output): Source => query.source ?? (output === 'image' && !query.model ? 'text' : 'any')
  const selected = (m: { id: string; name: string; fileSuffix?: string }) =>
    !query.model || m.id === query.model || m.name === query.model || (m.fileSuffix !== undefined && m.name + m.fileSuffix === query.model)
  const inspect = () => {
    const machines = enabled ? parts.machines.list().filter((m) => !query.machine || m.id === query.machine) : []
    const info = parts.backends.info(ctx.account ?? OWNER)
    const here = info.backends.filter((b) => matchesCompute(b, target) && (!query.machine || (b.machine ?? 'local') === query.machine))
    const problems = new Map(here.map((b) => [b, admin ? available(parts, b, machines) : undefined]))
    const runnable = computeModels(info, target)
    const priority = (m: BackendModel) => {
      const backend = here.find((b) => b.id === m.backend)
      return backend && costsNothing(backend, m) ? 0 : 1
    }
    if (runnable.length > 1 && target === 'owned') runnable.sort((a, b) => priority(a) - priority(b))
    const ready = requested.flatMap((capability) => {
      const list = []
      for (const m of runnable) {
        const b = here.find((b) => b.id === m.backend)
        if (!b || problems.get(b) || !selected(m) || !supports(m, capability, sourceFor(capability)) || !usable(m.id)) continue
        list.push({
          capability,
          model: m.id,
          runsOn: b.id,
          name: say(m.name),
          fromText: canMakeFromText(m, capability),
          mayCost: !costsNothing(b, m),
          ...(placeOf(info, m.id) !== b.id && { select: { lines: [{ id: 'runOn', args: [m.id, b.id], once: `place:${b.id}:${m.id}` }] } }),
        })
        if (list.length === 3) break
      }
      return list
    })
    return { info, machines, here, problems, ready, missing: requested.filter((kind) => !ready.some((m) => m.capability === kind)) }
  }
  let current = inspect()
  const awaitingHash = new Set<string>()
  let timedOut = false
  if (!parts.gateway && ctx.turn) {
    for (const m of current.machines) {
      if (!current.missing.length) break
      if (m.id === SERVER_MACHINE || m.state.state !== 'connected' || m.unanswered) continue
      // A running engine may list only incomplete templates until its next discovery, without either warning flag.
      const engines = current.here.filter(
        (b) =>
          b.machine === m.id &&
          !b.cloud &&
          !current.problems.get(b) &&
          (b.unindexed || b.noModels || (b.ready && !current.ready.some((r) => r.runsOn === b.id))),
      )
      if (!engines.length) continue
      const worker = parts.machines.reachable(m.id)
      if (!worker) continue
      let scan = scans.get(worker)
      if (scan?.turn !== ctx.turn) {
        scan = {
          turn: ctx.turn,
          done: worker.refreshModels(
            engines.filter((b) => b.library).map((b) => b.id),
            AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
          ),
        }
        scans.set(worker, scan)
      }
      try {
        await scan.done
      } catch (cause) {
        check()
        throw new KernelError('unavailable', '刷新远程模型目录失败，请检查引擎和 Worker 的连接及模型库读取权限后重试', { cause })
      }
      check()
      current = inspect()
      const verifying = () =>
        worker
          .hashingModels(query.model, query.capability)
          .filter((id) => current.here.some((b) => b.id === id && b.unindexed && !current.problems.get(b)))
      let pending = verifying()
      if (query.waitForHash && current.missing.length && pending.length) {
        const timeout = new AbortController()
        const timer = setTimeout(() => timeout.abort(), HASH_WAIT_S * 1000)
        const end = AbortSignal.any([signal, timeout.signal])
        try {
          ctx.progress('等待 Worker 完成模型 SHA-256 校验')
          // Re-read after each publication: a different file may have finished, or this one may have disappeared.
          while (!end.aborted && current.missing.length && pending.length) {
            await worker.catalogueChanged(end)
            check()
            current = inspect()
            pending = verifying()
          }
          timedOut = timeout.signal.aborted && !!current.missing.length && !!pending.length
        } finally {
          clearTimeout(timer)
        }
      }
      for (const id of pending) awaitingHash.add(id)
    }
  }
  const { info, machines, here, problems, ready, missing } = current
  const canWait = exact && missing.length > 0 && awaitingHash.size > 0
  const textImage = missing.includes('image') && sourceFor('image') === 'text'
  const relevant = (m: BackendModel) =>
    selected(m) && ((!!query.model && !!m.unfit) || missing.some((kind) => supports(m, kind, sourceFor(kind))))
  const blockers = new Set<string>()
  const reject = (why: string) => blockers.add(say(why))
  const setups: Setup[] = []
  if (missing.length && !admin) reject('没有管理机器和安装引擎的权限，需要所有者授权')
  if (missing.length && remote && !machines.length && (!local || query.machine)) {
    if (!enabled && !query.machine) {
      reject('远程机器功能已关闭，启用时可能连接按时计费的机器')
      setups.push({
        name: '启用远程机器',
        bytes: 0,
        lines: [{ id: 'savePreferences', args: [{ remoteMachines: true }], once: 'enable-machines' }],
      })
    } else reject(query.machine ? '没有这台远程机器，请核对机器编号' : '没有已配置的远程机器，需由本人核对主机指纹并添加机器')
  }
  if (missing.length && admin && !canWait) {
    if (info.starting && !here.length) reject('引擎插件正在启动，尚未收到模型目录')
    for (const b of here) {
      const problem = problems.get(b)
      if (problem) {
        reject(`${b.name}：${problem}`)
        continue
      }
      if (b.cloud || b.machine === SERVER_MACHINE) continue
      const own = b.machine ? [] : envsOf(b, envs)
      const state = engineState(b, own)
      if (state === 'installing' || state === 'starting') {
        reject(`${b.name}：${state === 'installing' ? '正在安装，请等待已有任务' : '正在启动'}`)
        continue
      }
      const listed = info.models.filter((m) => m.backend === b.id && selected(m))
      for (const m of listed) {
        if (blockers.size >= 5) break
        if (!relevant(m)) continue
        const why = m.unfit ?? (m.approval && notApproved(m.approval)) ?? (m.lacking?.length ? `缺少${m.lacking.join('、')}` : undefined)
        if (why) reject(`${m.name}：${why}`)
      }
      const start = localStart([b], own, b.machine)
      for (const capability of missing) {
        const source = sourceFor(capability)
        const found = listed.some((m) => !m.unfit && !m.approval && !m.lacking?.length && supports(m, capability, source))
        const candidates = found
          ? [undefined]
          : b.library?.items.filter((i) => selected(i) && offers(i, capability, source, start?.model, listed))
        if (!candidates?.length) continue
        const env = own.find((e) => e.state !== 'ready')
        const why = env && (await envProblem(parts, env, devices))
        if (why) {
          reject(`${b.name}：${why}`)
          continue
        }
        for (const model of candidates) {
          const plan = librarySetup(b, own, capability, model)
          if (typeof plan === 'string') reject(`${b.name}：${plan}`)
          else if (plan) setups.push(plan)
        }
      }
      const why = b.library?.problem ?? b.problem
      if (!b.ready && why) reject(`${b.name}：${why}`)
    }
    if (local && missing.includes('image') && query.source !== 'image' && !setups.some((s) => s.capability === 'image')) {
      const card = cudaDevice(devices)
      const plans = parts.contributions.list('starterPlans', { enabled: true })
      for (const { plugin, id, data } of plans) {
        const key = `${plugin}/${id}`
        if (!selected({ id: key, name: data.name })) continue
        const b = here.find((b) => b.plugin === plugin && b.id === data.backend)
        const env = b && envs.find((e) => e.id === data.env && runsOn(e.plugin, e.backend, b))
        if (!b || problems.get(b) || !env || b.starting) continue
        if (!card || !fits(data, card.totalBytes, ramBytes)) {
          reject(`${data.name} 需要 NVIDIA 独立显卡、${data.vramGb} GB 显存${data.ramGb ? `和 ${data.ramGb} GB 内存` : ''}`)
          continue
        }
        const issue = await envProblem(parts, env, devices)
        if (issue) {
          reject(issue)
          break
        }
        if (
          !matchPage(
            (await parts.sites.sites()).map((s) => s.rule),
            data.page,
          )
        ) {
          reject('缺少读取模型网站的插件')
          continue
        }
        const file = parts.downloads().downloads.find((d) => d.starter === key)
        if (file) {
          reject(file.problem ?? (file.state === 'done' ? '模型已下载，但引擎尚未报告就绪' : '已有下载记录，请先检查原任务'))
          break
        }
        if (data.signIn) {
          reject(`${data.name} 需要本人先登录并同意模型许可`)
          continue
        }
        setups.push({
          name: say(data.name),
          capability: 'image',
          runsOn: b.id,
          bytes: null,
          licence: { name: say(data.licence.name), commercial: data.licence.commercial },
          lines: [{ id: 'startStarter', args: [key] }],
        })
        break
      }
    }
    for (const m of machines) {
      if (m.state.state !== 'disconnected' || m.id === SERVER_MACHINE) continue
      if (target !== 'remote' && !query.machine && !here.some((b) => b.machine === m.id)) continue
      setups.push({
        name: `连接${m.billed ? '按时计费的' : ''}远程机器「${say(m.name)}」`,
        bytes: 0,
        lines: [{ id: 'machinesConnect', args: [m.id], once: `connect:${m.id}` }],
      })
    }
  }
  let freeBytes: number | undefined
  let step: Setup | undefined
  let limit: string | undefined
  for (const setup of setups) {
    if (setup.runsOn && awaitingHash.has(setup.runsOn)) continue
    const bytes = setup.bytes
    if (ctx.downloadLimit !== undefined && (bytes === null || bytes > ctx.downloadLimit)) {
      limit ??= bytes === null ? unknownSize : over(bytes, ctx.downloadLimit)
      continue
    }
    const b = here.find((b) => b.id === setup.runsOn)
    if (b && bytes !== null && bytes > 0) {
      const machine = machines.find((m) => m.id === b.machine)
      if (!machine) freeBytes ??= (await diskOf(parts.library.dir)).freeBytes
      const room = machine ? machine.disk && machine.disk.free - RESERVE : freeBytes
      if (room !== undefined && bytes > room) {
        limit ??= `${say(b.name)} 磁盘空间不足，需要 ${sizeText(bytes)}`
        continue
      }
    }
    step = setup
    break
  }
  check()
  const needs = missing.map((kind) => noun[kind]).join('和')
  const gap = here.some((b) => b.unindexed && !problems.get(b))
  const recovery =
    missing.length && remote && (gap || (!step && !limit && !local))
      ? remoteModelIssue(
          here.filter((b) => !problems.get(b)),
          info.models,
          relevant,
          !here.length && !info.starting && machines.some((m) => m.state.state === 'connected'),
          awaitingHash,
          textImage,
        )
      : undefined
  const unavailable = textImage ? '没有可用的文生图模型或兼容的引擎插件' : `没有可用的${needs}模型或兼容的引擎插件`
  const reason = timedOut
    ? '等待 Worker 完成模型 SHA-256 校验超时'
    : missing.length
      ? (recovery?.reason ?? (step ? `${needs}生成尚未就绪` : (limit ?? [...blockers][0] ?? unavailable)))
      : undefined
  const suggestion =
    recovery?.next ??
    (step &&
      `${step.name}${step.bytes === null ? '（完整下载大小未知）' : step.bytes ? `（下载 ${sizeText(step.bytes)}）` : ''}，经授权后准备并复查`)
  const report = {
    target,
    ready,
    ...(ready.some((m) => m.select) && {
      use: 'Pass runsOn directly to create_pictures or edit_recipes unless already selected. Use select only for actions without runsOn.',
    }),
    missing,
    blockers: [...new Set([...(reason ? [reason] : []), ...blockers])].slice(0, 5),
    ...(recovery && { guidance: recovery.next }),
    ...(canWait && !query.waitForHash && { wait: { tool: 'prepare_compute', args: { ...query, waitForHash: true } } }),
    downloadLimit: ctx.downloadLimit,
    ...(local && { local: { ramBytes, gpus: devices.slice(0, 4).map(gpu), freeBytes } }),
    ...(remote && {
      machines: machines.slice(0, 8).map(({ id, name, state, billed, gpus, rate }) => ({
        id,
        name: say(name),
        state: state.state,
        billed,
        rate: rate && { amount: rate.amount, currency: say(rate.currency) },
        gpus: gpus?.slice(0, 4).map(gpu),
      })),
    }),
    ...(step && {
      setup: { name: step.name, capability: step.capability, runsOn: step.runsOn, bytes: step.bytes, licence: step.licence },
      next: { lines: step.lines },
      verify: {
        tool: 'prepare_compute',
        args: { capability: step.capability ?? query.capability, machine: query.machine, source: query.source },
      },
    }),
  }
  // An image offer and a video offer need not be the same model or run on the same machine.
  const example = query.capability ? ready[0] : undefined
  const backend = example && here.find((b) => b.id === example.runsOn)
  const machine = backend?.machine
    ? machines.find((m) => m.id === backend.machine)
    : !local && machines.length === 1
      ? machines[0]
      : undefined
  return {
    text: JSON.stringify(report),
    inspection: { location: machine?.name ?? backend?.name, model: example?.name ?? (canWait ? query.model : undefined) },
    computeReport: { ready: !missing.length, ...(reason && { reason }), ...(suggestion && { next: suggestion }) },
  }
}

export function registerComputeTools(registry: ToolRegistry, parts: Parts): void {
  registry.register({
    name: 'prepare_compute',
    title: '检查生成算力',
    description:
      'Find ready image/video models. Pass runsOn directly to create_pictures or edit_recipes unless already selected. ' +
      'Use select only for actions without runsOn, such as storyboard cards. For generation, follow wait to await a pending hash without polling. ' +
      'For setup, pass next to do_actions, wait, then recheck.',
    source: 'builtin',
    effect: 'read',
    input,
    does: [],
    run: (args, ctx) => ctx.session.alongside((ending) => prepare(parts, args, ctx, AbortSignal.any([ctx.signal, ending]))),
  })
}

type DownloadContext = Pick<ToolContext, 'limits' | 'downloadLimit' | 'reserveDownload'>
export const remaining = (ctx: DownloadContext) => ctx.limits?.downloadLimit ?? ctx.downloadLimit

/** Inspection and consent may check a download, but only starting it spends the allowance. */
export function checkDownload(ctx: DownloadContext, bytes: number | undefined): number | undefined {
  const limit = remaining(ctx)
  if (limit === undefined) return
  if (bytes === undefined || !Number.isSafeInteger(bytes) || bytes < 0 || !ctx.reserveDownload)
    throw new KernelError('refused', unknownSize)
  if (bytes > limit) throw new KernelError('refused', over(bytes, limit))
  return bytes
}

export function reserveDownload(ctx: DownloadContext, bytes: number | undefined): void {
  const charge = checkDownload(ctx, bytes)
  if (charge !== undefined) ctx.reserveDownload!(charge)
}

/** A queued run or a plugin can first need a component long after the call and its approval. */
export function computeScope(ctx: DownloadContext & Pick<ToolContext, 'compute'>): ComputeScope | undefined {
  if (!ctx.limits && ctx.downloadLimit === undefined) return ctx.compute
  return {
    get compute() {
      return ctx.limits?.compute ?? ctx.compute
    },
    get downloadLimit() {
      return remaining(ctx)
    },
    get pictures() {
      return ctx.limits?.pictures
    },
    reserveComponent: (bytes) => reserveDownload(ctx, bytes),
  }
}

export function reserveSiteDownload(
  parts: { sites: Pick<KernelParts['sites'], 'offer'>; library: Pick<KernelParts['library'], 'list'>; gateway: KernelParts['gateway'] },
  request: { offer: string; group?: string | undefined; files?: string[] | undefined },
  ctx: DownloadContext,
): void {
  if (remaining(ctx) === undefined) return
  const offer = parts.sites.offer(request.offer)
  const files =
    request.group !== undefined
      ? offer?.groups.find((g) => g.id === request.group)?.files
      : request.files?.map((id) => offer?.files.find((file) => file.id === id))
  const known = !parts.gateway && request.files && new Set(parts.library.list().map((m) => m.sha256))
  let bytes = 0
  for (const file of files ?? []) {
    if (file?.sha256 && known && known.has(file.sha256)) continue
    if (file?.size === undefined) throw new KernelError('refused', unknownSize)
    bytes += file.size
  }
  reserveDownload(ctx, files?.length ? bytes : undefined)
}
