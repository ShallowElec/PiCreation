import { editStepContributionSchema } from '@picreation/plugin-api'
import type { Contribution } from '../shared/api'
import { siteTools } from '../sites/tools'
import { registerComputeTools } from '../tools/compute'
import { startTask } from '../tools/dispatcher'
import { editTools } from '../tools/edit'
import { editPicture } from '../tools/editPicture'
import { registerFilmTools } from '../tools/film'
import { registerGeneral } from '../tools/general'
import { learn } from '../tools/learn'
import { checkQuestion } from '../tools/questions'
import { Drafts, providerTools } from '../tools/provider'
import { providerTrialTools } from '../tools/providerTrial'
import { registerReadTools } from '../tools/read'
import { readSkill } from '../tools/readSkill'
import { ToolRegistry } from '../tools/registry'
import { registerRunTools } from '../tools/run'
import { registerStoryTools } from '../tools/storySuggestions'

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
export function builtinTools() {
  const registry = new ToolRegistry()
  const views = { of: unused, active: unused, command: unused }
  const drafts = new Drafts()
  const net = { fetch: unused }
  const { readDocs, draftProvider } = providerTools({ net, drafts })
  const plugins = { taken: unused, install: unused, generated: unused, replace: unused, saveCredential: unused }
  const { trialProvider, proposeProviderInstall } = providerTrialTools({ net, drafts, ask: unused, plugins })
  const edits = editTools({
    ...{ views, catalog: unused, newRecipe: unused, runOn: unused, pluginOf: unused, keptSource: unused, billed: unused },
    ...{ newId: unused, steps: () => [step], currentSettings: unused },
    prepared: { add: unused },
    mediaInfo: unused,
  })
  registry.register(readDocs)
  registry.register(readSkill({ pages: unused, file: unused }))
  registry.register(learn)
  registry.register(draftProvider)
  registry.register(trialProvider)
  registry.register(proposeProviderInstall)
  registry.register(startTask)
  registry.register(checkQuestion)
  for (const tool of edits) registry.register(tool)
  editPicture({ registry, steps: () => [step], newId: unused }).sync()
  for (const tool of siteTools({ offerAt: unused, pageOf: unused, offer: unused, has: unused, download: unused })) registry.register(tool)
  const library = { dir: '', list: unused, hashing: unused, state: unused }
  registerReadTools(registry, { views, backends: unused, library, budget: unused, spend: { spent: unused }, thumbnailAt: unused })
  registerStoryTools(registry, { newId: unused, now: unused, views, catalog: unused, newRecipe: unused })
  registerFilmTools(registry, {
    newId: unused,
    now: unused,
    views,
    catalog: unused,
    newRecipe: unused,
    keptSource: unused,
    routes: {
      checkFilm: unused,
      cancelFilm: unused,
      exportFilm: unused,
      transcribeFilmSound: unused,
      filmHasSound: unused,
      finishFilm: unused,
      composeFilm: unused,
      studioMediaInfo: unused,
    },
    render: { missing: unused, preview: unused, export: unused },
  })
  registerRunTools(registry, { spend: { estimate: unused } })
  registerComputeTools(
    registry,
    {
      backends: { info: unused },
      plugins: { running: unused },
      contributions: { list: unused },
      sites: { sites: unused },
      machines: { list: unused, reachable: unused },
      machinePreferences: unused,
      library,
      downloads: unused,
    },
    unused,
  )
  registerGeneral(registry, unused)
  return registry
}
