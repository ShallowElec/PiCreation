/**
 * The page's copy of the session. The kernel owns the document; this mirror only applies the changes the kernel
 * broadcasts, so the page never shows an edit the kernel did not make.
 */
import type { Actor, Broadcast, NodeRecord, ProjectDocument } from '@picreation/core'
import type { Cost, Json } from '@picreation/plugin-api'
import { useSyncExternalStore } from 'react'
import type {
  AppInfo,
  BackendInfo,
  Channel,
  ComponentInfo,
  ContributionsState,
  EnvInfo,
  Events,
  GpuState,
  History,
  OpenRequest,
  Plugins,
  Preferences,
  RunKind,
  RunState,
  SaveState,
  ServerInfo,
  Session,
  Settings,
  Update,
} from '@picreation/kernel/shared/api'
import type { AgentState } from '@picreation/kernel/shared/agent'
import type { PendingAsk } from '@picreation/kernel/shared/ask'
import type { AgentQuestion } from '@picreation/kernel/shared/question'
import type { MachinesState } from '@picreation/kernel/shared/calls/machines'
import { actorOf, type Presence, type PrincipalInfo, type Scope } from '@picreation/kernel/shared/auth'
import { OWNER } from '@picreation/kernel/shared/calls/worker'
import { openedSchema, type FilmExport, type Opened } from '@picreation/kernel/shared/film'
import type { FilmJob } from '@picreation/kernel/shared/filmExport'
import type { DiskInfo, JoinInfo } from '@picreation/kernel/shared/gateway'
import { readImage, recipeSchema, runnableModels, type Recipe } from '@picreation/kernel/shared/image'
import type { AgentAtWork } from '@picreation/kernel/shared/live'
import type { CanvasTarget } from '@picreation/kernel/shared/view'
import { pathsOf, renamedRecipe, type DownloadsState, type ModelsState } from '@picreation/kernel/shared/models'
import { withPreferences, type PreferencesPatch } from '@picreation/kernel/shared/prefs'
import { readWords } from '@picreation/kernel/shared/text'
import type { UpdateState } from '../shared/shell'
import type { Added } from './actions/added'
import type { Draft, RunsWith } from './actions/image'
import type { Arriving } from './actions/incoming'
import type { TaskResult } from './agent/results'
import { backgroundKey, DEFAULT_BACKGROUND, restoreBackground, type CanvasBackground } from './background'
import { api, client, onConnection, standStill, start, type SignedOutFor } from './bridge'
import { followGateway } from './gateway'
import { shouldStartOnHome } from './home/home'
import { CANVAS, openPlace, type Away, type Where } from './places/places'
import type { DraggedModel } from './canvas/incoming'
import { loadPage } from './reload'
import { shell } from './shell'
import { keep as keepToast, toast } from './toast'
import { giveUp, leaveField, left, saveToOpen } from './unsaved'

/** A start asked for while nothing could run, which a new picture waits on to run (`State.awaitingStart`). */
export interface AwaitedStart {
  /** Which ask it is, so the kernel's answer to an earlier one marks no later one; 0 for one of the page before this. */
  ask: number
  /** The kernel's answer to the ask: none yet, taken, or refused before anything was queued. */
  call: 'asking' | 'taken' | 'failed'
  /** The plan it starts, whose files the kernel tags with its id; none for the recommended start, which its engine fetches. */
  plan?: string
  /** The Python environment its engine builds: a build that fails fails the start. */
  env?: { plugin: string; id: string }
  /** The backend that runs what it starts: once nothing is left to come, an engine there that failed fails the start. */
  backend?: string
  /**
   * The picture waiting on it: none while that is the new picture being written; once a press away keeps the new
   * picture, the id of the picture it became, or '' while that is being made, when no card shows the start.
   */
  picture?: string
  /** What that picture is run with as the person last knew it, which someone else may change while another project is open. */
  runsWith?: RunsWith
}

/** What a person wrote and chose on the empty canvas (canvas/Starters.tsx). */
export interface StartDraft {
  /** The first picture's recipe, once they wrote or set something of it. */
  recipe?: Recipe | undefined
  /** They picked its model, which then stays though nothing can run it. */
  picked?: boolean | undefined
  /** The model they picked for this computer to start with under 其他模型, by the id of what it is offered. */
  offer?: string | undefined
}

/** A project deleted while it was the open one, or only taken off the list with `forget` (`State.toRemove`). */
export interface ToRemove {
  /** As it was listed, for what the project page keeps of it (`homeProjectKey`). */
  key: string
  dir: string
  name: string
  forget: boolean
  /** It was done by the keyboard, whose focus goes on among the cards left. */
  keyed: boolean
}

