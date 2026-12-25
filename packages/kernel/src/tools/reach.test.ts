/**
 * What an agent cannot do that a person can. Every action has a tool that carries it out (`ToolDef.does`) or stands in
 * NO_ROUTE, which only gets shorter: a new action nobody gave a route fails here until it is one or the other, and one
 * that got a route fails until it leaves the list. The app's own shell and settings are held to the same by
 * `reach.test.ts` in apps/desktop/src/renderer.
 */
import { builtinCommands, type Place } from '@picreation/core'
import { editStepContributionSchema } from '@picreation/plugin-api'
import { expect, it } from 'vitest'
import { appCommands } from '../commands'
import type { Contribution } from '../shared/api'
import { SERVER_WORKER_CALLS } from '../shared/calls/machines'
import { catalogue } from '../shared/catalogue'
import { siteTools } from '../sites/tools'
import { startTask } from './dispatcher'
import { editTools } from './edit'
import { editPicture } from './editPicture'
import { checkQuestion } from './questions'
import { Drafts, providerTools } from './provider'
import { providerTrialTools } from './providerTrial'
import { registerReadTools } from './read'
import { ToolRegistry } from './registry'
import { registerRunTools } from './run'
import { registerStoryTools } from './storySuggestions'

const NO_ROUTE: Partial<Record<Place, string[]>> = {
  canvas: [
    'undo',
    'redo',
    'pipeline',
    'engineEdit',
    'selectObject',
    'importUrl',
    'upload.assets',
    'upload.media',
    'applyFix',
    'colabGenerate',
    'recipeText',
    'reproduceExample',
    'node.reorder',
    'image.chooseVariant',
    'image.setCurrent',
    'image.replace',
    'image.removeResults',
    'image.updateSetting',
    'canvas.arrange',
    'page.fitAll',
    'page.zoomReset',
    'page.zoomIn',
    'page.zoomOut',
    'page.nextGroup',
    'page.previousGroup',
    'page.back',
    'page.forward',
    'page.savedView',
    'page.minimap',
    'page.inspector',
    'page.editPicture',
    'page.sweep',
    'page.onlyLiked',
    'page.review',
    'page.selectAll',
    'page.openDepth',
    'page.focusCard',
    'page.previousStep',
    'page.nextStep',
    'page.compareStep',
    'page.reviewNext',
    'page.reviewPrevious',
    'page.reviewGrid',
    'page.reviewLikedOnly',
    'page.importRecipes',
  ],
  film: [
    'exportFilm',
    'cancelFilm',
    'transcribeFilmSound',
    'saveFilm',
    'shot.use',
    'shot.move',
    'shot.setLength',
    'shot.delete',
    'shot.replace',
    'shot.join',
  ],
  queue: ['cancel', 'restartEngine', 'continueRuns', 'dismissRequest', 'saveRequests'],
  export: ['exportPictures', 'saveSheet', 'saveRecipes', 'createShare', 'listShares', 'revokeShare', 'lanShare.set'],
  // An agent neither stops nor lets go on another, nor itself.
  agent: ['stopAgent', 'resumeAgent', 'setAgentMode', 'agentNew', 'agentPrompt', 'undoTurn', 'answerAsk', 'answerQuestion'],
  projects: [
    'cleanUnused',
    'restoreUnused',
    'newProject',
    'openProject',
    'renameProject',
    'listProjects',
    'trashProject',
    'restoreProject',
    'forgetProject',
    'exportProject',
    'importProject',
    'openSampleBoard',
    'projects.members',
    'projects.share',
    'projects.unshare',
  ],
  materials: [
    'queryMaterials',
    'readMaterials',
    'addMaterials',
    'changeMaterials',
    'deleteMaterials',
    'restoreMaterials',
    'emptyMaterials',
    'linkMaterials',
    'relocateMaterials',
    'unlinkMaterials',
    'saveCollection',
    'deleteCollection',
    'restoreCollection',
    'materialProblems',
    'retryMaterials',
  ],
  models: [
    'importModels',
    'forgetModels',
    'removeModels',
    'moveModels',
    'refreshModels',
    'favouriteModels',
    'setModelType',
    'setModelCard',
    'rescanModels',
    'pauseDownload',
    'resumeDownload',
    'cancelSoonDownload',
    'undoCancelSoonDownload',
    'downloadFirst',
    'clearDownloads',
    'startStarter',
    'machineDownload',
    'machineUpload',
    'downloadModelAgain',
    'identifyModel',
    'adoptSiteSource',
    'checkModelUpdates',
    'clearSiteLogin',
    'page.models',
  ],
  engines: [
    'envInstall',
    'envCancel',
    'envRemove',
    'envRepair',
    'envRollback',
    'gpuFree',
    'colabStatus',
    'colabConfigure',
    'colabRelease',
    'colabEnded',
    'checkKey',
    'setEngineUpdate',
    'libraryCall',
    'credentialHint',
    'componentInstall',
    'componentRemove',
    'componentCheck',
    'logs',
    'machinesList',
    'machinesRemove',
    'machinesRename',
    'machinesConnect',
    'machinesDisconnect',
    'machineInstall',
    'machineSettings',
    'machineKeep',
    'machineRestartEngine',
    'machineShutdown',
    'page.engines',
  ],
  plugins: [
    'savePluginSetting',
    'enablePlugin',
    'removePlugin',
    'pluginCatalog',
    'installFromCatalog',
    'updatePlugin',
    'runPluginCommand',
    'page.plugins',
  ],
  // An external agent reads the project's without a tool, at picreation://activity.
  activity: ['activity', 'ownActivity', 'page.activity'],
  settings: [
    'agentLogin',
    'agentLogout',
    'moveProjects',
    'relocateProjects',
    'saveSettings',
    'savePreferences',
    'setDownloadFolder',
    'saveNetSettings',
    'probeMirrors',
    'devices',
    'revokeDevice',
    'devices.list',
    'devices.pairStart',
    'devices.approve',
    'devices.reject',
    'devices.remove',
    'agentTokens.create',
    'agentTokens.list',
    'agentTokens.revoke',
    'tokens.create',
    'tokens.revoke',
    'pair.start',
    'remote.set',
    'page.settings',
  ],
  members: [
    'members.list',
    'members.invite',
    'members.reinvite',
    'members.removeDevice',
    'members.disable',
    'members.enable',
    'members.delete',
    'members.restore',
    'members.purge',
    'server.saveSettings',
    'jobsCancel',
    'jobsList',
    'jobsRestartEngine',
    'queuePause',
    'queueResume',
    'usage',
    'setGpuRate',
    'downloadsRequested',
    'downloadsApprove',
    'downloadsDecline',
    'downloadsAnyone',
    'carriedAnyone',
    'page.members',
  ],
  servers: ['machineServe', 'machineOwnerInvite', 'machineServerUpdate', 'page.servers'],
  collaboration: ['peerEnable', 'peerAccept', 'peerForget', 'peerHost', 'peerApprove', 'peerSubmit', 'peerDiscard', 'peerLeave'],
}

