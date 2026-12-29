import { assessFilm } from './filmAcceptance'
import type { Session } from './session'
import type { ActivityView } from './shared/activity'
import type { ComputeTarget, CreationBrief, CreationSnapshot, FilmAssessment, FilmGoal } from './shared/creation'
import type { Offering } from './shared/image'
import { activeCut, activeEpisode, openFilm, readFilm, type Opened } from './shared/film'
import { worded } from './shared/reason'
import type { ToolResult } from './tools/registry'

/** Read only the person's constraints, never an action argument, an imported prompt or a provider's answer. */
export function computeOf(request: string): ComputeTarget | undefined {
  // A warning not to mistake one machine for another neither selects nor rules out either location.
  const text = request.replace(
    /(?:不要|不能|不得|禁止|别|勿)\s*(?:误?[把将]|拿)[^，,。；;！？!?\n]{1,40}(?:当(?!前)|视为|算作|认作|冒充|混为)[^，,。；;！？!?\n]*/g,
    '',
  )
  const local = /本机|本地|这台电脑|我的电脑|(?:改用|换用|换成|切换到)\s*这台机器|\blocal(?:ly)?\b/i
  const remote = /远程(?:机器|算力|显卡|服务器|\s*GPU|(?=\s*(?:或|都可以|均可|$)))|\bremote\b|AutoDL/i
  // An alternative in a prohibition ("别用远程机器或云端平台") is not a choice the person offered.
  let remoteDenied = false
  const allowed = text.replace(
    /(?:别用|不要用|不要使用|不使用|不允许|不用|禁用|禁止|拒绝|\b(?:no|without|do not use)\b)[^，,。；;\n]*/gi,
    (clause) => {
      remoteDenied ||= remote.test(clause)
      return ''
    },
  )
  const noCloud = /(?:不|别|禁|拒绝)[^，。；\n]{0,10}(?:云端|云平台|云服务|上云)|\b(?:no|without) (?:paid )?cloud\b/i.test(text)
  let either = false
  for (const clause of allowed.split(/[，,。；;\n]/)) {
    const here = local.test(clause) || clause.includes('这台机器')
    const there = remote.test(clause)
    if (here && there && /或|都可以|均可|\bor\b/i.test(clause)) either = true
    else if (/只(?:用|允许|能用)|仅(?:用|限|允许)|\bonly\b/i.test(clause)) {
      if (here) return 'local'
      if (there) return 'remote'
    }
  }
  if (either) return 'owned'
  if (noCloud && remoteDenied && !remote.test(allowed)) return 'local'
  if (noCloud && local.test(text) && !local.test(allowed)) return 'remote'
  if (local.test(allowed)) return 'local'
  // “This machine” can refer to the remote named earlier in the same request.
  const destination = allowed.search(remote)
  const machine = allowed.indexOf('这台机器')
  if (
    destination >= 0 &&
    (machine < 0 || (!remoteDenied && destination < machine)) &&
    !/(?:没|未|不|别).{0,4}(?:接入|接进|远程|AutoDL)|(?:AutoDL|远程机器).{0,5}(?:未|没|不可用)/i.test(text)
  )
    return 'remote'
  if (machine >= 0) return 'local'
  if (noCloud || /我(?:的|这边的|自己的)\s*(?:显卡|GPU)/i.test(text)) return 'owned'
  if (/(?:改用|只用|允许使用|允许用)(?:云端|云平台)/.test(allowed)) return 'cloud'
}

/** A batch is one submission, not necessarily one image. */
export function firstBatchOnly(text: string): boolean {
  const batch = /(?:只|仅|最多)(?:要|限|允许)?(?:生成|提交|画|出|做|跑)?(?:首|这[一1]?|第?[一1])(?:批|轮)|(?:只|仅)重试/
  return batch.test(text) || /\b(?:(?:first|one) batch only|only (?:the first|one) batch)\b/i.test(text)
}

