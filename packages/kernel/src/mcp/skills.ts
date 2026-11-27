/**
 * The skills the app ships to agents (packages/agent/skills), over MCP's Skills extension, `skills/list` and
 * `skill://<skill>/<file>` read as resources, and as plain files for `GET /skills/<skill>/<file>`, for an agent whose
 * client installs skills as files rather than read them over MCP. Both serve exactly the files the catalog publishes.
 */
import type { McpServer } from '@modelcontextprotocol/server'
import type { SkillCatalog } from '@modelcontextprotocol/server/ext/skills'
import { loadSkills, nodeSkillFiles } from '@modelcontextprotocol/server/ext/skills/node'

const SCHEME = 'skill://'

export interface Skills {
  /** Serves the skills on `mcp`, before it answers its request. */
  attach(mcp: McpServer): Promise<void>
  /**
   * The bytes of the file at `path` under the skills' folder, such as `picreation/SKILL.md`, percent-encoded as in an
   * address; null for a file no skill publishes.
   */
  file(path: string): Promise<Uint8Array | null>
}

/** The skills in the folders under `root`; `warn` hears a file the catalog leaves out and why. */
export function skillsIn(root: string, warn: (message: string) => void): Skills {
  let catalog: Promise<SkillCatalog> | undefined
  // Read on first use, so a kernel no agent talks to never reads them, and then kept: the files only change with the app.
  const loaded = () => (catalog ??= loadSkills(root, { onWarning: ({ path, message }) => warn(`MCP skills: ${path}: ${message}`) }))
  const files = nodeSkillFiles(root)
  return {
    async attach(mcp) {
      ;(await loaded()).attach(mcp)
    },
    async file(path) {
      const uri = `${SCHEME}${path}`
      const published = (await loaded()).entries.some(
        (skill) => skill.resources !== 'dynamic' && skill.resources.some((r) => r.uri === uri),
      )
      // Only a path the catalog lists reaches the disk, so no `..` or hidden file does; decoded as the catalog encoded it.
      return published ? files.read(path.split('/').map(decodeURIComponent).join('/')) : null
    },
  }
}