/** The actions a tool does only a part of, and what is missing, which only the person can do. */
const PARTLY: Record<string, string> = {
  'node.create': 'notes and saved views',
  'node.setParams': 'the words of notes, the size of frames, saved views',
  'node.delete': 'notes and saved views',
  'canvas.paste': 'copies other than a variant, and cards of another project',
  'image.setRecipe': 'the tier, LoRAs, VAE, sampler, steps, guidance, and the length and frame rate of a video',
  'image.setRecipes': 'the tier, LoRAs, VAE, sampler, steps, guidance, and the length and frame rate of a video',
  'image.setSteps': 'settings that name a file, such as a painted mask',
  'image.putStep': 'settings that name a file, such as a painted mask',
  'image.like': 'a result other than the one the picture shows',
  'page.fitSelection': 'frames and texts',
  'page.search': 'results made up to a date',
  'page.variant': 'the start of its run, which generate does',
  runSteps: 'up to one step, and a step that is current again',
  queryModels: 'LoRAs, VAEs and other files a picture does not run as its model',
  'film.save': 'every change but suggesting a storyboard, which the person takes over',
  saveCredential: 'any key but the one a platform an agent wrote was tried with',
  downloadModel: 'signed in as the person is in the app’s browser',
  lookupModel: 'a file known by its AutoV2 hash alone',
  installPlugin: 'any plugin but a cloud platform an agent wrote',
}

