import type { Actor } from '@picreation/core'
import type { CutTarget } from '@picreation/kernel/shared/agent'
import type { CutDesk } from '@picreation/kernel/shared/cutDesk'
import type { FilmExport, Opened } from '@picreation/kernel/shared/film'
import type { Recipe } from '@picreation/kernel/shared/image'
import type { DownloadGroup } from '@picreation/kernel/shared/models'
import type { EnglishWords } from '@picreation/kernel/shared/promptLanguage'
import type { Worded } from '@picreation/kernel/shared/reason'
import type { BoardPicks } from '@picreation/kernel/shared/shotRecipe'
import { ownMachine } from '@picreation/kernel/shared/standing'
import type { CanvasTarget } from '@picreation/kernel/shared/view'
import type { Added } from '../actions/added'
import type { Draft, RunsWith } from '../actions/image'
import type { Arriving } from '../actions/incoming'
import type { PromptKey, Translation } from '../actions/translation'
import type { Delivery } from '../agent/CutReceipt'
import type { TaskResult } from '../agent/results'
import type { Nudge, Peek, Talk } from '../agent/conversation'
import type { Reading } from '../ask/agreeing'
import { DEFAULT_BACKGROUND, type CanvasBackground } from '../background'
import type { DraggedModel } from '../canvas/incoming'
import type { AiTool } from '../film/toolParts'
import { CANVAS, type Away, type Where } from '../places/places'
import type { State, Store } from '../store'
import type { SelectionSpan } from '../storyboard/ScriptWorkspace'

/** A start asked for while nothing could run, which a new picture waits on to run (`State.awaitingStart`). */
export interface AwaitedStart {
  /** Which ask it is, so the kernel's answer to an earlier one marks no later one; 0 for one of the page before this. */
  ask: number
  /** The kernel's answer to the ask: none yet, taken, or refused before anything was queued. */
  call: 'asking' | 'taken' | 'failed'
  /** Why the kernel refused the ask. */
  refused?: Worded
  /** The offered model that cannot read Chinese, before it is available in the catalog. */
  unreadBy?: string
  /** The plan it starts, whose files the kernel tags with its id; none for the recommended start, which its engine fetches. */
  plan?: string
  /** Cancelled files still in the queue when this person explicitly asked for a new download. */
  earlier?: string[]
  /** Only undoing the same cancellation restores this picture's permission to run. */
  cancellation?: { pending: string } | 'final'
  /** The Python environment its engine builds: a build that fails fails the start. */
  env?: { plugin: string; id: string }
  /** The backend that runs what it starts: once nothing is left to come, an engine there that failed fails the start. */
  backend?: string
  /**
   * The picture waiting on it: none while that is the new picture being written; once a press away keeps the new
   * picture, the id of the picture it became, or '' while that is being made, when no card shows the start.
   */
  picture?: string
  /** A copy or a video configured on the storyboard has a chosen model. Installing another does not authorize running it instead. */
  keepModel?: true
  /** What that picture is run with as the person last knew it, which someone else may change while another project is open. */
  runsWith?: RunsWith
}

export const forStarter = (g: DownloadGroup, plan: string) => g.starter === plan && ownMachine(g) && !g.upload

/** The queue replaces a folder one file at a time; its first file (and hence its group id) can change between those calls. */
export const cancelledFile = (g: DownloadGroup, earlier?: readonly string[]) =>
  (g.state === 'cancelled' && !earlier?.includes(g.id)) || g.parts.some((p) => p.state === 'cancelled' && !earlier?.includes(p.id))

