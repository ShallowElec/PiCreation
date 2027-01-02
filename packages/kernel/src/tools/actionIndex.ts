/** The index searched by find_action is also the list the dispatcher and both general tools look up actions in. */
import { builtinCommands } from '@picreation/core'
import { z } from 'zod'
import { appCommands } from '../commands'
import { CALLS } from '../shared/api'
import { MACHINE_ID } from '../shared/calls/machines'
import { catalogue, PLACES, type CatalogueEntry } from '../shared/catalogue'
import { KernelError, PATH_KEYWORD } from '../shared/rpc'
import { OTHER_SETTINGS, SETTING_ROWS } from '../shared/settingsIndex'
import { SHELL_ACTIONS } from '../shared/shellActions'
import { studioTitle } from '../shared/studio'
import { NEW_TEXT_MODE, NOTE, TEXT } from '../shared/text'
import { importArgs } from './actionImports'
import { MAX_TEXT } from './dispatcher'
import { LONG } from './longWork'
import { mangaInput } from './manga'
import { pageInputs, pageOnly } from './pageActions'
import { isRead } from './readApp'
import { readPlumbing } from './readPlumbing'
import { shownSchema, type ToolRegistry, type ToolResult } from './registry'

/** Neither a token nor a more permissive mode makes an agent the person at the keyboard. */
export const personOnly: Readonly<Record<string, string>> = {
  ...pageOnly,
  answerAsk: 'Only the person can answer the app.',
  answerQuestion: 'Only the person can approve or refuse an agent’s work.',
  stopAgent: 'Only the person can stop an agent.',
  resumeAgent: 'Only the person can resume a stopped agent.',
  agentLayout: 'Only the person can consent to sending a prompt or picture to the selected model.',
  agentLayoutAbort: 'Only the page that requested a layout can cancel it.',
  agentTranslate: 'Only the person can send prompts to the selected model. Write the prompt in English with edit_recipes instead.',
  agentTranslateAbort: 'Only the page that requested a translation can cancel it.',
  agentAbort: 'Only the person can stop the current turn.',
  agentPause: 'Only the person can pause the current turn.',
  agentCutDecide: 'Only the person can accept or reject a proposed edit.',
  agentReviewNote: 'Only the person can save their review notes.',
  agentReviewSend: 'Only the person can submit a review for revision.',
  agentContinuity: 'Only the person can share selected frames for a continuity check.',
  agentContinuityAbort: 'Only the requesting page can cancel the continuity check.',
  agentDirection: 'Only the person can authorize a director review of selected material.',
  agentDirectionAbort: 'Only the requesting page can cancel the director review.',
  agentFilmAssist: 'Only the person can authorize sending screenplay or film material.',
  agentFilmAssistAbort: 'Only the requesting page can cancel film assistance.',
  agentExportDecision: 'Only the person can confirm or revoke an intentional export warning.',
  agentLearn: 'Only the person can manage learning, private memories and skills.',
  agentResume: 'Only the person can resume an interrupted task.',
  agentDiscard: 'Only the person can discard a saved task.',
  agentNew: 'Starting over discards the person’s conversation and decisions.',
  colabLogin: 'Only the local owner can sign in to Google with the Colab CLI.',
  colabRefresh: 'Only the local owner can view the Google account and its named sessions.',
  colabBind: 'Only the local owner can lend the app a Colab VM.',
  colabReserve: 'Only the local owner can reserve a reusable Colab GPU.',
  'pair.start': 'The person pairs their own device.',
  'devices.pairStart': 'The person pairs their own device.',
  'devices.approve': 'The person decides which device may join.',
  'devices.reject': 'The person decides which device may join.',
}

// People look for the card they see, not the generic node command that edits it.
const wordCards = ['sticky notes', 'text cards', 'prompt snippets', '便签', '便利贴', '文本卡片', '提示词片段']

let index: ReadonlyMap<string, CatalogueEntry> | undefined