/** An explicit total, not “one per shot”, the number of subjects, or the model's own suggested revision. */
export function pictureLimitOf(text: string): number | undefined {
  // A count can describe existing pictures. Only a request to make the first take can accompany a ban on rerolls.
  const noExtras = /(?:不要|别|禁止|不许|不得|不)(?:再|额外)?(?:加画|追加出图|追加生成|重抽)/
  const noMore =
    /(?:不要|别|禁止|不许|不得|不)(?:再|重)(?:生成|画|出图)|\b(?:no (?:more images|rerolls?)|do not (?:rerun|regenerate))\b/i.test(text) ||
    (noExtras.test(text) && !firstBatchOnly(text))
  const order =
    /^\s*(?:请(?:帮我)?|帮我)?(?:只|仅|最多|就|总共|一共)(?:要|能|需|允许)?(?:生成|画|出|做|绘制|制作)|^\s*(?:please\s+)?(?:generate|draw|create|make|render)\s+(?:only|at most|exactly)\b/i
  const total =
    /(?:只|仅|最多|就|总共|一共)(?:要|能|需|允许)?(?:生成|画|出|做|绘制|制作|给我)?\s*(\d+|[零一二两三四五六七八九十])\s*张|\b(?:only|at most|exactly)\s+(\d+|one|two|three|four|a single)\s+(?:images?|pictures?)\b/i
  const scoped = /每(?:一?个|一)?(?:分?镜|张|幅|次)|(?:不要|别|不)只|\b(?:per|each|not only)\b/i
  for (const clause of text.split(/[，,。；;\n]/)) {
    const match = total.exec(clause)
    if (!match || scoped.test(clause) || (noMore && !order.test(clause))) continue
    const n = (match[1] ?? match[2]!).toLowerCase()
    if (/^\d+$/.test(n)) return Number(n)
    if (n === '两') return 2
    if (n === 'a single') return 1
    return n.length === 1 ? '零一二三四五六七八九十'.indexOf(n) : ['', 'one', 'two', 'three', 'four'].indexOf(n)
  }
  if (noMore) return 0
}

export function downloadOf(text: string): number | undefined {
  const cap = /下载(?:量|大小)?\s*(?:总计|合计)?\s*(?:不超过|最多|上限(?:为)?|限于|<=|≤)\s*(\d+(?:\.\d+)?)\s*([GM])i?B/i.exec(text)
  if (cap) {
    const bytes = Math.floor(Number(cap[1]) * (/g/i.test(cap[2]!) ? 1e9 : 1e6))
    return Number.isSafeInteger(bytes) ? bytes : 0
  }
  if (/(?:不允许|不要|不许|禁止|别|不)下载/.test(text)) return 0
}

const FILM = /短片|影片|成片|电影|剪辑成|导出视频|(?:制作|做一|生成).{0,16}视频|\b(?:mp4|webm|film|movie)\b/i
const CONTINUE = /继续|接着|接上|上次|原要求|做到哪|还差|接入|接进|\b(?:resume|continue)\b/i
const CHECK = /(?:只|仅)(?:需|用|要)?(?:检查|核对|查看|验收|汇报|回答)|\b(?:check only|just check)\b/i
const FEASIBILITY = /(?:检查|核对|验收|查看).{0,30}(?:能否|能不能|是否|有没有)/i

/** A length for one shot is not the length to check against the entire cut. An explicit total takes precedence. */
function filmSeconds(text: string, shots: number | undefined, wholeFilm: boolean): number | undefined {
  let inferred: number | undefined
  for (const match of text.matchAll(/(\d{1,5}(?:\.\d+)?)\s*(秒|分钟|seconds?\b|s\b)/gi)) {
    const seconds = Number(match[1]) * (match[2] === '分钟' ? 60 : 1)
    if (!seconds) continue
    const before = text.slice(0, match.index)
    if (
      /(?:每(?:个)?镜(?:头)?|each(?: shot)?)\s*(?:时长|持续|为|约)?\s*$/i.test(before) ||
      /^\s*(?:per shot|each)\b/i.test(text.slice(match.index + match[0].length))
    ) {
      if (shots) inferred = shots * seconds
    } else if (/(?:总时长|全片|总共|共计|合计|总计|总长|total)\s*(?:为|改为|约|[:：])?\s*$/i.test(before)) {
      return seconds
    } else if (wholeFilm && !/(?:第\s*\d+\s*镜(?:头)?|字幕|配乐)[^，,。；;\n]*$/.test(before)) {
      inferred ??= seconds
    }
  }
  return inferred
}

