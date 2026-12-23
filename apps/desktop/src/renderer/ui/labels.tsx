/**
 * The kit's small labels: what a thing is (Chip), how many (CountBadge), how it stands (StatusDot, Status), a value
 * under its name (Stat), the keys a view takes (KeyHints), the surface they sit on (Card), what a page with nothing on
 * it yet says (Empty), the words a failure came in (FailureDetails), and a control that cannot be used here and why
 * (Unavailable). Pages show information with these instead of joining words with 「·」, and never restyle them locally.
 */
import { createContext, useContext, useState, type ReactNode } from 'react'
import { Download, Engine, Eye, Key, Machine, Monitor, Off, People, Settings, Unlink } from '../icons'

/** The meaning a label's colour carries. `accent` is the star's own light: what is chosen or the app's own. */
export type Tone = 'neutral' | 'ok' | 'warn' | 'danger' | 'info' | 'video' | 'accent'

/**
 * An icon and a label, with `tip` what the label is too short to say. With `onClick` it is a filter that is switched on
 * and off, so it is a button that says whether it is pressed.
 */
export function Chip({
  icon,
  tone = 'neutral',
  selected,
  tip,
  onClick,
  children,
}: {
  icon?: ReactNode
  tone?: Tone
  selected?: boolean
  tip?: string | undefined
  onClick?: () => void
  children: ReactNode
}) {
  const className = `ui-chip ui-${tone}`
  const content = (
    <>
      {icon}
      {children}
    </>
  )
  return onClick ? (
    <button type="button" className={className} aria-pressed={selected ?? false} data-tip={tip} onClick={onClick}>
      {content}
    </button>
  ) : (
    <span className={className} data-tip={tip} aria-description={tip}>
      {content}
    </span>
  )
}

/** A number on a tab or an icon: the active downloads in `accent`, what may cost money in `warn`, failures in `danger`. */
export const CountBadge = ({ count, tone = 'neutral' }: { count: number; tone?: 'neutral' | 'accent' | 'warn' | 'danger' }) => (
  <span className={`ui-count ui-${tone}`}>{count}</span>
)

/**
 * A state as a dot. Beside words that say the state it is hidden from screen readers; alone it needs `label`, since
 * a colour is not read out.
 */
export const StatusDot = ({ tone, label }: { tone: Tone; label?: string }) =>
  label ? (
    <span className={`ui-dot ui-${tone}`} role="img" aria-label={label} />
  ) : (
    <span className={`ui-dot ui-${tone}`} aria-hidden="true" />
  )

/** A state in a pill: its dot and its word, and as `tip` the word and why (`blockedTip`). */
export const Status = ({ tone, tip, children }: { tone: Tone; tip?: string | undefined; children: ReactNode }) => (
  <span className="ui-chip ui-status ui-neutral" data-tip={tip} aria-description={tip}>
    <StatusDot tone={tone} />
    {children}
  </span>
)

/**
 * A small name above its value; `mono` sets numbers in figures of one width, so that a changing one does not jump, and
 * `code` what is read letter by letter, as a fingerprint or an address, in letters of one width too.
 */
export const Stat = ({ label, mono, code, children }: { label: string; mono?: boolean; code?: boolean; children: ReactNode }) => (
  <span className="ui-stat">
    <span className="ui-stat-label">{label}</span>
    <span className={`ui-stat-value${code ? ' ui-mono' : mono ? ' ui-digits' : ''}`}>{children}</span>
  </span>
)

/** Shortcuts as a row of each key's cap and what it does, rather than a sentence that lists them. */
export const KeyHints = ({ keys, className }: { keys: readonly (readonly [string, string])[]; className?: string }) => (
  <span className={className ? `ui-keys ${className}` : 'ui-keys'}>
    {keys.map(([key, what]) => (
      <span key={key}>
        <kbd>{key}</kbd>
        {what}
      </span>
    ))}
  </span>
)

/** A surface told apart from the page by tone, never by a line. `className` lays it out; it does not restyle it. */
export const Card = ({ className, children }: { className?: string; children: ReactNode }) => (
  <div className={className ? `ui-card ${className}` : 'ui-card'}>{children}</div>
)