export function actions(): ReadonlyMap<string, CatalogueEntry> {
  if (index) return index
  const entries = catalogue({
    commands: [...builtinCommands, ...appCommands(() => null)],
    settings: { ...SETTING_ROWS, ...OTHER_SETTINGS },
    shell: SHELL_ACTIONS,
  })
  const upload = z.toJSONSchema(importArgs, { io: 'input' })
  // Only the page can obtain a grant for planned cards. An agent creates the cards first and runs them by id.
  const [nodes, options] = CALLS.run.args.def.items
  const run = z.tuple([nodes, options.unwrap().omit({ planned: true, grant: true }).optional()])
  const result = new Map<string, CatalogueEntry>()
  for (const entry of entries) {
    const { id, source } = entry
    if (id === 'node.create') entry.synonyms.push(...wordCards, '新建', '新增')
    if (id === 'node.setParams') entry.synonyms.push(...wordCards, 'rename', 'update', '编辑', '改名', '重命名', '更改')
    if (id === 'node.move') entry.synonyms.push(...wordCards, 'position')
    if (id === 'node.delete') entry.synonyms.push(...wordCards, '移除')
    if (id === 'canvas.arrange') entry.synonyms.push('move frame', 'resize frames', '移动画框', '调整画框大小')
    if (id === 'edge.connectText') entry.synonyms.push('connect prompt snippets', 'link prompt snippets', '连接提示词片段')
    if (id === 'edge.disconnect') entry.synonyms.push('detach', 'disconnect', '断线')
    if (id === 'image.setRecipe') entry.synonyms.push('prompt', '修改提示词', '编辑提示词')
    if (id === 'pipeline')
      entry.synonyms.push(
        'prompt',
        'batch preview effective prompts',
        'check submitted prompt',
        'read final prompt',
        'request.prompt',
        '提示词',
        '生效提示词',
        '批量预览提示词',
        '核对提交词',
        '实际提交的提示词',
        '最终提示词',
      )
    if (source === 'upload') entry.args = upload
    if (id === 'run') entry.args = z.toJSONSchema(run, { io: 'input' })
    if (id === 'libraryCall') entry.note += '。先用 prepare_compute 核对运行位置、硬件和可下载项；只传该引擎实际列出的项目编号。'
    // A library upload can carry ordinary settings, never a snapshot of arbitrary project files.
    if (id === 'addMaterials')
      entry.args = z.toJSONSchema(CALLS.addMaterials.args, {
        io: 'input',
        unrepresentable: 'any',
        override: ({ jsonSchema }) => {
          delete jsonSchema.properties?.studio
        },
      })
    if (id === 'queryMaterials' || id === 'addMaterials') entry.synonyms.push('project results', '生成结果', '项目结果')
    if (id === 'saveCollection') entry.synonyms.push('新建合集', '新建素材集', 'create collection')
    if (id === 'queryMaterials') entry.synonyms.push('查看合集', 'collection contents')
    if (id === 'addMaterials') entry.synonyms.push('收集生成结果')
    if (id === 'addMaterials' || id === 'changeMaterials') entry.synonyms.push('加入合集', 'add to collection')
    if (id === 'queryModels')
      entry.synonyms.push(
        'edit_studio',
        'export_studio',
        '创作工具箱',
        'GLB',
        '3D',
        '材质',
        '骨骼绑定',
        '动作迁移',
        '灯光',
        '相机',
        '三维渲染',
        'SVG',
        'CUBE',
        'LUT',
        'SRT',
        ...Object.keys(studioTitle),
        ...Object.values(studioTitle),
      )
    // Only the dedicated tool resolves and crops original pages for an agent. Never advertise a raw asset-id argument.
    if (id === 'shot.importManga') {
      entry.args = shownSchema(mangaInput)
      entry.synonyms.push('import_manga', '漫画拆解', '漫画分镜')
    }
    if (source === 'page' || source === 'shell') {
      const input = pageInputs[id]
      if (input) entry.args = z.toJSONSchema(input, { io: 'input' })
      else if (Object.hasOwn(personOnly, id)) entry.args = { type: 'object', additionalProperties: false }
    }
    result.set(id, entry)
  }
  index = result
  return index
}