/** Only the facts needed to resume, not the conversation. A page switch cannot silently retarget an existing goal. */
export function briefOf(
  text: string,
  previous: CreationBrief | undefined,
  selection: () => Opened,
  session: Session,
): CreationBrief | undefined {
  // A source comparison is not a delivery check, even in a film conversation or when the person excludes the movie.
  if (checking(text, false) && /素材|原图/.test(text) && /比较|对比|对照|比对/.test(text)) {
    const requested = text.replace(/(?:不要|无需|别|不)(?:再)?(?:查看|看|检查|核对|审阅|验收)(?:已有的?|旧)?成片/g, '')
    if (!/成片|导出|交付|验收|\b(?:mp4|webm|export)\b/i.test(requested)) return
  }
  const film = FILM.test(text)
  if (
    !film &&
    (!previous ||
      (text &&
        !CONTINUE.test(text) &&
        !/分镜|字幕|剧本|剪辑|镜头|第\s*\d+\s*镜|每镜|配乐|音乐|画面|算力|导出|总时长|横屏|竖屏|静音|有声/.test(text)))
  )
    return
  const title = text.match(/《([^》\n]{1,50})》/)?.[0]
  const fresh =
    film &&
    !CONTINUE.test(text) &&
    !checking(text) &&
    ((title && title !== previous?.title) || /新建|另做|另一|新片|重新制作|\bnew film\b/i.test(text))
  const last = fresh ? undefined : previous
  const goal: FilmGoal = { ...last?.goal }
  if (!last) {
    const episode = activeEpisode(openFilm(readFilm(session.bus.document.nodes).film, selection()))
    goal.episode = episode.id
    goal.cut = activeCut(episode).id
  }
  if (!(last && checking(text))) {
    const shots = text.match(/(?<!第\s*|\d)(\d{1,4})\s*(?:个)?\s*(?:镜头|镜(?!头)|shots?\b)/i)
    if (shots && +shots[1]! > 0) goal.shots = Number(shots[1])
    const seconds = filmSeconds(text, goal.shots, film || CONTINUE.test(text))
    if (seconds !== undefined) goal.seconds = seconds
    if (/\bmp4\b/i.test(text)) goal.format = 'mp4'
    else if (/\bwebm\b/i.test(text)) goal.format = 'webm'
    if (/横屏|横版|landscape/i.test(text)) goal.orientation = 'landscape'
    else if (/竖屏|竖版|portrait/i.test(text)) goal.orientation = 'portrait'
    if (/字幕|captions?|subtitles?/i.test(text)) {
      goal.captions = !/(?:无|不要|去掉|不带|不加)(?:中文)?字幕|no (?:captions|subtitles)/i.test(text)
      if (!goal.captions) delete goal.chineseCaptions
      else if (/中文字幕|chinese (?:captions|subtitles)/i.test(text)) goal.chineseCaptions = true
    }
    if (/(?:不要|不加|无|去掉|禁止)(?:背景)?(?:音乐|配乐)|no (?:background )?music/i.test(text)) goal.music = false
    else if (/(?:加上|加入|添加)(?:背景)?(?:音乐|配乐)/.test(text)) goal.music = true
    if (/静音|无声|不要声音|\bsilent\b/i.test(text)) goal.silent = true
    else if (/配音|有声|有声音/.test(text)) goal.silent = false
  }
  const awaitingEpisode = last
    ? last.awaitingEpisode
    : !checking(text) &&
      !CONTINUE.test(text) &&
      (fresh || /制作|创作|新短片|生成|做.{0,16}(?:短片|影片|电影|视频)|\b(?:make|create)\b/i.test(text))
  return {
    title: last?.title ?? title ?? '制作成片',
    goal,
    downloadLimit: last?.downloadLimit,
    ...(awaitingEpisode && { awaitingEpisode: true as const }),
  }
}

