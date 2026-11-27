import type { EditStepRunner, PluginContext } from '@picreation/plugin-api'

/** Keeps the picture as it is. The steps are here for their panels, so a run is never asked of them. */
const keep: EditStepRunner = {
  plan: ({ input }) => ({ output: { width: input.width, height: input.height }, calls: [] }),
  run: () => Promise.reject(new Error('this step does not run')),
}

export function activate(context: PluginContext): void {
  for (const id of ['panel', 'broken']) context.editSteps.register(id, keep)
}