export interface State {
  documentId: Session['documentId']
  project: Session['project']
  doc: ProjectDocument
  rev: number
  history: History
  backend: BackendInfo
  runs: ReadonlyMap<string, RunState>
  /** The requests that may have cost money and whose end is not known, or not yet heard of. */
  openRequests: OpenRequest[]
  /** What the project's calls to language models have cost, which no picture records. */
  llmSpent: Cost[]
  /** What the project has spent, as the budget weighs it (`Events['spent']`). */
  spent: Cost[]
  /** What the project does with FFmpeg for its film, or how the last of it ended (`Events['filmJob']`). */
  filmJob: FilmJob | null
  settings: Settings
  preferences: Preferences
  /** The two as the kernel last told them, without the page's own changes it has not answered yet (`noteSaving`). */
  told: { settings: Settings; preferences: Preferences }
  /** This browser's canvas appearance, stored locally for this person and never sent with a project. */
  background: CanvasBackground
  app: AppInfo
  updates: UpdateState
  plugins: Plugins
  /** Everything the app and the plugins declare, turned on or off. */
  contributions: ContributionsState
  /** The runtimes the app provides to plugins (uv, Python, CUDA libraries). */
  components: ComponentInfo[]
  /** The Python environments the plugins declare, which the kernel builds. */
  envs: EnvInfo[]
  /** Who holds the GPU's memory: our local runtimes and the other programs. */
  gpu: GpuState
  /** The app's model library: every model file and folder it downloaded or was pointed at. */
  models: ModelsState
  downloads: DownloadsState
  /**
   * The remote machines, which the session leaves out as they are the kernel's, not the project's: null until a page
   * that shows them asked (`machinesList`) or the kernel told.
   */
  machines: MachinesState | null
  /** The server's worker, for a page of a kernel that runs on one (`Session.serverState`). */
  serverState?: ServerInfo
  /** The kernel's questions still waiting for an answer, to every page; each tab shows those for it (ask/asks.ts). */
  asks: PendingAsk[]
  /** What agents wait for the person to decide in the open project. */
  questions: AgentQuestion[]
  /** Warnings and errors in the log the user has not seen. */
  unseenLogs: number
  /** Whose token the page holds, and what it may do. */
  principal: PrincipalInfo
  /** Who has a page open on the project, this page's holder too, each once; empty until the kernel has told. */
  clients: Presence[]
  /** False while the connection to the kernel is lost and the page tries again, and once it is paused. */
  online: boolean
  /** True once a server said the project's kernel has stopped, or the page stands still (`standStill`): it must be opened again. */
  paused: boolean
  /** Why, once the kernel or server no longer signs the page's device in: only signing in again lets it back. */
  signedOut: SignedOutFor | null
  /** The server the page's project is on, and whether the person owns it; none on a single-user kernel. */
  server?: Session['server']
  /** The devices asking to join the person's account on a server, oldest first, until answered or given up. */
  joins: JoinInfo[]
  /** The server's disk, once its gateway told; null on a single-user kernel. */
  serverDisk: DiskInfo | null
  /** Why the project went from under the page, such as its owner trashing it on a server; null while it is open. */
  closed: string | null
  /** Whether the project's file has the changes, as the session had it and `save` has said since. */
  saved: SaveState
  /** The canvas shows only liked pictures in full; the rest step back. A view setting, not saved. */
  onlyLiked: boolean
  /**
   * The person moved round the canvas at a page that may not save that in their preferences (`own`), such as a guest's:
   * the hint of how to move round it stays gone while the page is open, whatever preferences the page takes again.
   */
  navNoticedHere: boolean
  /** The empty canvas shows the ways to start, as nothing can make a picture yet (canvas/Starters.tsx). */
  firstRun: boolean
  /**
   * What was written and chosen on the empty canvas, so another page shown in between loses none of it, until a picture
   * is made of it. Not saved in the project; this window keeps words for when it is opened again (`keepStart`).
   */
  start: StartDraft
  /**
   * What the search in the ✦ row looks for (canvas/search.ts); the pictures it does not find step back. Empty while the
   * search is closed. A view setting, not saved.
   */
  search: string
  /** The search to open, or to type into again, from elsewhere on the page, as ⌘F does; false once done. */
  openSearch: boolean
  /** The independent Projects Home page is shown in place of the canvas. */
  home: boolean
  /** The editor to open once the workspace chosen on the project page mounts. */
  homeAction: 'image' | 'video' | 'script' | 'board' | null
  /**
   * The project this window had open as the person deleted it on the project page. Only one that is not open can go, so
   * that page, loaded anew with another open, takes it from here and deletes it.
   */
  toRemove: ToRemove | null
  /** The active project workspace. */
  workspace: Workspace
  /**
   * The shot selected, on every page: its card on the canvas, its row in 分镜 and its clip in 剪辑 (`chooseShot`). Null once
   * the person let go of it or chose something of no shot, unset until they choose on this visit to the project (`keepShot`).
   */
  focusShot?: string | null
  /** What was chosen in 剪辑, unless something was chosen on another page since: a clip, a sound or a caption. */
  focusClip?: string
  /** What the person opened or closed beside each page of a film (panels.ts); this device keeps it (`keepPanels`). */
  panels: Panels
  /**
   * What is typed beside the pages of a film and not sent yet, by what it is for (`useUnsent`), so that no key and no page
   * that closes a panel takes it away. This device keeps it for when the project is opened again (`keepUnsent`).
   */
  unsent: Readonly<Record<string, unknown>>
  /** The film plays in 剪辑. */
  filmPlays: boolean
  /** The export dialog: the edit workspace's, or with `record` that one's alone over whatever shows; null while closed. */
  exportDialog: { record?: FilmExport } | null
  /** Canvas world point requested when opening the script workspace from the canvas, cleared once applied. */
  storyAt: { x: number; y: number } | null
  /** The board was opened to begin with, which starts it with an empty shot to write, cleared once applied. */
  firstShot: boolean
  /** Where the window is: the canvas, or a place beside it at one of its sections (places/places.ts). */
  place: Where
  /** The section each place showed last, which its icon opens it at again. */
  lastSection: Partial<Record<Away, string>>
  /**
   * What the settings' search looks for (chrome/settings/Finder.tsx), kept while a result shows in another place so
   * going back finds the search and its results as they were; emptied once the window is back on the canvas, by
   * whatever way, so settings open next at their sections. Not saved.
   */
  settingsQuery: string
  /** The plugins the page is installing from the plugin catalog, until the kernel answers; see `installFromCatalog`. */
  installing: ReadonlySet<string>
  /**
   * The log to open from elsewhere on the page, at the source whose lines it shows, such as `page` for a part of the
   * canvas that failed to draw; false once open.
   */
  openLogs: string | false
  /** What the canvas is in, as the canvas last drew; a `when` is tested against it (registry.ts `whenContext`). */
  focus: Focus
  /** The cards selected on the canvas, as it last drew, for what opens away from it, such as the share card a search opens. */
  selected: ReadonlySet<string>
  /** The built-in agent's providers, turns and receipts; null until the kernel has told, and for a token that may not edit. */
  agent: AgentState | null
  /** The agents at work in the project, those that wait for an answer first. */
  agents: AgentAtWork[]
  /** Who last wrote each record someone else changed while the page was open, by the record's id, with their name where it was known then. */
  wrote: ReadonlyMap<string, { actor: Actor; name: string | undefined }>
  /** The tasks of agents that ended since the project was opened here, the newest last, and the one whose sheet is open. */
  results: readonly TaskResult[]
  result: string | null
  /** The cards of each agent's task, by its turn, whose later changes the person chose to keep. */
  keptCards: ReadonlyMap<string, readonly string[]>
  /** The agent at work the camera goes along with (`useFollow`), by its id. */
  following: string | null
  /** The agent's question whose sheet is open, by its id (ask/QuestionSheet.tsx). */
  question: string | null
  /** A destination accepted on this page, consumed when the canvas is mounted. */
  canvasHint: (CanvasTarget & { client: string }) | null
  /** The question the person asked to see, by its id, which the card shows before older ones; new each time they ask. */
  askFirst: { id: string } | null
  /** What this page asked the agent, newest first, with the turn each went to; ↑ and ↓ walk it in the prompt line. */
  agentPrompts: readonly SentPrompt[]
  /** Proposals the person opened for review on this page. Never part of their own prompt or its sent history. */
  agentDrafts: readonly { name: string; text: string }[]
  /** Unsent words shared by the studio and the agent line in this project window. */
  agentDraft: string
  /** Which submission is awaiting acknowledgement, even across a trip back to the studio. */
  agentSending: symbol | null
  /** The prompt line to open, or to type into again, from elsewhere on the page, as / does; false once done. */
  openAgent: boolean
  /** The prompt line is open; Escape on the canvas folds it before it lets go of the selection. */
  agentLine: boolean
  /** A node to select and glide to, as a row of the queue asks; null once done. */
  showNode: string | null
  /** A picture whose page to open (`openPicture`), as a failed row of the queue or a shot asks; null once done. */
  editNode: PictureAsked | null
  /** The picture's page is to close, as the header's 画布 asks while one is open; false once done. */
  leavePicture: boolean
  /**
   * Nodes to bring into sight, as the agent's prompt line asks for what a turn made, clear of `clear`, a box on the page
   * such as the agent's line; null once done.
   */
  bringIntoSight: { ids: readonly string[]; clear: { x: number; y: number; w: number; h: number } | null } | null
  /** The add panel to open in the middle of the window, as A and the tool rail's ＋ ask; false once open. */
  openAdd: boolean
  /** The text the add panel just added, whose field takes the keys as it shows, as a new picture's does; null once it has. */
  writeText: string | null
  /**
   * The height of the text whose field holds words not in the document yet: its card follows them as they are written
   * (`textBox`), while nothing is sent until the field is left; null when no field does.
   */
  growing: { id: string; h: number } | null
  /**
   * The card or frame whose name is a field to rename it in, as a double-click on its name asks: the canvas holds the
   * pointer, so it hears the double-click, not the name; null once done.
   */
  renameNode: string | null
  /** What a left drag on the canvas does: select, or pan as Space held does. Not saved. */
  tool: 'select' | 'pan'
  /**
   * The inspector is folded to a tab on the window's right edge, and stays so for every selection until
   * opened again. A view setting, not saved.
   */
  inspectorFolded: boolean
  /** The inspector's sections folded, by name, for every selection; this device keeps them (`keepFolds`). */
  foldedSections: readonly string[]
  /** The episode and cuts of the film this page has open; this device keeps them for each project (`keepOpened`). */
  opened: Opened
  /**
   * The picture whose 运行于 chooser in the inspector is open: a run that waits on where its model runs opens it, from the
   * inspector's run button or from the one on the picture's page; null once closed.
   */
  choosingPlace: string | null
  /** The picture whose model chooser in the inspector is open, as a port its model cannot take opens it; null once closed. */
  choosingModel: string | null
  /** The picture whose 参数网格 form in the inspector is open, as its card's 参数网格… opens it; null once closed. */
  sweeping: string | null
  /**
   * The picture whose run button's 缺 N 项 menu the run key asks to open, as a click on that button would; null once the
   * picture's run buttons have heard it (CardControls.tsx `useNeeding`).
   */
  needsAsked: string | null
  /**
   * A way to start asked for while nothing could run (`StartWays`), which the new picture being written waits on, or the
   * picture it became as a press away kept it: its card shows the start coming along, and it runs once, as the person
   * asked, once something can run, whichever page shows then (`useAwaitedStart`). This window keeps a picture's for when
   * the project is opened again (`keepStart`). Cleared once it has run, as 关闭 closes the new picture, or as the new
   * picture goes without becoming one.
   */
  awaitingStart: AwaitedStart | null
  /**
   * The new pictures that are no pictures yet, but for the one the canvas shows as it is written, the oldest first: those
   * the kernel is asked for, one after another, and those the canvas is still to go on with (`useDraft`), as it did not
   * make them, or the page went or something else showed over the canvas while they were written. Not saved in the
   * project; this window keeps them (`keepStart`), as a page that loads before the kernel answers never hears the answer
   * (`hearDrafts`).
   */
  drafts: readonly Draft[]
  /**
   * The new pictures the kernel is asked for, each shown as it was written until its picture stands on the canvas, on
   * whichever canvas shows meanwhile (`useDraft`). They go with the page, which hears no answer after.
   */
  making: readonly Draft[]
  /**
   * The files being brought in, each on a card of its own until its picture stands on the canvas, or until one that did
   * not come in is asked for again or given up (`importPictures`). They go with the page, which alone has the files.
   */
  arriving: readonly Arriving[]
  /** The texts and notes added on this page, each on its card before the kernel has made it (`Added`). */
  added: readonly Added[]
  /**
   * The pictures whose start waits on this page for words that feed them (`awaitedBy`), each with what it waits for: a card
   * says 排队中 by it, and starting the picture again does nothing. A setting whose
   * picture is being ordered is here too, as is a picture's comparison and grid (`comparisonOf`, `gridOf`).
   */
  starting: ReadonlyMap<string, string>
  /**
   * The page opened the sample board the app came with and no card of it has been run yet: while nothing can run,
   * what its pictures lack waits to be told until the person runs one (`quietSample`).
   */
  quietSample: boolean
  /** The picture whose prompt field in the inspector is to take the keys, as a run with no prompt asks; null once it has. */
  writePrompt: string | null
  /** Shared by the selected card and inspector. Typing previews the join without writing an edit per keystroke. */
  promptDraft: { id: string; text: string } | null
  /**
   * The model and tier picked in 对比 that the last run of picture `id` (the new picture's card, as `DRAFT`) was refused
   * for, as it takes words its copy would lack: the picture's 对比 control flashes once for each refusal, counted by `n`,
   * and its menu marks the model while it is still picked. Null once that picture runs, or a new picture is started.
   */
  refusedPick: { id: string; model: string; tier: string; n: number } | null
  /** A new picture with this model to draft in the middle of the canvas, as the 模型库's 新建图片 asks; null once drafted. */
  draftModel: DraggedModel | null
  /**
   * What was typed on 添加机器's first step, kept when the page is left by ‹ or Escape so going back finds it, and
   * cleared by its 取消 or once the machine is added. Not saved.
   */
  machineDraft: { name: string; command: string }
  /** The picture whose page is open and the state it shows, by its step, as the canvas last drew. */
  edited: { node: string; step: string | null } | null
  /**
   * Each picture whose run the person just stopped or took out of the queue, by id, with what its run buttons say in
   * their place for a moment once it has (`act.stopRun`), so the stop confirms itself and a second click lands on no new
   * run; gone once that has shown. Each stop is an object of its own, which only it takes away.
   */
  stopped: ReadonlyMap<string, { said: string }>
}