/** Keep a setting's patch inside its own row, including nested groups. The actual call checks the values. */
export function settingCall(entry: CatalogueEntry, args: unknown): { id: string; args: unknown[] } {
  const through = entry.through
  if (!through) throw new KernelError('invalid', 'Use find_action for the arguments of this action.')
  const allowed = (group: unknown, prefix: string): boolean => {
    if (typeof group !== 'object' || group === null || Array.isArray(group)) return false
    const keys = Object.keys(group)
    return (
      keys.length > 0 &&
      keys.every((key) => {
        const path = prefix + key
        if (key.includes('.')) return false
        if (through.fields.includes(path)) return true
        return through.fields.some((field) => field.startsWith(`${path}.`)) && allowed((group as Record<string, unknown>)[key], `${path}.`)
      })
    )
  }
  if (!allowed(args, '')) throw new KernelError('invalid', `Use find_action for ${entry.id}. Give only ${through.fields.join(', ')}.`)
  return { id: through.action, args: [args] }
}

const query = z.strictObject({
  words: z.string().optional().describe('Chinese or English words, including parts of names or ids.'),
  at: z.string().optional().describe('Place name or id, e.g. 设置 or settings.'),
  ids: z.array(z.string()).optional().describe('Exact action ids for full details; also accepts the read-only ids of read_app.'),
  offset: z.int().nonnegative().default(0),
  schemaOffset: z.int().nonnegative().default(0),
})
type Query = z.infer<typeof query>

const lower = (words: string) => words.normalize('NFKC').toLowerCase()

// Settings links to actions such as 运行于 on the canvas. Keep their original id and destination in both places.
const linked = new Set(Object.values(SETTING_ROWS).flatMap(({ change }) => ('fields' in change ? [] : [change.action])))
const placesOf = ({ id, at }: CatalogueEntry): CatalogueEntry['at'][] => (at !== 'settings' && linked.has(id) ? [at, 'settings'] : [at])

/** Include the verbs people look for, even where the id uses the other one. */
const alternatives: Readonly<Record<string, string>> = {
  query: 'search find',
  list: 'show view',
  save: 'set edit change',
  set: 'save edit change',
  setting: 'edit change 更改 修改',
  new: 'make create add',
  create: 'new make add',
  remove: 'delete',
  delete: 'remove',
  trash: 'delete remove',
  favourite: 'favorite star',
  import: 'add bring in',
  run: 'generate',
  cancel: 'stop',
  install: 'add',
}

// A prompt snippet is a separate card. Looking for the picture's prompt must not suggest deleting that card.
const keywords = (value: string) =>
  lower(value)
    .replace(/\bprompt\s+(?=snippets?\b)/gu, '')
    .replace(/\btext\s+nodes?\b/gu, 'text card')
    .replace(/提示词\s*片段/gu, '文本片段')
    .replace(/文本\s*节点/gu, '文本卡片')
    // Keep snippet words off the disconnect entry: "connect" also occurs in "disconnect".
    .replace(/\b(?:detach|disconnect|unlink)\s+(?:prompt|snippets?)\b/gu, 'detach')
    .replace(/(?:断开|解绑|脱离)\s*(?:提示词|文本片段)/gu, '断开连线')

function searchable(entry: CatalogueEntry) {
  const { id, title, note, synonyms, through } = entry
  const name = lower(id.replace(/([a-z])([A-Z])/g, '$1 $2').replaceAll('.', ' '))
  const words = keywords([id, title, ...synonyms].join('\n'))
  // Generated verb alternatives are whole words: "move" must not match "remove".
  const aliases = name.split(' ').flatMap((word) => alternatives[word]?.split(' ') ?? [])
  if (id === 'edge.disconnect') aliases.push('unlink')
  const place = placesOf(entry)
    .map((at) => `${at} ${lower(PLACES[at])}`)
    .join('\n')
  const text = [words, name, place, keywords(note ?? ''), ...(through?.fields ?? []).map(lower)].join('\n')
  return { entry, id: lower(id), title: lower(title), words, text, place, aliases }
}

let search: ReturnType<typeof searchable>[] | undefined
let segmentation: Intl.Segmenter | undefined