/**
 * A page or a part of one with nothing in it yet: what it is for, in a sentence, and the ways to fill it, its children,
 * each one step.
 */
export const Empty = ({ title, text, children }: { title: string; text: string; children: ReactNode }) => (
  <Card className="ui-empty">
    <h3>{title}</h3>
    <p>{text}</p>
    <div className="ui-empty-ways">{children}</div>
  </Card>
)

/**
 * The words that say a control cannot be used here, or a run cannot go: the app's fixed set, so the same state reads
 * the same everywhere. A tip says the word, a colon and one clause of why (`blockedTip`).
 */
export const BLOCKED = {
  desktop: '需桌面版',
  uninstalled: '未安装',
  stopped: '未启动',
  off: '已停用',
  disconnected: '未连接',
  key: '需密钥',
  invalidKey: '密钥无效',
  denied: '无权限',
  owner: '仅所有者',
  viewer: '仅查看',
  unsupported: '不支持',
  room: '空间不足',
  unset: '待设置',
  localOnly: '仅本机',
  pending: '待批准',
} as const

type Blocked = keyof typeof BLOCKED

/**
 * A state's tip: its word, then why after a colon when there is a why, 「待设置：还没有填写指令」. The tip has that one colon:
 * a why with its own, as a kernel's or a plugin's 「显存不足：2896×1440 超过 4 MP」, has them read as commas, or it would
 * read as a word and two reasons.
 */
export const stateTip = (word: string, why?: string): string => (why ? `${word}：${why.replaceAll('：', '，')}` : word)

/** A blocked state's tip (`stateTip`), 「需桌面版：浏览器无法打开本机文件夹」. */
export const blockedTip = (state: Blocked, why?: string): string => stateTip(BLOCKED[state], why)

/** Why a new video cannot be started, from the add panel or from a video's menu alike: no model that makes one can run. */
export const NO_VIDEO = blockedTip('uninstalled', '没有能生成视频的模型')

/** What the canvas of a project shared to be looked at only answers an edit with: a double-click, a paste or a drop. */
export const ASK_TO_EDIT = blockedTip('viewer', '向所有者申请编辑')

/**
 * What running again does while a platform still has a job that was lost, or that is done and could not be stored, and
 * what ordering another in its place does.
 */
export const WAITS_AGAIN = '继续等待已提交的任务，不会再次计费'
export const FETCHES_AGAIN = '取回已完成的结果，不会再次计费'
export const ORDERS_AGAIN = '提交新的任务，会再次计费'

/**
 * A state of the set on something that is no control of its own, such as an option to pick: its icon and word, with
 * the tip of the word and why.
 */
export const StateBadge = ({ state, why, icon }: { state: Blocked; why: string; icon: ReactNode }) => (
  <span className="unavailable-badge" data-tip={blockedTip(state, why)}>
    {icon}
    <span className="unavailable-word">{BLOCKED[state]}</span>
  </span>
)

/**
 * Why a control is shown but cannot be used here: `desktop`, only the desktop app can carry it out, as in a browser;
 * `admin`, it changes the machine, and the page's token may not; `server`, in a desktop window on a server, what it
 * acts on is on the server and not on this computer; `owner`, it is another person's project shared with this one;
 * `viewer`, that project is shared to be looked at only; `off`, a setting it hangs on is turned off, which `why` names;
 * `unsupported`, this machine cannot run it, `uninstalled`, what it needs is not installed, `stopped`, that is not
 * running, `key`, a platform it needs has no key, `invalidKey`, it refused the key, and `disconnected`, that platform
 * was not reached, each saying why in `why`, `room`, the disk it would go on has too little room left, `why` saying
 * how much is missing, `unset`, what it runs lacks a setting it needs, which `why` names, and `localOnly`, it opens a
 * page only the machine it is on reaches, such as an engine's on a server, which `why` names.
 */