export type Workspace = 'canvas' | 'script' | 'board' | 'edit'

/** Of each page the panels the person opened or closed, and whether they show. */
export type Panels = Partial<Record<Workspace, Partial<Record<'left' | 'right', boolean>>>>

/** A picture whose page to open, and what it opens on where one asks for that. */
export interface PictureAsked {
  node: string
  /** A state to look at: the one a step made, or null for the picture as made. */
  state?: string | null
  /** A tool to take in hand, by its step's kind. */
  tool?: string
  /** The page one comes from, where leaving the picture goes back to; the canvas for none. */
  from?: 'board' | 'edit'
}

export interface SentPrompt {
  turn: string
  text: string
  /** The cards there were as it was sent, until those its turn made have been brought into sight. */
  before?: ReadonlySet<string>
}

export interface Focus {
  /** A picture's depth view is open. */
  depth: boolean
  selection: boolean
  /** A picture is being edited on its own. */
  edit: boolean
  /** While editing, a step whose tool is the mask is chosen. */
  mask: boolean
  /** A stack of results is being reviewed, until it has flown back. */
  review: boolean
  /** Pictures are being compared side by side, until they have flown back. */
  comparing: boolean
}

export const NO_FOCUS: Focus = { depth: false, selection: false, edit: false, mask: false, review: false, comparing: false }
const NONE: ReadonlySet<string> = new Set()

