/**
 * The open project's files as MCP resources, `picreation://asset/<id>`. A tool result shows a picture small enough for
 * a model's context and links to its full file here, which an agent reads only when it needs more than that copy.
 */
import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { ResourceNotFoundError, ResourceTemplate, type McpServer } from '@modelcontextprotocol/server'
import { ASSET_TYPES } from '../shared/image'

const ASSETS = 'picreation://asset/'

/** Where the full file of the asset `id` is read. */
export const assetUri = (id: string): string => `${ASSETS}${id}`

/** The media type of the asset `id`, by its extension. */
export const assetType = (id: string): string => (ASSET_TYPES as Record<string, string>)[extname(id)] ?? 'application/octet-stream'

/**
 * Serves `picreation://asset/<id>` on `mcp` from `assetPath`, which names the open project's files and none other: an
 * asset of another project, or an id that is no asset, is not found. Reading needs no more than looking at the
 * project, which every agent the server answers may do.
 */
export function serveAssets(mcp: McpServer, assetPath: (id: string) => Promise<string | null>): void {
  mcp.registerResource(
    'asset',
    // Not listed: a project holds thousands of files, and an agent learns of the ones that matter from tool results.
    new ResourceTemplate(`${ASSETS}{id}`, { list: undefined }),
    { title: '项目文件', description: 'The full file of a picture, video or sound of the open project, as tool results link to it.' },
    async (uri, { id }) => {
      const asset = typeof id === 'string' ? id : ''
      const path = await assetPath(asset)
      const bytes =
        path === null
          ? null
          : await readFile(path).catch((error: unknown) => {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
              throw error
            })
      if (!bytes) throw new ResourceNotFoundError(uri.href, `${uri.href} is no file of the open project.`)
      return { contents: [{ uri: uri.href, mimeType: assetType(asset), blob: bytes.toString('base64') }] }
    },
  )
}