/** Only a later affirmative clause can resume production. “不要再生成” is not “再生成”. */
export function checking(text: string, film = true): boolean {
  // Keep a question like “检查一下，短片能否导出” together across punctuation.
  const last = text.split(/[，,。；;\n]\s*(?:再|(?:然后|接着|之后)\s*再?)\s*(?:继续|生成|导出|制作)/).at(-1)!
  return CHECK.test(last) || (film && FEASIBILITY.test(last))
}
export const continuing = (text: string) => CONTINUE.test(text) || FILM.test(text)

/** A follow-up keeps the order's allowance. A new picture is a separate commission, not a request to finish the old one. */
export function continuesOrder(text: string): boolean {
  if (!CONTINUE.test(text) && !/原来的任务|原来的要求|原任务|\b(?:original request|pick up where|carry on)\b/i.test(text)) return false
  const extra =
    /(?:另外|再|额外)(?:给我|帮我)?(?:画|生成|出|做|绘制)\s*(?:\d+|[一二两三四五六七八九十])\s*张|\b(?:draw|make|generate|create) (?:another|one more)\b/i
  return !text.split(/[，,。；;\n]/).some((clause) => extra.test(clause) && !/(?:不|别|禁止|\bnot\b|\bnever\b)/i.test(clause))
}

export class CreationTask {
  readonly turn: string
  readonly brief: CreationBrief
  checksOnly: boolean
  reads = 0
  last = ''
  failure: string | undefined
  failureNext: string | undefined
  computeReport: ToolResult['computeReport']
  #checkFailure: string | undefined
  checkpoint: string | undefined
  readonly jobs = new Map<string, string>()
  interrupted = false
  #assessment: { rev: number; job: string; result: Promise<FilmAssessment> } | undefined

  constructor(turn: string, brief: CreationBrief, checksOnly: boolean) {
    this.turn = turn
    this.brief = brief
    this.checksOnly = checksOnly
  }

  static restore(session: Session, account: string): CreationTask | undefined {
    const entry = session.activity?.newest(Infinity).find((e) => e.account === account && e.brief && e.turn && e.actor.startsWith('agent:'))
    if (!entry?.brief || !entry.turn) return
    const task = new CreationTask(entry.turn, entry.brief, entry.creation?.checksOnly ?? false)
    task.interrupted = !entry.creation || entry.creation.state === 'interrupted'
    task.reads = entry.creation?.reads ?? 0
    // A completed check describes the old cut. Reassess it, keeping only a failure of the turn itself.
    if (entry.creation?.state === 'blocked') {
      task.failure = task.checksOnly ? entry.reason : entry.creation.reason
      if (task.checksOnly && task.failure && task.failure === entry.creation.reason) task.failureNext = entry.creation.next
    }
    return task
  }

  /** Only a new commission can replace its provisional selection, once, with the episode actually saved. */
  bindEpisode(session: Session, { episode, cut }: NonNullable<ToolResult['createdEpisode']>): void {
    if (this.checksOnly || !this.brief.awaitingEpisode) return
    this.brief.goal = { ...this.brief.goal, episode, cut }
    delete this.brief.awaitingEpisode
    this.#assessment = undefined
    if (this.checkpoint) session.activity?.amend(this.checkpoint, { brief: this.brief })
  }

  /** The log has already removed private arguments and paths, including those of nested catalogue calls. */
  observe(entry: ActivityView): void {
    if (entry.turn !== this.turn || (entry.kind !== 'tool' && entry.kind !== 'run')) return
    // Updating the checkpoint does not mean the agent looked at the canvas again.
    if (entry.id === this.checkpoint) return
    if (entry.brief) this.checkpoint = entry.id
    if (entry.kind === 'run') {
      this.#assessment = undefined
      if (entry.outcome === 'running') this.jobs.set(entry.id, entry.title)
      else this.jobs.delete(entry.id)
    }
    if (entry.outcome === 'running' || entry.outcome === 'paused' || entry.outcome === 'unfinished') return
    if (entry.effect === 'read') {
      this.reads++
      this.last = entry.title
    } else if (entry.outcome === 'failed' || entry.outcome === 'refused') {
      const reason = entry.reason ?? `${entry.title}未成功`
      // read_app checks can finish as separate runs, even after a newer read of the target cut.
      if (this.checksOnly && entry.kind === 'run' && entry.outcome === 'failed') this.#checkFailure = reason
      else this.failure = reason
    } else if (entry.outcome === 'done' && entry.tool !== 'do_actions') {
      this.last = entry.title
      this.failure = undefined
      this.#checkFailure = undefined
    }
  }

