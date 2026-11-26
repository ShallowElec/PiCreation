import type { PluginContext } from '@picreation/plugin-api'

export function activate(context: PluginContext): void {
  context.commands.register('addNote', () =>
    context.document.execute('node.create', { type: 'test.notes/note', position: { x: 0, y: 0 }, params: {} }),
  )
}