/** A replacement download, even for the same plan, must not revive a cancelled picture kept by this window. */
export function followStarter(asked: AwaitedStart, groups: readonly DownloadGroup[]): AwaitedStart {
  if (!asked.plan || asked.cancellation === 'final') return asked
  const before = asked.cancellation?.pending
  let found = !before
  let pending: string | undefined
  for (const g of groups) {
    if (!forStarter(g, asked.plan)) continue
    if (g.id === before) found = true
    if (g.cancelPending) pending ??= g.id
    else if (cancelledFile(g, asked.earlier)) return { ...asked, cancellation: 'final' }
  }
  if (!found) return { ...asked, cancellation: 'final' }
  if (pending === before) return asked
  const { cancellation: _, ...rest } = asked
  return pending ? { ...rest, cancellation: { pending } } : rest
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

/** The storyboard's own recipe, before its shot's words are added. Without a model the canvas still offers its chooser. */
export interface VideoSetup extends Pick<Draft, 'cast' | 'castOut'> {
  recipe?: Recipe | undefined
  on?: string | undefined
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

export type Workspace = 'canvas' | 'script' | 'board' | 'edit'

/** The pages of a project by name, in the order every page shows them. */
export const PAGES: readonly (readonly [Workspace, string])[] = [
  ['canvas', '画布'],
  ['script', '剧本'],
  ['board', '分镜'],
  ['edit', '剪辑'],
]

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
  /** Shows the receipt but cannot replay the original work as an ordinary prompt. */
  resumed?: true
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

/**
 * The inspector's sections folded until the user unfolds them: they are read seldom, and 提交内容 asks the kernel for the
 * picture's pipeline each time it shows.
 */
const FOLDED_AT_FIRST: readonly string[] = ['提交内容', '对比与网格']

/** A new person on the same project must not inherit the last person's drafts or pending actions. */
interface PersonalWorkspace {
  /** This browser's canvas appearance, stored locally for this person and never sent with a project. */
  background: CanvasBackground
  /**
   * What was written and chosen on the empty canvas, so another page shown in between loses none of it, until a picture
   * is made of it. Not saved in the project; this window keeps words for when it is opened again (`keepStart`).
   */
  start: StartDraft
  /** A card and every other place that can order the same picture share one translation. */
  translating: ReadonlyMap<PromptKey, Translation>
  /** Translations for setting pictures and shots that do not yet have a card of their own. */
  settingEnglish: ReadonlyMap<string, readonly EnglishWords[]>
  shotEnglish: Readonly<Record<string, readonly EnglishWords[]>>
  /**
   * What the search in the canvas's rail looks for (canvas/search.ts); the pictures it does not find step back. Empty while the
   * search is closed. A view setting, not saved.
   */
  search: string
  /** The editor to open once the workspace chosen on the project page mounts. */
  homeAction: 'image' | 'video' | 'script' | 'board' | null
  /**
   * What is typed beside the pages of a film and not sent yet, by what it is for (`useUnsent`), so that no key and no page
   * that closes a panel takes it away. This device keeps it for when the project is opened again (`keepUnsent`).
   */
  unsent: Readonly<Record<string, unknown>>
  /**
   * What the settings' search looks for (chrome/settings/Finder.tsx), kept while a result shows in another place so
   * going back finds the search and its results as they were; emptied once the window is back on the canvas, by
   * whatever way, so settings open next at their sections. Not saved.
   */
  settingsQuery: string
  /** Who last wrote each record someone else changed while the page was open, by the record's id, with their name where it was known then. */
  wrote: ReadonlyMap<string, { actor: Actor; name: string | undefined }>
  /** The tasks of agents that ended since the project was opened here, the newest last, and the one whose sheet is open. */
  results: readonly TaskResult[]
  result: string | null
  /** The cards of each agent's task, by its turn, whose later changes the person chose to keep. */
  keptCards: ReadonlyMap<string, readonly string[]>
  /** The agent at work the camera goes along with (`useFollow`), by its id. */
  following: string | null
  /** Only the latest request sent here, from submission until the person takes over. The RPC names its turn. */
  followPrompt: { turn?: string } | null
  /** The edit or running picture being followed, kept through the turn's end so it has time to mount. Never takes the keys. */
  agentEdit:
    | ({ workspace: 'canvas'; arrived(): void } & NonNullable<WorkspaceState['bringIntoSight']>)
    | { workspace: 'script' | 'board' | 'edit'; piece: string | undefined }
    | null
  /** The agent's question whose sheet is open, by its id (ask/QuestionSheet.tsx). */
  question: string | null
  /** What the person ticked and wrote of each question that waits, by its id (ask/readings.ts). */
  readings: Readonly<Record<string, Reading>>
  /** A destination accepted on this page, consumed when the canvas is mounted. */
  canvasHint: (CanvasTarget & { client: string }) | null
  /** A null id starts voice design on an empty canvas, without creating a card first. */
  studio: { id: string; result?: number; reuse?: true } | { id: null } | null
  /** A question's card or a panel of the rail is open over the canvas or its page. */
  cornerOpen: boolean
  /** The question the person asked to see, by its id, which the card shows before older ones; new each time they ask. */
  askFirst: { id: string } | null
  /** Proposals the person opened for review on this page. Never part of their own prompt or its sent history. */
  agentDrafts: readonly { name: string; text: string }[]
  /** What this page asked the agent, newest first, with the turn each went to; ↑ and ↓ walk it in the prompt line. */
  agentPrompts: readonly SentPrompt[]
  /** The conversation with 小派 in the open project (agent/conversation.ts); null until it was read. */
  talk: Talk | null
  /** It could not be read. */
  talkLost: string | null
  /** The question of 小派 to show in it, by its id; null for the oldest. */
  talkQuestion: string | null
  /** 小派 said something while it was closed, which its button marks until it opens; `peek` is the line beside that for a moment. */
  unread: boolean
  peek: Peek | null
  /** What 小派 brought up unasked since the project was opened here. */
  nudges: readonly Nudge[]
  /** Unsent words shared by the studio and the agent line in this project window. */
  agentDraft: string
  /** Which submission is awaiting acknowledgement, even across a trip back to the studio. */
  agentSending: symbol | null
  /** The prompt line to open, or to type into again, from elsewhere on the page, as / does; false once done. */
  openAgent: boolean
  /** In a project, the sidebar is open over the page. */
  menu: boolean
  /** The prompt line is open; Escape on the canvas folds it before it lets go of the selection. */
  agentLine: boolean
  /** The turn for which the page folded the conversation off what is edited, which opens by itself for a question alone (agent/keepClear.ts). */
  agentAside: string | null
  /** The turn the person chose to watch without it moving their view. */
  agentManual: string | null
  /** One visit to a timeline item, consumed once its episode and cut are mounted. */
  agentSeek: CutTarget | null
  /** A script location to reveal once its editor mounts. */
  scriptJump: { shot: string } | { start: number; end: number; text: string } | null
  /** Applies only to new turns, never to a steer. */
  agentReview: boolean
  /** The prompt and editor share one request per desk revision, including its failure until retried. */
  agentDesk:
    (Pick<CutDesk, 'documentId' | 'turn' | 'version'> & { connection: number; desk?: CutDesk; refreshing?: CutDesk; error?: string }) | null
  agentVisit: { turn: string; visit: string } | null
  /**
   * The height of the text whose field holds words not in the document yet: its card follows them as they are written
   * (`textBox`), while nothing is sent until the field is left; null when no field does.
   */
  growing: { id: string; h: number } | null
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
  /** The focused prompt, negative prompt or snippet. Preview the full words without a command per keystroke. */
  promptDraft: { id: string; text: string; negative?: true } | null
  /** A new picture with this model to draft in the middle of the canvas, as the 模型库's 新建图片 asks; null once drafted. */
  draftModel: DraggedModel | null
  /** The still chosen on the storyboard to start a video from, until the canvas takes it or another page opens. */
  draftVideo: ({ card: string; shot: string; asset: string } & VideoSetup) | null
  /**
   * What was typed on 添加机器's first step, kept when the page is left by ‹ or Escape so going back finds it, and
   * cleared by its 取消 or once the machine is added. Not saved.
   */
  machineDraft: { name: string; command: string }
  /**
   * Each picture whose run the person just stopped or took out of the queue, by id, with what its run buttons say in
   * their place for a moment once it has (`act.stopRun`), so the stop confirms itself and a second click lands on no new
   * run; gone once that has shown. Each stop is an object of its own, which only it takes away.
   */
  stopped: ReadonlyMap<string, { said: string }>
}

export function personalWorkspace(): PersonalWorkspace {
  return {
    background: { ...DEFAULT_BACKGROUND },
    start: {},
    translating: new Map(),
    settingEnglish: new Map(),
    shotEnglish: {},
    search: '',
    homeAction: null,
    unsent: {},
    settingsQuery: '',
    wrote: new Map(),
    results: [],
    result: null,
    keptCards: new Map(),
    following: null,
    followPrompt: null,
    agentEdit: null,
    question: null,
    readings: {},
    canvasHint: null,
    studio: null,
    cornerOpen: false,
    askFirst: null,
    agentDrafts: [],
    agentPrompts: [],
    talk: null,
    talkLost: null,
    talkQuestion: null,
    unread: false,
    peek: null,
    nudges: [],
    agentDraft: '',
    agentSending: null,
    openAgent: false,
    menu: false,
    agentLine: false,
    agentAside: null,
    agentManual: null,
    agentSeek: null,
    scriptJump: null,
    agentReview: false,
    agentDesk: null,
    agentVisit: null,
    growing: null,
    awaitingStart: null,
    drafts: [],
    making: [],
    arriving: [],
    added: [],
    starting: new Map(),
    promptDraft: null,
    draftModel: null,
    draftVideo: null,
    machineDraft: { name: '', command: '' },
    stopped: new Map(),
  }
}

/** The rest belongs to the window, device or project and survives a change of person. */
export interface WorkspaceState extends PersonalWorkspace {
  /** The canvas shows only liked pictures in full; the rest step back. A view setting, not saved. */
  onlyLiked: boolean
  /**
   * The person moved round the canvas at a page that may not save that in their preferences (`own`), such as a guest's:
   * the hint of how to move round it stays gone while the page is open, whatever preferences the page takes again.
   */
  navNoticedHere: boolean
  /** The empty canvas shows the ways to start, as nothing can make a picture yet (canvas/Starters.tsx). */
  firstRun: boolean
  /** The search to open, or to type into again, from elsewhere on the page, as ⌘F does; false once done. */
  openSearch: boolean
  /** The independent Projects Home page is shown in place of the canvas. */
  home: boolean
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
  /** The tools of 「AI 工具」 used in 剪辑, the last first, which is the one it opens at. */
  aiTools: readonly AiTool[]
  /** The passage the person has selected on 剧本. */
  scriptSelection: SelectionSpan | null
  /** The next question to 小派 takes that along, which the script then shows also without the keys. */
  passageGoes: boolean
  /** The film plays in 剪辑. */
  filmPlays: boolean
  /** The export dialog: the edit workspace's, or with `record` that one's alone over whatever shows; null while closed. */
  exportDialog: { record?: FilmExport; reviewPoints?: Delivery['reviewPoints'] } | null
  /** The script was opened from the canvas to be written, so its field takes the keys. */
  writeScript: boolean
  /** The board was opened to begin with, which starts it with an empty shot to write, cleared once applied. */
  firstShot: boolean
  /** Where the window is: the canvas, or a place beside it at one of its sections (places/places.ts). */
  place: Where
  /** The section each place showed last, which its icon opens it at again. */
  lastSection: Partial<Record<Away, string>>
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
  /** A node to select and glide to, as a row of the queue asks; null once done. */
  showNode: string | null
  /** A picture whose page to open (`openPicture`), as a failed row of the queue or a shot asks; null once done. */
  editNode: PictureAsked | null
  /** The picture's page is to close, as the header's 画布 asks while one is open; false once done. */
  leavePicture: boolean
  /** Nodes to bring into sight; null once done. */
  bringIntoSight: { ids: readonly string[] } | null
  /** The add panel to open in the middle of the window, as A and the tool rail's ＋ ask; false once open. */
  openAdd: boolean
  /** The text the add panel just added, whose field takes the keys as it shows, as a new picture's does; null once it has. */
  writeText: string | null
  /**
   * The card or frame whose name is a field to rename it in, as a double-click on its name asks: the canvas holds the
   * pointer, so it hears the double-click, not the name; null once done.
   */
  renameNode: string | null
  /** What a left drag on the canvas does: select, or pan as Space held does. Not saved. */
  tool: 'select' | 'pan'
  /**
   * 更多参数 beside the canvas is closed, for every selection until it is opened; this device keeps it (`keepInspector`).
   */
  inspectorFolded: boolean
  /**
   * The picture 更多参数 shows for while closed, as something asked for a setting its card is too small to hold; null
   * once the selection changes. This device keeps nothing of it (`paramsOpen`).
   */
  inspectorLent: string | null
  /** The panel of a picture's own page is folded: open on every new page, where it holds what the page is for. */
  pageFolded: boolean
  /**
   * The picture whose card shows its prompt and settings under its picture (`cardOpen`); null once the person closes it
   * or selects something else. This page's alone: neither saved nor undone.
   */
  openCard: string | null
  /**
   * The pictures this page has asked the kernel to run, each until that run is over: a run of one of them is
   * the person's own, not someone else's.
   */
  ordered: readonly string[]
  /** The inspector's sections folded, by name, for every selection; this device keeps them (`keepFolds`). */
  foldedSections: readonly string[]
  /** The episode and cuts of the film this page has open; this device keeps them for each project (`keepOpened`). */
  opened: Opened
  /** What the shots of each episode are made with on its storyboard; this device keeps it for each project (`keepBoardPicks`). */
  boardPicks: BoardPicks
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
   * The page opened the sample board the app came with and no card of it has been run yet: while nothing can run,
   * what its pictures lack waits to be told until the person runs one (`quietSample`).
   */
  quietSample: boolean
  /** The picture whose prompt field in the inspector is to take the keys, as a run with no prompt asks; null once it has. */
  writePrompt: string | null
  /**
   * The model and tier picked in 对比 that the last run of picture `id` (the new picture's card, as `DRAFT`) was refused
   * for, as it takes words its copy would lack: the picture's 对比 control flashes once for each refusal, counted by `n`,
   * and its menu marks the model while it is still picked. Null once that picture runs, or a new picture is started.
   */
  refusedPick: { id: string; model: string; tier: string; n: number } | null
  /** The picture whose page is open, the state it is on, by its step, and the still of what it shows, as the canvas last drew. */
  edited: { node: string; step: string | null; asset?: string } | null
}

export function workspaceState(): WorkspaceState {
  return {
    ...personalWorkspace(),
    onlyLiked: false,
    navNoticedHere: false,
    firstRun: false,
    openSearch: false,
    home: false,
    toRemove: null,
    workspace: 'canvas',
    panels: {},
    aiTools: ['导演'],
    scriptSelection: null,
    passageGoes: false,
    filmPlays: false,
    exportDialog: null,
    writeScript: false,
    firstShot: false,
    place: CANVAS,
    lastSection: {},
    installing: new Set(),
    openLogs: false,
    focus: NO_FOCUS,
    selected: NONE,
    showNode: null,
    editNode: null,
    leavePicture: false,
    bringIntoSight: null,
    openAdd: false,
    writeText: null,
    renameNode: null,
    tool: 'select',
    inspectorFolded: true,
    inspectorLent: null,
    pageFolded: false,
    openCard: null,
    ordered: [],
    foldedSections: FOLDED_AT_FIRST,
    opened: { cuts: {} },
    boardPicks: {},
    choosingPlace: null,
    choosingModel: null,
    sweeping: null,
    needsAsked: null,
    quietSample: false,
    writePrompt: null,
    refusedPick: null,
    edited: null,
  }
}

/**
 * Selects `shot` on every page, or with null nothing; 剪辑 names the clip, sound or caption chosen there. The cards
 * selected on the canvas, and the clip, stay so only while the shot does.
 */
export function shotSelection({ focusShot, focusClip, selected }: State, shot: string | null, clip?: string) {
  const same = shot !== null && shot === focusShot
  return { focusShot: shot, focusClip: clip ?? (same ? focusClip : undefined), selected: same ? selected : NONE }
}

export function chooseShot(store: Store, shot: string | null, clip?: string): void {
  store.set(shotSelection(store.state, shot, clip))
}

/**
 * The selected one of `shots`, an episode's; 分镜 begins with the first of them until one is chosen. None when the shot
 * selected is another episode's, or was deleted since.
 */
export function shotAmong<T extends { id: string }>({ focusShot, workspace }: State, shots: readonly T[]): T | undefined {
  const at = focusShot === undefined && workspace === 'board' ? shots[0]?.id : focusShot
  return shots.find(({ id }) => id === at)
}