const unused = () => {
  throw new Error('not used by these tests')
}

const step: Contribution<'editSteps'> = {
  plugin: 'acme.steps',
  version: '1.0.0',
  enabled: true,
  builtIn: false,
  kind: 'editSteps',
  id: 'tone',
  data: editStepContributionSchema.parse({ id: 'tone', name: '调色', hue: 0, version: 1, media: ['image'], settings: {}, defaults: {} }),
}

/** The tools the kernel registers, as `kernel.ts` does; none is run. */
function builtinTools() {
  const registry = new ToolRegistry()
  const views = { of: unused, active: unused, command: unused }
  const drafts = new Drafts()
  const net = { fetch: unused }
  const { readDocs, draftProvider } = providerTools({ net, drafts })
  const plugins = { taken: unused, install: unused, generated: unused, replace: unused, saveCredential: unused }
  const { trialProvider, proposeProviderInstall } = providerTrialTools({ net, drafts, ask: unused, plugins })
  const edits = editTools({
    ...{ views, catalog: unused, newRecipe: unused, runOn: unused, pluginOf: unused, keptSource: unused, billed: unused },
    ...{ newId: unused, steps: () => [step] },
  })
  registry.register(readDocs)
  registry.register(draftProvider)
  registry.register(trialProvider)
  registry.register(proposeProviderInstall)
  registry.register(startTask)
  registry.register(checkQuestion)
  for (const tool of edits) registry.register(tool)
  editPicture({ registry, steps: () => [step], newId: unused }).sync()
  for (const tool of siteTools({ offerAt: unused, pageOf: unused, offer: unused, has: unused, download: unused })) registry.register(tool)
  registerReadTools(registry, { views, backends: unused, budget: unused, spend: { spent: unused }, thumbnailAt: unused })
  registerStoryTools(registry, { newId: unused, now: unused, views, catalog: unused })
  registerRunTools(registry, { spend: { estimate: unused } })
  return registry
}

const actions = catalogue({ commands: [...builtinCommands, ...appCommands(() => null)] })
const tools = builtinTools()
const done = new Set([...tools.list('builtin'), ...tools.list('mcp')].flatMap((tool) => tool.does ?? []))

it('has a tool for every action, or counts it among those an agent cannot do', () => {
  const without = Object.fromEntries(
    Object.entries(Object.groupBy(actions, (a) => a.at)).flatMap(([at, all]) => {
      const ids = all.filter((a) => !done.has(a.id)).map((a) => a.id)
      return ids.length ? [[at, ids.sort()]] : []
    }),
  )
  expect(without).toEqual(Object.fromEntries(Object.entries(NO_ROUTE).map(([at, ids]) => [at, [...ids].sort()])))
})

it('has tools name only actions there are, and says what is missing of those they do in part', () => {
  const ids = new Set(actions.map((a) => a.id))
  expect([...done].filter((id) => !ids.has(id))).toEqual([])
  expect(Object.keys(PARTLY).filter((id) => !done.has(id))).toEqual([])
})

it("has the owner's page reach every action of the worker's, and no other call of it be one", () => {
  const worker = actions.filter((a) => a.source === 'worker').map((a) => a.id)
  expect(worker.filter((id) => !(SERVER_WORKER_CALLS as readonly string[]).includes(id))).toEqual([])
})

it('offers an external agent every tool the built-in one has but reading web pages, which it does itself', () => {
  const theirs = new Set(tools.list('mcp'))
  const without = tools.list('builtin').filter((tool) => !theirs.has(tool))
  expect(without.map((tool) => tool.name)).toEqual(['read_docs'])
})