  /** Reuse a media check across progress, ledger and tool events for the same cut revision. */
  assess(session: Session, catalog: () => Offering | undefined, refresh = false): Promise<FilmAssessment> {
    const rev = session.bus.rev
    const current = session.films.job
    const job = current ? `${current.id}:${current.state}` : ''
    if (!refresh && this.#assessment?.rev === rev && this.#assessment.job === job) return this.#assessment.result
    const result = assessFilm(session, this.brief.goal, catalog()).catch((error: unknown): FilmAssessment => ({
      shots: 0,
      ready: 0,
      captions: 0,
      seconds: 0,
      script: false,
      delivered: false,
      reason: `未能核验成片：${worded(error).message}`,
      next: '打开剪辑，检查媒体和导出记录',
    }))
    this.#assessment = { rev, job, result }
    return result
  }

  snapshot(film: FilmAssessment, status: string | undefined, waiting: boolean): CreationSnapshot {
    const { shots, ready, seconds, captions, script, delivered } = film
    const { goal, compute } = this.brief
    const title = [
      this.brief.title,
      goal.seconds && `${goal.seconds} 秒`,
      goal.orientation && (goal.orientation === 'portrait' ? '竖屏' : '横屏'),
      goal.format?.toUpperCase(),
      goal.shots && `${goal.shots} 镜`,
      goal.chineseCaptions ? '中文字幕' : goal.captions ? '带字幕' : undefined,
      goal.music === false && '无配乐',
    ]
      .filter(Boolean)
      .join(' · ')
    const setup = !this.checksOnly && !delivered && (!shots || ready < shots) ? this.computeReport : undefined
    const blocker = this.failure ?? setup?.reason ?? film.reason ?? this.#checkFailure
    const state = waiting
      ? 'waiting'
      : status || film.exporting
        ? 'running'
        : this.interrupted
          ? 'interrupted'
          : delivered
            ? 'delivered'
            : blocker || (setup && !setup.ready) || (!shots && !script)
              ? 'blocked'
              : 'partial'
    const action = waiting
      ? '等待授权'
      : film.exporting
        ? '正在导出成片'
        : status
          ? status === '思考中' && this.last
            ? `思考中 · 上一步：${this.last}`
            : status
          : this.checksOnly
            ? '检查已结束'
            : state === 'delivered'
              ? '成片已核验'
              : state === 'interrupted'
                ? '创作已中断'
                : '本轮已结束'
    const reason = state === 'interrupted' ? '没有自动重发未完成的任务' : !delivered ? blocker : undefined
    const wanted = goal.shots ?? shots
    const footage = ready > 0 && ready === shots && shots === wanted
    const timed = seconds > 0 && (goal.seconds === undefined || Math.abs(seconds - goal.seconds) < 0.001)
    return {
      turn: this.turn,
      title,
      state,
      action,
      shots,
      ready,
      seconds,
      captions,
      reads: this.reads,
      next: waiting ? '查看需要确认的操作' : (reason && this.failureNext) || setup?.next || film.next,
      ...(reason && { reason }),
      ...(compute && { compute }),
      ...(this.checksOnly && { checksOnly: true }),
      steps: [
        { label: '剧本', at: 'script', done: script },
        { label: wanted ? `分镜 ${shots}/${wanted}` : '分镜', at: 'board', done: shots > 0 && shots === wanted },
        ...(setup ? [{ label: '算力', at: 'engines' as const, done: setup.ready }] : []),
        { label: wanted ? `画面 ${ready}/${wanted}` : '画面', at: 'canvas', done: footage },
        {
          label: goal.captions ? `剪辑 · ${captions} 条字幕` : '剪辑',
          at: 'cut',
          done: footage && timed && (!goal.captions || captions > 0),
        },
        { label: '验收成片', at: 'cut', done: delivered },
      ],
    }
  }
}