export type UnavailableReason =
  | 'desktop'
  | 'admin'
  | 'server'
  | 'owner'
  | 'viewer'
  | 'off'
  | 'unsupported'
  | 'uninstalled'
  | 'stopped'
  | 'key'
  | 'invalidKey'
  | 'disconnected'
  | 'room'
  | 'unset'
  | 'localOnly'

/**
 * Whether the page is on a server (`session().server`), whose machine its administrator manages; elsewhere the machine
 * is its owner's, who lent the page a token without `admin`.
 */
export const OnServer = createContext(false)

/** Each reason's state, and the clause that says why when the caller gives none. */
const UNAVAILABLE: Record<
  UnavailableReason,
  { marked: (server: boolean) => { state: Blocked; why?: string }; Badge: (props: { size?: number }) => ReactNode }
> = {
  desktop: { marked: () => ({ state: 'desktop' }), Badge: Monitor },
  admin: { marked: (server) => (server ? { state: 'denied', why: '由服务器管理员管理' } : { state: 'owner' }), Badge: Machine },
  server: { marked: () => ({ state: 'unsupported', why: '在服务器上' }), Badge: Machine },
  owner: { marked: () => ({ state: 'owner' }), Badge: People },
  viewer: { marked: () => ({ state: 'viewer' }), Badge: Eye },
  off: { marked: () => ({ state: 'off' }), Badge: Off },
  unsupported: { marked: () => ({ state: 'unsupported' }), Badge: Machine },
  uninstalled: { marked: () => ({ state: 'uninstalled' }), Badge: Download },
  stopped: { marked: () => ({ state: 'stopped' }), Badge: Engine },
  key: { marked: () => ({ state: 'key' }), Badge: Key },
  invalidKey: { marked: () => ({ state: 'invalidKey' }), Badge: Key },
  disconnected: { marked: () => ({ state: 'disconnected' }), Badge: Unlink },
  room: { marked: () => ({ state: 'room' }), Badge: Download },
  unset: { marked: () => ({ state: 'unset' }), Badge: Settings },
  localOnly: { marked: () => ({ state: 'localOnly' }), Badge: Machine },
}

/**
 * A control that cannot be used here, as a page shows it: where it would be, greyed out, with a badge of its state's
 * icon and word (the icon alone where there is no room for the word, as on an icon button) and a tip of the word and
 * why: `why` when the caller gives one, else the reason's own clause. Left out instead, it would leave the person
 * unsure whether the app has it at all. It is `aria-disabled` rather than `disabled`, which would take it out of the tab
 * order and so keep its tip from the keyboard. `look` is the class of the control it stands for (`icon-button`, `link`,
 * a field's `pref-input`); `label` names one that shows only an icon or nothing, and one that shows words is named by
 * them, so the badge's word is read out once, in the tip. `lead` goes before the tip where the control's own tip says
 * something first, such as where a file is.
 */
export function Unavailable({
  look,
  reason = 'desktop',
  label,
  why,
  lead,
  children,
}: {
  look: string
  reason?: UnavailableReason
  label?: string
  why?: string
  lead?: string
  children?: ReactNode
}) {
  const server = useContext(OnServer)
  const { Badge, marked } = UNAVAILABLE[reason]
  const { state, why: own } = marked(server)
  const told = blockedTip(state, why ?? own)
  return (
    <button
      type="button"
      className={`${look} unavailable`}
      aria-disabled="true"
      aria-label={label ?? (typeof children === 'string' ? children : undefined)}
      aria-description={told}
      data-tip={lead ? `${lead}；${told}` : told}
    >
      {children}
      <span className="unavailable-badge" aria-hidden="true">
        <Badge size={10} />
        <span className="unavailable-word">{BLOCKED[state]}</span>
      </span>
    </button>
  )
}

/** 详情 beside a failure's sentence, which opens the words it came in, uv's or the system's, to read or copy. */
export function FailureDetails({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  return (
    <span className="failure-details">
      <button className="link" aria-expanded={open} onClick={() => setOpen(!open)}>
        详情
      </button>
      {open && <code>{text}</code>}
    </span>
  )
}
