import type { ProjectDocument } from '@picreation/core'
import { cardTitle, readImage } from './shared/image'
import { cardsTakenOut } from './shotCommands'

/**
 * The pictures `request` deletes, or deletes results of, that someone other than the person `account` started
 * (`startedBy`), with that person's name. Those are the commands that delete pictures by name, `node.delete` and
 * `image.removeResults`, and those that take a shot's pictures out with it.
 */
export function othersPictures(
  doc: ProjectDocument,
  { command, args }: { command: string; args?: unknown },
  account: string,
): { name: string; by: string }[] {
  const named = args as { ids?: unknown; id?: unknown } | null
  const ids = command === 'node.delete' ? named?.ids : command === 'image.removeResults' ? [named?.id] : cardsTakenOut(doc, command, args)
  if (!Array.isArray(ids)) return []
  return ids.flatMap((id) => {
    const p = typeof id === 'string' ? readImage(doc.nodes[id]) : null
    return p?.startedBy && p.startedBy.account !== account ? [{ name: cardTitle(doc, p), by: p.startedBy.name }] : []
  })
}