function hits({ ids, at }: Query, phrase: string): CatalogueEntry[] {
  const all = actions()
  if (ids?.length) {
    const found: CatalogueEntry[] = []
    for (const id of new Set(ids)) {
      const entry = all.get(id) ?? readPlumbing().get(id)
      if (entry) found.push(entry)
    }
    return found
  }
  const rows = (search ??= Array.from(all.values(), searchable))
  const place = lower(at ?? '').trim()
  const matching = (terms: string[]) =>
    rows.filter(
      (row) => (!place || row.place.includes(place)) && terms.every((word) => row.text.includes(word) || row.aliases.includes(word)),
    )
  let terms = phrase.split(/\s+/).filter(Boolean)
  let matches = matching(terms)
  // Try the words of 滚轮平移 as in 滚轮 平移, without broadening a successful exact search or splitting an action id.
  if (!matches.length && /\p{Script=Han}/u.test(phrase)) {
    const chinese = (segmentation ??= new Intl.Segmenter('zh', { granularity: 'word' }))
    terms = terms.flatMap((term) => (/^\p{Script=Han}+$/u.test(term) ? Array.from(chinese.segment(term), (word) => word.segment) : term))
    matches = matching(terms)
  }
  if (phrase) {
    const score = (row: (typeof matches)[number]) => {
      if (row.id === phrase || row.title === phrase) return 0
      if (row.words.includes(`\n${phrase}\n`) || row.words.endsWith(`\n${phrase}`)) return 1
      if (row.title.includes(phrase) || row.id.includes(phrase)) return 2
      if (terms.every((word) => row.words.includes(word))) return 3
      return terms.some((word) => row.title.includes(word)) ? 4 : 5
    }
    matches.sort((a, b) => score(a) - score(b))
  }
  return matches.map(({ entry }) => entry)
}

function places() {
  const counts = new Map<string, number>()
  for (const entry of actions().values()) for (const at of placesOf(entry)) counts.set(at, (counts.get(at) ?? 0) + 1)
  return Object.entries(PLACES).map(([at, title]) => ({ at, title, count: counts.get(at) ?? 0 }))
}

type Schema = z.core.JSONSchema.BaseSchema

function cardExamples(type: typeof NOTE | typeof TEXT): Readonly<Record<string, unknown>> {
  const id = type === NOTE ? 'n1' : 'x1'
  return {
    'node.create': { type, position: { x: 0, y: 0 }, params: { name: 'Idea', text: '' } },
    'node.setParams': { id, params: { text: type === NOTE ? 'Meet at the south pier.' : 'Soft evening light' } },
    'node.move': { moves: [{ id, position: { x: 400, y: 0 } }] },
    'node.delete': { ids: [id] },
  }
}

const snippets = cardExamples(TEXT)