const runMap = (runs: RunState[]): ReadonlyMap<string, RunState> => new Map(runs.map((r) => [r.node, r]))

/** What the page changed for its person: some of their preferences, or of their defaults for new pictures. */
interface Saving {
  preferences?: PreferencesPatch
  settings?: Partial<State['settings']>
}

/** The page's changes for its person the kernel has not answered yet, in the order sent. */
const saving = new Set<Saving>()

/** What the page shows of its person: what the kernel `told`, with the page's changes still on their way over it. */
const withSaving = (told: State['told']): Pick<State, 'told' | 'settings' | 'preferences'> => ({
  told,
  settings: Object.assign({}, told.settings, ...[...saving].map((s) => s.settings)) as State['settings'],
  preferences: [...saving].reduce((now, s) => withPreferences(now, s.preferences ?? {}), told.preferences),
})

/**
 * Notes `change` as on its way until `answer`, so what the kernel says of the state before it does not undo it here. One
 * that fails was not kept, so `store` goes back to what is.
 */
export async function noteSaving(store: Store, change: Saving, answer: Promise<unknown>): Promise<void> {
  saving.add(change)
  try {
    await answer
  } catch (error) {
    saving.delete(change)
    store.set(withSaving(store.state.told))
    throw error
  }
  saving.delete(change)
}

/** The channels whose payload replaces part of the page's copy, and the part. A channel the page keeps is a row here. */
const SLICES: { [C in Channel]?: (payload: Events[C]) => Partial<State> } = {
  runs: (runs) => ({ runs: runMap(runs) }),
  openRequests: (openRequests) => ({ openRequests }),
  llmSpent: (llmSpent) => ({ llmSpent }),
  spent: (spent) => ({ spent }),
  filmJob: (filmJob) => ({ filmJob }),
  backend: (backend) => ({ backend }),
  plugins: (plugins) => ({ plugins }),
  contributions: (contributions) => ({ contributions }),
  components: (components) => ({ components }),
  envs: (envs) => ({ envs }),
  gpu: (gpu) => ({ gpu }),
  models: (models) => ({ models }),
  downloads: (downloads) => ({ downloads }),
  machines: (machines) => ({ machines }),
  server: (serverState) => ({ serverState }),
  asks: (asks) => ({ asks }),
  questions: (questions) => ({ questions }),
  log: ({ unseen }) => ({ unseenLogs: unseen }),
  agent: (agent) => ({ agent }),
  agents: (agents) => ({ agents }),
  clients: (clients) => ({ clients }),
  closed: (closed) => ({ closed }),
  save: (saved) => ({ saved }),
  person: ({ settings, preferences }) => withSaving({ settings, preferences }),
}

/** Hands each kept channel's part of the state to `apply`, as it arrives. */
function keepSlices(apply: (patch: Partial<State>) => void): void {
  const keep = <C extends Channel>(channel: C) => {
    const slice = SLICES[channel]
    if (slice) api.on(channel, (payload) => apply(slice(payload)))
  }
  for (const channel of Object.keys(SLICES) as Channel[]) keep(channel)
}

/** Who wrote as `actor`, by the name the people at pages know them by; undefined for one who is not here. */
export function writerName({ clients, agents }: Pick<State, 'clients' | 'agents'>, actor: Actor): string | undefined {
  if (actor.startsWith('agent:')) return 'Agent'
  if (actor.startsWith('external:')) return agents.find((agent) => agent.actor === actor)?.name
  return clients.find((c) => (actor === 'user' ? c.kind === 'owner' : actor === `user:${c.principalId}`))?.name
}

/** The name of whoever else last wrote record `id` (`State.wrote`); an agent that is gone by now has left its own with what its task came to. */
export function wroteLast(state: State, id: string): string | undefined {
  const by = state.wrote.get(id)
  return by && (by.name ?? writerName(state, by.actor) ?? state.results.findLast(({ end }) => end.actor === by.actor)?.end.name)
}

/** `State.wrote` once `broadcast` came. The first that an agent writes can come before the page hears that it is at work. */
function wroteOf(state: State, { actor, changes }: Broadcast): State['wrote'] {
  if (actor === 'system') return state.wrote
  const by = actor === actorOf(state.principal) ? undefined : { actor, name: writerName(state, actor) }
  const wrote = new Map(state.wrote)
  for (const { id } of changes)
    if (by) wrote.set(id, by)
    else wrote.delete(id)
  return wrote
}

/** The document after one broadcast: each changed record takes its new value or goes. */
function applyBroadcast(doc: ProjectDocument, broadcast: Broadcast): ProjectDocument {
  const tables = { nodes: { ...doc.nodes }, edges: { ...doc.edges } } as { nodes: Record<string, unknown>; edges: Record<string, unknown> }
  for (const change of broadcast.changes) {
    if (change.after) tables[change.table][change.id] = change.after
    else delete tables[change.table][change.id]
  }
  return tables as unknown as ProjectDocument
}

const fromSession = (session: Session) => ({
  ...session,
  doc: session.document,
  runs: runMap(session.runs),
  openRequests: session.openRequests ?? [],
  agents: session.agents ?? [],
  told: { settings: session.settings, preferences: session.preferences },
})

/** The newest revision the page's own commands brought the document to, since the session was last taken. */
let sent = 0
/** The page's own commands the kernel has not answered yet. */
const unanswered = new Set<Promise<unknown>>()

/**
 * Notes a command of the page on its way until `answer`, which never rejects, brings the revision it took the document
 * to; resolves with that answer.
 */
export async function noteSending<T extends { rev: number } | void>(answer: Promise<T>): Promise<T> {
  unanswered.add(answer)
  try {
    const outcome = await answer
    if (outcome) sent = Math.max(sent, outcome.rev)
    return outcome
  } finally {
    unanswered.delete(answer)
  }
}

export class Store {
  #state: State
  readonly #listeners = new Set<() => void>()
  /** Updates that arrive while the session is asked for again, applied once it is in. */
  #held: Update[] | null = null
  readonly #leaving = new Set<() => void>()
  /** How often the page lost its connection: others may have changed anything since, which it hears of only once back. */
  cuts = 0
  /**
   * The revision of the newest change this copy was told of that is no one else's: the person's, or the app's own, as it
   * names a model anew or stores what a run made that no one else started.
   */
  ownRev: number | null = null

