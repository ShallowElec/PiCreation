import type { KernelParts, LocalCompute } from '../parts'
import { KernelError } from '../shared/rpc'
import { workerMachineCalls } from '../worker'
import { bindCalls, type Bound } from '.'
import { machineBackendsRoutes } from './backends'
import { componentsRoutes } from './components'
import { machineDownloadsRoutes } from './downloads'
import { filesRoutes } from './files'
import { machineFirstRunRoutes } from './firstRun'
import { machineModelsRoutes } from './models'
import { machinePluginsRoutes } from './plugins'
import { machineRuntimesRoutes } from './runtimes'
import { starterSites } from './sites'

type MachineParts = LocalCompute &
  Pick<
    KernelParts,
    | 'dataDir'
    | 'backends'
    | 'components'
    | 'contributions'
    | 'downloads'
    | 'emit'
    | 'library'
    | 'logs'
    | 'net'
    | 'network'
    | 'persons'
    | 'plugins'
    | 'prefs'
    | 'proxy'
    | 'proxyChanged'
    | 'queue'
    | 'sites'
    | 'updates'
    | 'workspace'
  > & { sampleBoard?: string | undefined }

/** The kernel calls behind workerDispatch, bound without a project or a connection to any other machine. */
export function workerMachineRoutes(parts: MachineParts): Bound<typeof workerMachineCalls> {
  return bindCalls(workerMachineCalls, {
    ...machineBackendsRoutes(parts),
    ...machineModelsRoutes(parts),
    ...machineDownloadsRoutes(parts),
    ...componentsRoutes(parts),
    ...machineRuntimesRoutes(parts),
    ...machinePluginsRoutes(parts),
    ...filesRoutes(parts),
    ...machineFirstRunRoutes(parts, starterSites(parts)),
    // Part of the model calls clients already know, but only a project kernel can answer it.
    projectModels() {
      throw new KernelError('unavailable', '没有打开的项目')
    },
  })
}