/** Small concrete examples where the shape alone cannot say what a useful value is. */
const examples: Readonly<Record<string, unknown>> = {
  ...cardExamples(NOTE),
  'canvas.arrange': { moves: [{ id: 'f1', position: { x: 0, y: 500 } }], frames: [{ id: 'f1', w: 900, h: 420 }] },
  'shot.importManga': { card: 'p1', result: 1 },
  'image.setRecipe': { id: 'p1', recipe: { prompt: 'A lighthouse at dusk' } },
  'edge.connectText': { from: 'x1', to: 'p1', mode: NEW_TEXT_MODE },
  'image.putStep': { id: 'p1', after: null, step: { id: 's1', kind: 'example.editor:crop', on: true, version: 1, settings: {} } },
  'setting.size': { width: 1024, height: 768 },
  'setting.wheel': { wheel: 'pan' },
  'setting.model': { model: 'example-model' },
  runOn: ['model-id', 'backend-id'],
  agentModesHere: [['builtin', 'agent-id']],
  'setting.agentProvider': { agent: { provider: 'example-provider' } },
  'setting.agentModel': { agent: { provider: 'example-provider', model: 'example-model' } },
  'setting.parallel': { parallel: 2 },
  'setting.proxy': { proxy: '' },
  'setting.turnCap': { agent: { turnCap: { amount: 2, currency: 'USD' } } },
  savePreferences: [{ wheel: 'pan' }],
  saveSettings: [{ width: 1024, height: 768 }],
  saveNetSettings: [{ parallel: 3 }],
  saveCredential: ['example.platform', 'apiKey', 'example-value'],
  savePluginSetting: ['example.plugin', 'quality', 'high'],
  importUrl: ['https://example.org/picture.png'],
  'upload.assets': { base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' },
  'upload.media': { base64: 'AAAAEGZ0eXBpc29tAAAAAA==' },
  batch: { handle: 'example', chunk: 0 },
  document: { path: 'nodes' },
  pipeline: ['p1'],
  settings: { handle: 'setting.wheel' },
  projectMedia: ['0123456789abcdef'],
  saveCollection: [{ name: 'References' }],
  queryMaterials: [{ in: 'results' }],
  addMaterials: [[{ result: `0123456789abcdef/shot1/${'a'.repeat(64)}.mp4` }]],
  colabPreview: ['p1', `${'a'.repeat(64)}.png`],
  siteStep: ['example', 'https://example.org/model', {}],
  renameProject: ['Sunset'],
  restoreProject: ['Sunset-20261201090000'],
  restoreUnused: ['20261201090000'],
  downloadModel: [{ offer: 'offer-id', files: ['file-id'] }],
  lookupModel: [{ autov2: '0123456789' }],
  'agentTokens.create': [{ name: 'Assistant', kind: 'agent', scopes: ['view'], ttlMs: 3600000 }],
  'tokens.create': [{ name: 'Assistant', kind: 'agent', scopes: ['view'], ttlMs: 3600000 }],
  machineInstall: ['m-abcdefghij', { dataDir: '/example/work', idleMinutes: 15 }],
  machineSettings: ['m-abcdefghij', { idleMinutes: 15 }],
  jobsCancel: ['j-0123456789abcdef'],
  setGpuRate: [{ amount: 1, currency: 'USD' }],
  libraryCall: ['download', ['item-id'], 'backend-id'],
  'shell.openExternal': { url: 'https://example.org/' },
  'page.fitSelection': { items: ['p1'] },
  'page.compare': { items: ['p1', 'p2'] },
  run: [['p1']],
  runSteps: ['p1'],
  continueRuns: [['p1']],
  'page.search': { query: 'Sunset' },
  'page.settings': { section: 'general' },
}

/** Use just the required branches. Values such as ids illustrate shape, not the contents of a person's project. */
function example(schema: Schema, root = schema, refs: readonly string[] = []): unknown {
  if (schema.$ref) {
    if (refs.includes(schema.$ref)) return null
    const name = schema.$ref.split('/').at(-1)!
    const target = schema.$ref === '#' ? root : (root.$defs![name] as Schema)
    return example(target, root, [...refs, schema.$ref])
  }
  if ('const' in schema) return schema.const
  if (schema.enum) return schema.enum[0]
  if ('default' in schema) return schema.default
  const choice = schema.anyOf ?? schema.oneOf
  if (choice) return example(choice[0] as Schema, root, refs)
  if (schema.type === 'object') {
    const properties = schema.properties ?? {}
    const keys = schema.required ?? Object.keys(properties).slice(0, schema.minProperties ?? 0)
    return Object.fromEntries(keys.map((key) => [key, example(properties[key] as Schema, root, refs)]))
  }
  if (schema.type === 'array') {
    const tuple = schema.prefixItems
    return Array.from({ length: schema.minItems ?? tuple?.length ?? 0 }, (_, i) =>
      example((tuple?.[i] ?? schema.items) as Schema, root, refs),
    )
  }
  if (schema.type === 'string') {
    if (schema[PATH_KEYWORD]) return '/example/file'
    if (schema.pattern === MACHINE_ID.source) return 'm-abcdefghij'
    if (schema.format === 'uuid') return '00000000-0000-4000-8000-000000000001'
    if (schema.format === 'uri') return 'https://example.org/'
    return 'example'.padEnd(schema.minLength ?? 0, '1').slice(0, schema.maxLength)
  }
  if (schema.type === 'integer' || schema.type === 'number')
    return Math.min(schema.maximum ?? 1e6, Math.max(1, schema.minimum ?? 0, Number(schema.exclusiveMinimum ?? 0) + 1))
  if (schema.type === 'boolean') return true
  return null
}

const personal = 'A hint only. Not created until the person submits the form; the secret appears only there.'

export const resultLookup =
  'With edit and own access, inspect_item gives {result} for the selected generation before edit steps when the local library is available. ' +
  'For indexed takes copy tiles[].id from read_app queryMaterials with args [{"in":"results"}], not the asset filename or hash.'
export const resultIndex =
  'Indexing is asynchronous. read_app openMaterials (args: []) only reports state; if looking is true, query again after it clears. ' +
  'For several cards, even before indexing: batch listProjects (args: []) and document (args: {"handle":"p1"} per card) in one read_app. ' +
  'Use the key of the open:true project without owner, the document node id (not the handle) and params.results[n].asset (n = params.current, zero-based, not necessarily the newest). ' +
  'Pass key/id/asset as result for saved generations. addMaterials checks the project if the id is not indexed.'

/** Result types on RPC definitions are erased at runtime. Describe the useful values, not the transport envelope. */
const outputs: Readonly<Record<string, string>> = {
  listProjects: 'Project summaries with key, dir, name and open, most recent first.',
  newProject: '{navigate} to the new project, or null.',
  openProject: '{navigate} to the project, or null.',
  moveProjects: 'New projects folder.',
  relocateProjects: 'Where each project was moved.',
  trashProject: '{batch} for restoreProject.',
  cleanUnused: '{batch} for restoreUnused, or null when empty.',
  importProject: 'Imported project report.',
  openSampleBoard: 'Imported project report.',
  'projects.members': 'Sharing permissions for the project.',
  activity: 'Page of project activity, including changes and turns.',
  ownActivity: 'Page of personal activity, including settings before and after.',
  pipeline:
    'Preview the current generation request for a picture with a recipe, before provider-specific changes. ' +
    'Check effective prompts after applying shot text, connected snippets and settings in one read_app ' +
    '{"reads":[{"id":"pipeline","args":["p1"],"path":"request.prompt"},{"id":"pipeline","args":["p2"],"path":"request.prompt"}]}. ' +
    'For the card’s own stored words only: read_app {"reads":[{"id":"document","args":{"handle":"p1"},"path":"params.recipe.prompt"}]}.',
  saveSettings:
    'Saves new image defaults. Use find_models for model ids and runOn for the default backend. Verify with read_app id "settings", path "settings".',
  runOn:
    'Saves the model’s default backend. Pass [model id, backend id] from find_models. Verify with read_app id "session", path "backend.runsOn". For create_pictures or edit_recipes use runsOn instead.',
  agentModesHere: 'Project overrides for the requested agent ids. An absent id has no override here.',
  engineEdit: 'Address of the engine editor.',
  recipeText: 'Recipe text or null.',
  run: 'Run handles to pass to wait_for_run.',
  runSteps: 'Run handles to pass to wait_for_run.',
  continueRuns: 'Run handles to pass to wait_for_run.',
  selectObject: 'Mask asset id, null for a warm-up, or a price change.',
  importUrl: 'Image asset id.',
  createShare: 'Share link details.',
  listShares: 'Active share links.',
  openMaterials: 'Read-only library state, including counts.results and looking while indexing. Does not start a refresh.',
  queryMaterials: `{tiles, total, facets}. Use in:{"collection":"id"} to verify a collection. ${resultLookup} ${resultIndex}`,
  readMaterials: 'Details by id. A project result’s result.material points to the existing library item, if any.',
  addMaterials: `Pass [entries, collectionId] to add to a collection. In input order: {id, was: new|there|bin} or {reason} on failure. Retry only failed items. ${resultLookup} ${resultIndex}`,
  changeMaterials:
    'To keep other memberships, pass [[materialId], {"collections":{"add":[collectionId]}}]. Use the material id, not a project result id.',
  linkMaterials: 'Linked folder id.',
  saveCollection:
    'Collection id. Give this line as:"album" and use {"$":"album"} as the second argument of addMaterials in the same batch. List collections with read_app openMaterials.',
  materialProblems: 'Materials the app could not read.',
  queryModels:
    '{models, total, facets, disk} for the model library. For local editing use find_models with the studio kind or Chinese title, then edit_studio with project handles. For GLB use model3d or scene3d. Only the person can confirm model terms. Use inspect_item and export_studio for GLB, SVG, CUBE, SRT or JSON.',
  pluginCatalog: 'Plugin catalogue and availability. For enabled plugins use read_app with id session and path plugins.plugins.',
  runPluginCommand: 'Result supplied by the plugin.',
  lookupModel: 'Model site offer or null.',
  identifyModel: 'Model site offer or null.',
  siteOffer: 'Model site choices and files.',
  reproduceExample: 'Created node and queued downloads.',
  credentialHint: 'Whether a credential is saved, never its value.',
  logs: 'Log entries and error status.',
  machinesList: 'Machines and their current state.',
  agentPrompt: 'Shows an unsent draft for the person to review and send. Their existing input stays separate.',
  devices: 'Devices and agent tokens without secrets.',
  'devices.list': 'Devices on this account.',
  'devices.joins': 'Pending device requests.',
  'members.list': 'Server members and their status.',
  'members.invite': personal,
  'members.reinvite': personal,
  'tokens.create': personal,
  'agentTokens.create': personal,
  'agentTokens.list': 'Agent token information without secrets.',
  'remote.set': 'Remote access state.',
  'lanShare.set': 'LAN sharing state.',
  peerEnable: 'Collaboration settings.',
  peerEasyTier: 'Collaboration settings.',
  peerHost: 'Collaboration room.',
  peerAccept: 'Collaboration room or null. Use the review id after the person compares the identity in 协作.',
}

function returns(entry: CatalogueEntry): string {
  const { id, source } = entry
  if (personOnly[id]) return personOnly[id]
  if (id === 'shot.importManga') return 'New shot and picture handles. Use import_manga directly, not do_actions.'
  if (source === 'upload') return '{id} of the imported asset.'
  if (id === 'node.create')
    return '{id} of the new card. Use type "note" for a human note, "text" for a prompt snippet. Both need params.name and params.text. With as:"card", use {"$":"card.id"} in later lines.'
  if (id === 'node.setParams')
    return '{rev, ids}. Use find_items to distinguish notes (n…) from prompt snippets (x…) with the same name. Pass only changed fields: params.name to rename, params.text for the full new body. Editing a snippet affects the pictures it feeds.'
  if (id === 'node.delete')
    return '{rev, ids}. Removes entire cards and their connections. Use find_items to verify the handles first. To clear just the words, edit the card instead.'
  if (id === 'canvas.arrange')
    return (
      '{rev, ids}. Use node.move (moves only) to reposition without resizing. Set moves: [] here to resize in place. ' +
      'canvas_view gives frame handles but shows collapsed frames at card size. For stored params.w and params.h use read_app {"reads":[{"id":"document","args":{"handle":"f1"}}]}. ' +
      'Neither command moves members unless listed in moves. To carry them automatically, use arrange with tidy:true on multiple frames.'
    )
  if (id === 'edge.connectText') return '{id} of the new line from a prompt snippet (x…) to a picture (p…). Notes have no ports.'
  if (id === 'edge.disconnect')
    return (
      '{rev, ids}. Check inspect_item on p1 first. For “in place of”, do not read, reveal or overwrite the hidden draft. ' +
      'Detaching does not freeze {prompt}. Only if keeping a mix that uses p1’s own words, compare stored and effective prompts: read_app ' +
      '{"reads":[{"id":"document","args":{"handle":"p1"},"path":"params.recipe.prompt"},{"id":"pipeline","args":["p1"],"path":"request.prompt"}]}. ' +
      'Prepare that mix without automatic settings; they apply again. Detach just this link: connect {"links":[{"from":"x1","to":"p1","disconnect":true}]}. ' +
      'If keeping that mix, write the prepared words separately, e.g. edit_recipes {"items":["p1"],"prompt":{"set":"Watercolor lighthouse"}}. Recheck pipeline.'
    )
  if (id === 'image.setRecipe')
    return '{rev, ids}. Inspect the picture with inspect_item first. Use edit_recipes to edit its own prompt, or edit_texts for a connected prompt snippet.'
  if (source === 'command') return 'Command result or {rev, ids} of affected records.'
  if (source === 'page' || source === 'shell') return 'Page navigation or a hint for the person to open.'
  if (source === 'worker') return 'Prepared for the server owner to finish on their page.'
  if (LONG.has(id)) return '{handle} for wait_for_run.'
  if (id === 'libraryCall') return '{handle} for wait_for_run on download or refresh; otherwise completion status.'
  if (outputs[id]) return outputs[id]
  if (!actions().has(id)) return entry.note ?? entry.title
  return 'Completion status.'
}

function describe(entry: CatalogueEntry, full: boolean, snippet: boolean) {
  const { id, title, at, risks, undo, note, shows, scope, args, keys, menus, byField } = entry
  const short = { id, title, at, risks, undo }
  if (!full) return short
  return {
    ...short,
    note,
    shows,
    scope,
    byField,
    tool:
      id === 'shot.importManga'
        ? 'import_manga'
        : personOnly[id]
          ? 'person'
          : !actions().has(id) || isRead(entry)
            ? 'read_app'
            : 'do_actions',
    ...(keys.length && { keys }),
    ...(menus.length && { menus }),
    example: (snippet ? snippets[id] : undefined) ?? examples[id] ?? example(args!),
    returns: returns(entry),
    args,
  }
}

/** Never let the dispatcher cut JSON off mid-entry. One schema can exceed a whole page on its own. */
function result(query: Query): ToolResult {
  const phrase = keywords(query.words ?? '').trim()
  const found = hits(query, phrase)
  const total = found.length
  const first = found[query.offset]
  const inspection = { matches: total, action: first?.title === first?.id ? undefined : first?.title }
  if (!total) return { text: JSON.stringify({ total, hits: [], places: places() }), inspection }
  const full = !!query.ids?.length || total <= 3
  const snippet = full && /\bsnippets?\b|\btext\s+cards?\b|文本(?:片段|卡片)/u.test(phrase)
  const lines: string[] = []
  let offset = query.offset
  let schemaOffset = query.schemaOffset
  let left = MAX_TEXT - 160
  while (offset < total && lines.length < 16) {
    const entry = found[offset]!
    const details = describe(entry, full, snippet)
    const line = JSON.stringify(details)
    if (!schemaOffset && line.length <= left) {
      lines.push(line)
      left -= line.length + 2
      offset++
      continue
    }
    if (lines.length) break
    if (!('args' in details)) throw new KernelError('invalid', 'Use schemaOffset only with a detailed result.')
    const { args, ...info } = details
    const schema = JSON.stringify(args)
    if (schemaOffset >= schema.length) throw new KernelError('invalid', 'Read this action again without schemaOffset.')
    // A quote or backslash inside JSON needs one more character when sent as a string.
    const end = schemaOffset + Math.floor((left - JSON.stringify(info).length - 64) / 2)
    lines.push(JSON.stringify({ ...info, schemaPart: schema.slice(schemaOffset, end) }))
    if (end < schema.length) schemaOffset = end
    else {
      schemaOffset = 0
      offset++
    }
    break
  }
  const next = offset < total ? { offset, ...(schemaOffset && { schemaOffset }) } : undefined
  const page = JSON.stringify({ total, next })
  return { text: `${page.slice(0, -1)},"hits":[\n${lines.join(',\n')}\n]}`, inspection }
}

export function registerFindAction(registry: ToolRegistry): void {
  registry.register({
    name: 'find_action',
    title: '查找操作',
    description:
      'Find actions by words or place. Give ids for full details, including the args schema and an example args value. ' +
      'Undo: look changes nothing, step uses history, again restores the old value, by names the inverse, none is irreversible. ' +
      'For more, repeat the query with the fields in next. Join schemaPart strings in order and parse as JSON for oversized schemas.',
    source: 'builtin',
    effect: 'read',
    input: query,
    does: [],
    run: async (args) => result(args),
  })
}