  constructor(session: Session, updates: UpdateState) {
    this.#state = {
      ...fromSession(session),
      background: { ...DEFAULT_BACKGROUND },
      updates,
      machines: null,
      clients: [],
      online: true,
      paused: false,
      signedOut: null,
      joins: [],
      serverDisk: null,
      closed: null,
      onlyLiked: false,
      navNoticedHere: false,
      firstRun: false,
      start: {},
      search: '',
      openSearch: false,
      home: false,
      homeAction: null,
      toRemove: null,
      workspace: 'canvas',
      panels: {},
      unsent: {},
      filmPlays: false,
      exportDialog: null,
      storyAt: null,
      firstShot: false,
      place: CANVAS,
      lastSection: {},
      settingsQuery: '',
      installing: new Set(),
      openLogs: false,
      focus: NO_FOCUS,
      selected: NONE,
      agent: null,
      following: null,
      canvasHint: null,
      askFirst: null,
      agentPrompts: [],
      agentDrafts: [],
      agentDraft: '',
      agentSending: null,
      openAgent: false,
      agentLine: false,
      showNode: null,
      editNode: null,
      leavePicture: false,
      bringIntoSight: null,
      openAdd: false,
      writeText: null,
      growing: null,
      renameNode: null,
      tool: 'select',
      inspectorFolded: false,
      draftModel: null,
      machineDraft: { name: '', command: '' },
      foldedSections: FOLDED_AT_FIRST,
      opened: { cuts: {} },
      choosingPlace: null,
      choosingModel: null,
      sweeping: null,
      needsAsked: null,
      awaitingStart: null,
      drafts: [],
      making: [],
      arriving: [],
      wrote: new Map(),
      results: [],
      result: null,
      question: null,
      keptCards: new Map(),
      added: [],
      starting: new Map(),
      quietSample: false,
      writePrompt: null,
      promptDraft: null,
      refusedPick: null,
      edited: null,
      stopped: new Map(),
    }
  }

  get state(): State {
    return this.#state
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /**
   * Calls `leave` before the page goes to someone else signed in here: what only a part of the page holds yet it puts
   * into the state, which is kept for the person it is of.
   */
  beforeHandover(leave: () => void): () => void {
    this.#leaving.add(leave)
    return () => this.#leaving.delete(leave)
  }

  set(patch: Partial<State>): void {
    if (this.#state.online && patch.online === false) this.cuts += 1
    this.#state = { ...this.#state, ...patch }
    if (patch.place?.place === 'canvas') this.#state.settingsQuery = ''
    for (const listener of this.#listeners) listener()
  }

  update(update: Update): void {
    if (this.#held) {
      this.#held.push(update)
      return
    }
    const { broadcast, history } = update
    // Paused, the page hears of another project if of any.
    if (this.#state.paused || broadcast.rev <= this.#state.rev) return
    const doc = applyBroadcast(this.#state.doc, broadcast)
    const isApps =
      broadcast.actor === 'system' && broadcast.changes.every(({ id }) => otherStarter(this.#state, doc.nodes[id]) === undefined)
    if (isApps || broadcast.actor === actorOf(this.#state.principal)) this.ownRev = broadcast.rev
    this.set({
      doc,
      rev: broadcast.rev,
      history,
      wrote: wroteOf(this.#state, broadcast),
    })
  }

  /**
   * Asks the kernel what the agent does, which the session leaves out. A state pushed on the channel meanwhile is newer
   * and stays. A token that may not edit hears nothing of the agent.
   */
  async takeAgent(): Promise<void> {
    if (!this.#state.principal.scopes.includes('edit')) return
    const before = this.#state.agent
    const agent = await api.agentState()
    if (this.#state.agent === before) this.set({ agent })
  }

  /** This copy lacks a change the page's own commands made, or may: the session asked for again is not in yet. */
  get #behind(): boolean {
    return this.#held !== null || this.#state.rev < sent
  }

  /**
   * Resolves once this copy shows every change the page's own commands made: the kernel answers a command and
   * broadcasts its change separately, so the answer can come first.
   */
  caughtUp(): Promise<void> {
    return this.until(() => !this.#behind)
  }

  /**
   * Resolves once the page's own commands sent so far are answered and this copy shows what they changed; null when it
   * already does. A command refused or failed counts as answered, and leaves the document as it is.
   */
  settled(): Promise<void> | null {
    if (unanswered.size === 0 && !this.#behind) return null
    return Promise.allSettled([...unanswered]).then(() => this.caughtUp())
  }

  /** Resolves once this copy shows the document at revision `rev` or later. */
  reached(rev: number): Promise<void> {
    return this.until(() => this.#state.rev >= rev)
  }

  /** A pending editor must remain usable if its broadcast never arrives before the connection drops. */
  async received(documentId: string, rev: number): Promise<boolean> {
    await this.until(() => this.#state.rev >= rev || !this.#state.online || this.#state.documentId !== documentId)
    return this.#state.rev >= rev && this.#state.documentId === documentId
  }

  /** Resolves once `done` holds, which is looked at as anything here changes. */
  until(done: () => boolean): Promise<void> {
    return new Promise((resolve) => {
      const look = () => {
        if (!done()) return
        stop()
        resolve()
      }
      const stop = this.subscribe(look)
      look()
    })
  }

  /**
   * Takes the whole session again, after the page may have missed changes; changes made meanwhile still count. With
   * another project open by now, the page loads anew with that one instead.
   */
  async reload(): Promise<void> {
    const held: Update[] = []
    this.#held = held
    // The kernel may have restarted, its revisions counting from 0 again; the session taken now has whatever the page's
    // commands made before, and commands from here on count anew.
    sent = 0
    try {
      // The machines too may have changed while the connection was lost: a page that shows them asks again.
      const session = await api.session()
      if (session.project.dir !== this.#state.project.dir) return loadNext('', this.#state.home, this)
      const changedPerson = backgroundKey(session.principal) !== backgroundKey(this.#state.principal)
      if (changedPerson) for (const leave of this.#leaving) leave()
      this.ownRev = null
      this.set({
        ...fromSession(session),
        ...(changedPerson
          ? {
              background: { ...DEFAULT_BACKGROUND },
              homeAction: null,
              agentDraft: '',
              agentSending: null,
              agentPrompts: [],
              agentDrafts: [],
              openAgent: false,
              agentLine: false,
              start: {},
              awaitingStart: null,
              drafts: [],
              making: [],
              wrote: new Map(),
              results: [],
              result: null,
              question: null,
              keptCards: new Map(),
              arriving: [],
              added: [],
              unsent: {},
            }
          : {}),
        machines: null,
      })
      tellOnce(this, session)
      if (changedPerson)
        void restoreBackground(this).catch((error: unknown) => console.warn('[background] could not restore device background:', error))
      // Missed with the rest while the connection was lost.
      void this.takeAgent().catch((error: unknown) => console.error('[agent] could not read its state:', error))
    } finally {
      // Taken again meanwhile, as where the connection came back before this one's call failed, the later one holds them.
      if (this.#held === held) {
        this.#held = null
        for (const update of held) this.update(update)
        // What waits for this copy to catch up looks again.
        this.set({})
      }
    }
  }
}

/**
 * The inspector's sections folded until the user unfolds them: they are read seldom, and 提交内容 asks the kernel for the
 * picture's pipeline each time it shows.
 */
const FOLDED_AT_FIRST: readonly string[] = ['提交内容', '对比与网格']

type DeviceStorage = Pick<Storage, 'getItem' | 'setItem'>

/**
 * Sets `part` of `store`'s state as `storage` last kept it under `key`, then keeps it there as it changes, so it stays as
 * the user left it across restarts. A view of this device, as the window's size is, not the person's preference.
 */
function keep<P extends 'foldedSections' | 'opened' | 'panels'>(
  store: Store,
  storage: DeviceStorage,
  key: string,
  part: P,
  read: (kept: unknown) => State[P] | undefined,
): void {
  // Damaged, it only costs the user some clicks: the part starts as it does on a new device.
  let kept: State[P] | undefined
  try {
    kept = read(JSON.parse(storage.getItem(key) ?? 'null'))
  } catch (error) {
    console.error(`[store] ${key} kept on this device is damaged:`, error)
  }
  if (kept) store.set({ [part]: kept })
  let last = store.state[part]
  store.subscribe(() => {
    if (store.state[part] === last) return
    last = store.state[part]
    storage.setItem(key, JSON.stringify(last))
  })
}

/** Keeps the inspector's sections folded on this device, for every project. */
export const keepFolds = (store: Store, storage: DeviceStorage): void =>
  keep(store, storage, 'picreation.foldedSections', 'foldedSections', (kept) =>
    Array.isArray(kept) && kept.every((name) => typeof name === 'string') ? kept : undefined,
  )

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/** Keeps which panels are open beside each page on this device, for every project. */
export const keepPanels = (store: Store, storage: DeviceStorage): void =>
  keep(store, storage, 'picreation.panels', 'panels', (kept) =>
    isRecord(kept) && Object.values(kept).every((page) => isRecord(page) && Object.values(page).every((open) => typeof open === 'boolean'))
      ? (kept as Panels)
      : undefined,
  )

/** Under which name a device keeps `what` of the open project: by its folder, or by its name at a page not told that. */
export const projectKey = (what: string, { project: { dir, owner, name } }: Pick<State, 'project'>): string =>
  `picreation.${what}:${dir || JSON.stringify([owner, name])}`

/** Keeps the episode and cuts open on this device for each project. */
export const keepOpened = (store: Store, storage: DeviceStorage): void =>
  keep(store, storage, projectKey('opened', store.state), 'opened', (kept) => openedSchema.safeParse(kept).data)

/** Keeps the shot selected for this visit to each project, as the page loads anew with every project it opens. */
export function keepShot(store: Store, storage: DeviceStorage): void {
  const key = projectKey('shot', store.state)
  // Empty once the person let go of it, which is not the same as never having chosen one.
  const kept = storage.getItem(key)
  if (kept !== null) store.set({ focusShot: kept || null })
  let last = store.state.focusShot
  store.subscribe(() => {
    const { focusShot } = store.state
    if (focusShot === last) return
    last = focusShot
    storage.setItem(key, focusShot ?? '')
  })
}

/**
 * Selects `shot` on every page, or with null nothing; 剪辑 names the clip, sound or caption chosen there. The cards
 * selected on the canvas, and the clip, stay so only while the shot does.
 */
export function chooseShot(store: Store, shot: string | null, clip?: string): void {
  const { focusShot, focusClip, selected } = store.state
  const same = shot !== null && shot === focusShot
  store.set({ focusShot: shot, focusClip: clip ?? (same ? focusClip : undefined), selected: same ? selected : NONE })
}

/**
 * The selected one of `shots`, an episode's; 分镜 begins with the first of them until one is chosen. None when the shot
 * selected is another episode's, or was deleted since.
 */
export function shotAmong<T extends { id: string }>({ focusShot, workspace }: State, shots: readonly T[]): T | undefined {
  const at = focusShot === undefined && workspace === 'board' ? shots[0]?.id : focusShot
  return shots.find(({ id }) => id === at)
}

/** Where a window keeps how the person started the project in `dir` (`keepStart`). */
const startKey = (dir: string) => `picreation.start.${dir}`

type VisitStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

/** Whose what a window keeps is: on a server someone else may sign in here next. */
export const personOf = ({ principal }: Pick<State, 'principal'>) => principal.account ?? principal.id

/** Whose entries of 活动 and drafts of edit steps (`Step.draft`) are the person's: their account's, the owner's where there are none. */
export const drafterOf = ({ principal }: Pick<State, 'principal'>): string => principal.account ?? OWNER.id

/**
 * Takes what `storage` kept of how the person started the open project, then keeps it there as it changes: what they
 * wrote on its empty canvas (`State.start`), while that holds words, the start its picture waits on
 * (`State.awaitingStart`), the new pictures that are not made yet (`State.drafts`), and the words on new texts that the
 * kernel does not have yet (`State.added`). The page loads anew with each project it opens, and all of it is there again
 * when the person comes back to this one, as from the sample. A project without words is cleared away then, and a new one
 * may get its folder. Someone else who signs in here has their own, and the one before has theirs again once they are
 * back.
 */
export function keepStart(store: Store, storage: VisitStorage): void {
  const key = startKey(store.state.project.dir)
  /** By the person. */
  const read = () =>
    JSON.parse(storage.getItem(key) ?? '{}') as Record<
      string,
      StartDraft & { awaited?: AwaitedStart; drafts?: readonly Draft[]; added?: readonly Added[] }
    >
  const take = () => {
    const kept = read()[personOf(store.state)]
    if (!kept) return
    const { recipe, picked, offer, awaited } = kept
    // One an older version of the app wrote may not fit this one.
    const own = recipeSchema.safeParse(recipe)
    const drafts = (kept.drafts ?? []).flatMap((left) => {
      const { success, data } = recipeSchema.safeParse(left.recipe)
      return success ? [{ ...left, recipe: data }] : []
    })
    store.set({
      start: { ...(own.success && { recipe: own.data, picked }), offer },
      drafts,
      added: (kept.added ?? []).filter(({ node }) => readWords(node)),
    })
    // The kernel answers an ask to the page that made it, which has gone. One a new picture waited on goes with that
    // picture, or the next one written would wait on it instead.
    if (awaited && (awaited.picture || drafts.length)) {
      const { call, runsWith } = awaited
      // The app names a model by its file's hash once it has read the file, which may have been meanwhile.
      const named = (id: string) => store.state.models.models.find((m) => pathsOf(m).some((path) => id === `path:${path}`))?.id
      const recipe = runsWith?.recipe && { ...runsWith.recipe, ...renamedRecipe(runsWith.recipe, (_, id) => named(id)) }
      const renamed = recipe && { runsWith: { ...runsWith, recipe } }
      store.set({ awaitingStart: { ...awaited, ...renamed, ask: 0, call: call === 'failed' ? 'failed' : 'taken' } })
    }
  }
  take()
  let last = store.state
  store.subscribe(() => {
    const [before, now] = [last, store.state]
    last = now
    if (personOf(now) !== personOf(before)) return take()
    const { start, awaitingStart, drafts, added } = now
    if (start === before.start && awaitingStart === before.awaitingStart && drafts === before.drafts && added === before.added) return
    const words = added.flatMap(({ notMade: _, begun: __, ...a }) => (readWords(a.node)?.text.trim() ? [a] : []))
    const kept = read()
    const own = {
      ...(startWritten(now) && start),
      ...(drafts.length && { drafts }),
      ...(words.length && { added: words }),
      ...(awaitingStart && { awaited: awaitingStart }),
    }
    if (Object.keys(own).length) kept[personOf(now)] = own
    else delete kept[personOf(now)]
    if (Object.keys(kept).length) storage.setItem(key, JSON.stringify(kept))
    else storage.removeItem(key)
  })
}

/** Under which name a device keeps what is typed beside films' pages, and for how long after the last word. */
const UNSENT = 'picreation.unsent'
const UNSENT_MS = 30 * 24 * 3_600_000

/** It by the person, as another may sign in here next, then by the project. */
type KeptUnsent = Record<string, Record<string, { at: number; unsent: State['unsent'] }>>

/** What `storage` keeps of it; damaged, it is as good as none, or this device would never keep any again. */
function readUnsent(storage: DeviceStorage): KeptUnsent {
  let kept: unknown
  try {
    kept = JSON.parse(storage.getItem(UNSENT) ?? '{}')
  } catch (error) {
    console.error(`[store] ${UNSENT} is damaged:`, error)
  }
  return typeof kept === 'object' && kept !== null && !Array.isArray(kept) ? (kept as KeptUnsent) : {}
}

function editUnsent(storage: DeviceStorage, edit: (kept: KeptUnsent) => void): void {
  // With no room left, it costs only what is typed now if the window closes before that is sent.
  try {
    const kept = readUnsent(storage)
    edit(kept)
    storage.setItem(UNSENT, JSON.stringify(kept))
  } catch (error) {
    console.error(`[store] ${UNSENT} could not be kept on this device:`, error)
  }
}

/**
 * Takes what `storage` kept of what the person typed beside the open project's pages, then keeps it there as it changes,
 * until their device or account is gone for good: a disabled account may be let in again, and an answer without a reason
 * may be a proxy's. What was last typed over 30 days ago goes, of every project.
 */
export function keepUnsent(store: Store, storage: DeviceStorage): void {
  const project = projectKey('unsent', store.state)
  let person = personOf(store.state)
  let last = store.state.unsent
  const take = () =>
    editUnsent(storage, (kept) => {
      for (const projects of Object.values(kept))
        for (const [key, { at }] of Object.entries(projects)) if (Date.now() - at > UNSENT_MS) delete projects[key]
      last = kept[person]?.[project]?.unsent ?? last
    })
  take()
  store.set({ unsent: last })
  store.subscribe(() => {
    const { unsent, signedOut } = store.state
    if (signedOut === 'removed' || signedOut === 'alone' || signedOut === 'deleted')
      return editUnsent(storage, (kept) => void delete kept[person])
    if (personOf(store.state) !== person) {
      person = personOf(store.state)
      last = unsent
      take()
      return store.set({ unsent: last })
    }
    if (unsent === last) return
    // Only what changed here, as another window may have the project open too.
    const changed = Object.keys({ ...last, ...unsent }).filter((name) => unsent[name] !== last[name])
    last = unsent
    editUnsent(storage, (kept) => {
      const projects = (kept[person] ??= {})
      const words = { ...projects[project]?.unsent }
      for (const name of changed)
        if (name in unsent) words[name] = unsent[name]
        else delete words[name]
      if (Object.keys(words).length) projects[project] = { at: Date.now(), unsent: words }
      else delete projects[project]
    })
  })
}

/**
 * Drops what is kept here of the person's project in `dir`, deleted since: how it was started, and what was typed beside
 * its pages. A new one may get its folder. What it returns puts it back, for 撤销.
 */
export function dropStart(state: State, dir: string): () => void {
  const key = startKey(dir)
  const start = sessionStorage.getItem(key)
  sessionStorage.removeItem(key)
  const [person, project] = [personOf(state), projectKey('unsent', { project: { name: '', dir } })]
  let words: KeptUnsent[string][string] | undefined
  editUnsent(localStorage, (kept) => {
    words = kept[person]?.[project]
    delete kept[person]?.[project]
  })
  return () => {
    if (start !== null) sessionStorage.setItem(key, start)
    if (words) editUnsent(localStorage, (kept) => void ((kept[person] ??= {})[project] = words!))
  }
}

/** Whether something is written for the project that only this page knows of: words on its empty canvas, or a new picture. */
export const startWritten = (state: Pick<State, 'start' | 'drafts'>): boolean =>
  !!state.start.recipe?.prompt.trim() || state.drafts.length > 0

/**
 * Whether what the sample board's pictures lack waits to be told: on the page that opened it, until a card of it is
 * run, while nothing can run. With something that can, 换成默认模型 makes them run, and is offered as the board opens.
 */
export const quietSample = (state: Pick<State, 'quietSample' | 'backend'>): boolean =>
  state.quietSample && runnableModels(state.backend).length === 0

/** Whether the page's token holds `scope`; what it does not hold, the page does not offer. */
export const holds = (state: Pick<State, 'principal'>, scope: Scope): boolean => state.principal.scopes.includes(scope)

/**
 * The person's newest request for picture `id`, of a `kind`, whose job was lost and can be waited for again, at no cost:
 * a run of the picture does so (`Session.lostJob`), whatever its last run came to.
 */
export const lostJob = (state: Pick<State, 'openRequests'>, id: string, kind: RunKind = 'generate'): OpenRequest | undefined =>
  state.openRequests.findLast((r) => r.node === id && r.kind === kind && r.reconnects)

/** The same of one of edit steps `links` of picture `id`, which running them would order, and pay for, again. */
export const lostStep = (
  state: Pick<State, 'openRequests'>,
  id: string,
  links: readonly { step: { id: string } }[],
): OpenRequest | undefined => state.openRequests.findLast((r) => r.node === id && r.reconnects && links.some((l) => l.step.id === r.step))

/** Whether running again what failed as `run` orders anew what its platform charged for already, or may have. */
export const ordersAgain = (state: Pick<State, 'openRequests'>, run: RunState | undefined): boolean =>
  run?.state === 'failed' &&
  (run.code === 'expired' || (run.request !== undefined && !state.openRequests.some((r) => r.id === run.request && r.status === 'failed')))

/** Who started the last run of picture `node`, when that is someone else, whom only a server has. */
function otherStarter({ principal, server }: Pick<State, 'principal' | 'server'>, node: NodeRecord | undefined): string | undefined {
  const by = server && readImage(node)?.startedBy
  return by?.account === principal.account ? undefined : by?.name
}

/** Who sent the job at a platform that `run` ended on, when that is someone else: only they can fetch what it made. */
export const orderedBy = (state: Pick<State, 'doc' | 'principal' | 'server'>, run: RunState | undefined): string | undefined =>
  run?.state === 'failed' && run.request !== undefined ? otherStarter(state, state.doc.nodes[run.node]) : undefined

/** Where a page keeps, over the reload, who opened the project it reloads into; per tab, as the reload is. */
const SWITCHED_BY = 'picreation.switchedBy'
/** Where it keeps with that whether the page it reloads into starts on the project page. */
const ON_HOME = 'picreation.onHome'
/** Where a page keeps, over the reload, what the next one is to remove (`State.toRemove`). */
const TO_REMOVE = 'picreation.toRemove'

/**
 * Tells what `session` says only once. That tasks of the project are lost stays until it is closed, with the way to the
 * platforms where one may still charge, as nothing else tells of them.
 */
function tellOnce(store: Store, { notice, lostTasks }: Session): void {
  if (notice) toast(notice, 8000)
  if (!lostTasks) return
  const said = `「${lostTasks.project}」的部分任务记录已损坏`
  const go = { label: '去引擎与平台', run: () => openPlace(store, 'engines') }
  keepToast(lostTasks.mayBill ? toast(`${said}，云端任务可能仍在计费`, 8000, go) : toast(said, 8000))
}

/** Has the page that loads next, with another project open, remove `project`. */
export const removeNext = (project: ToRemove): void => sessionStorage.setItem(TO_REMOVE, JSON.stringify(project))

/** What this page asked for that opens a project and answers what the next page needs; reloading waits for it. */
let opening: Promise<unknown> = Promise.resolve()

/**
 * Holds the reload on `project` until `call` settles: the kernel tells pages about the project it opened before it
 * answers the call that opened it, and the reload would cut that answer off. Its failure is the caller's to show.
 */
export function reloadAfter(call: Promise<unknown>): void {
  opening = Promise.allSettled([call])
}

/**
 * Loads the page anew with the project the kernel has open now, which then says that `by` opened it, if anyone, and shows
 * its canvas, or the project page if `home`. Edits `store` still has can no longer be saved, as another window opened that
 * project: the person gives them up, or stays with them on the page, which stands still then as one that was paused.
 */
async function loadNext(by: string, home: boolean, store?: Store | null): Promise<void> {
  // An empty mark still tells the next load it switched projects.
  sessionStorage.setItem(SWITCHED_BY, by)
  sessionStorage.setItem(ON_HOME, String(home))
  if (store) {
    leaveField()
    if (left().length) standStill()
    if (!(await giveUp(left(), '打开'))) return
  }
  loadPage()
}

/**
 * Connects to the kernel: listens first and asks for the session second, so no change made in between is lost; changes
 * the session already contains are skipped by revision. When the connection comes back after a loss, the session is
 * taken again before the page is online; when another project opens, or was opened meanwhile, the page loads anew.
 */
export async function connect(options: { imported?: boolean } = {}): Promise<Store> {
  const early: Update[] = []
  /** What the kept channels pushed before the store existed, merged, to apply once it does. */
  let earlySlices: Partial<State> = {}
  let store: Store | null = null
  api.on('update', (update) => (store ? store.update(update) : early.push(update)))
  keepSlices((patch) => (store ? store.set(patch) : (earlySlices = { ...earlySlices, ...patch })))
  api.on('error', toast)
  // What the kernel runs of the plugins is set as it starts; the gateway starts it again once no one is at it.
  api.on('pluginsChanged', () =>
    toast('管理员更新了插件，重新进入后生效', 60_000, {
      label: '重新进入',
      run: () => void saveToOpen('重新进入').then((goes) => goes && loadPage()),
    }),
  )
  // Someone else's switch is told once the page has loaded, and leaves the project page showing: only a project opened
  // from there goes to its canvas.
  api.on(
    'project',
    ({ by, client: from }) =>
      void opening.then(() => (from === client ? loadNext('', false) : loadNext(by, store?.state.home === true, store))),
  )
  let earlyUpdates: UpdateState | null = null
  shell?.onUpdates((updates) => (store ? store.set({ updates }) : (earlyUpdates = updates)))
  let changes = 0
  onConnection(async (connection, why) => {
    const nth = ++changes
    const online = connection === 'online'
    // Back only once the page has the project as it is by now: what waited to be saved would else go by the one before,
    // which a kernel started again refuses.
    if (online) await store?.reload().catch((error: unknown) => console.error('[session] could not reload:', error))
    if (nth === changes) store?.set({ online, paused: connection === 'paused', signedOut: connection === 'signedOut' ? why : null })
  })
  await start()
  const [session, updates] = await Promise.all([api.session(), shell ? shell.updates() : ({ state: 'unsupported' } as const)])
  const switchedBy = sessionStorage.getItem(SWITCHED_BY)
  if (switchedBy !== null) {
    sessionStorage.removeItem(SWITCHED_BY)
    if (switchedBy) toast(`${switchedBy} 打开了另一个项目`)
  }
  const ready = new Store(session, updates)
  tellOnce(ready, session)
  ready.set({ toRemove: JSON.parse(sessionStorage.getItem(TO_REMOVE) ?? 'null') as ToRemove | null })
  sessionStorage.removeItem(TO_REMOVE)
  keepFolds(ready, localStorage)
  keepPanels(ready, localStorage)
  keepOpened(ready, localStorage)
  keepStart(ready, sessionStorage)
  keepShot(ready, sessionStorage)
  keepUnsent(ready, localStorage)
  void restoreBackground(ready).catch((error: unknown) => console.warn('[background] could not restore device background:', error))
  for (const update of early) ready.update(update)
  ready.set(earlySlices)
  if (earlyUpdates) ready.set({ updates: earlyUpdates })
  if (
    shouldStartOnHome(ready.state, {
      pathname: location.pathname ?? '',
      imported: options.imported === true,
      switched: switchedBy !== null && sessionStorage.getItem(ON_HOME) !== 'true',
    })
  )
    ready.set({ home: true })
  // Files come and go in other tools' folders while the app is in the background; coming back is when to look.
  // The library's folders are its machine's owner's to scan.
  if (holds(ready.state, 'admin'))
    window.addEventListener(
      'focus',
      () => void api.rescanModels().catch((error: unknown) => console.error('[models] could not rescan:', error)),
    )
  store = ready
  if (session.server) followGateway(ready)
  void ready.takeAgent().catch((error: unknown) => console.error('[agent] could not read its state:', error))
  return ready
}

/**
 * Listens to the events plugin `plugin` emits under `topic` (`context.events.emit`), and to no other plugin's; returns
 * a function that stops listening. Events are not kept: a listener hears those that arrive while it listens.
 */
export function onPluginEvent(plugin: string, topic: string, listener: (payload: Json) => void): () => void {
  return api.on('plugin', (event) => {
    if (event.plugin === plugin && event.topic === topic) listener(event.payload)
  })
}

export function useStore<T>(store: Store, select: (state: State) => T): T {
  return useSyncExternalStore(store.subscribe, () => select(store.state))
}

/**
 * What the open project has spent, per currency, as the kernel's budget gate weighs it: what its ledger has, which
 * deleting or pasting a picture does not change.
 */
export function useProjectSpent(store: Store): Cost[] {
  return useStore(store, (s) => s.spent)
}
