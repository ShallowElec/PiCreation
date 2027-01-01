/**
 * The skills the app ships to agents (packages/agent/skills), over MCP's Skills extension, `skills/list` and
 * `skill://<skill>/<file>` read as resources, and as plain files for `GET /skills/<skill>/<file>`, or the whole folder
 * for `GET /skills/<skill>.zip`, for an agent whose client installs skills as files rather than read them over MCP. All
 * serve exactly the files the catalog publishes.
 */
import type { McpServer } from '@modelcontextprotocol/server'
import type { SkillCatalog } from '@modelcontextprotocol/server/ext/skills'
import { loadSkills, nodeSkillFiles } from '@modelcontextprotocol/server/ext/skills/node'
import { ZipWriter } from '../zip'

const SCHEME = 'skill://'

export interface Skills {
  /** Serves the skills on `mcp`, before it answers its request. */
  attach(mcp: McpServer): Promise<void>
  /**
   * The bytes of the file at `path` under the skills' folder, such as `picreation/SKILL.md`, percent-encoded as in an
   * address, or of `picreation.zip`, all that skill's files in its folder; null for what no skill publishes.
   */
  file(path: string): Promise<Uint8Array | null>
}

interface SkillPage {
  name: string
  description: string
  path: string
}

const REFERENCES: SkillPage[] = [
  { name: 'domain', description: 'Canvas edits, film, compute and approvals in PiCreation.', path: 'picreation/references/domain.md' },
  { name: 'tools', description: 'Which PiCreation tools fit a task, with examples.', path: 'picreation/references/tools.md' },
  {
    name: 'talk',
    description: 'Answering the person: results, comparisons, failures, disagreement.',
    path: 'picreation/references/talk.md',
  },
  { name: 'prompts', description: 'Writing prompts for pictures, edits and video.', path: 'picreation/references/prompts.md' },
]

/** The built-in agent shares the creative skills, but needs only the references from the MCP client guide. */
function pagesOf({ entries }: SkillCatalog): SkillPage[] {
  return entries.flatMap(({ frontmatter: { name, description }, uri, resources }) => {
    if (resources === 'dynamic') return []
    if (name === 'picreation') return REFERENCES.filter(({ path }) => resources.some((r) => r.uri === SCHEME + path))
    return [{ name, description, path: uri.slice(SCHEME.length) }]
  })
}

/** The skills in the folders under `root`; `warn` hears a file the catalog leaves out and why. */
export function skillsIn(root: string, warn: (message: string) => void): Skills & { pages(): Promise<readonly SkillPage[]> } {
  let catalog: Promise<SkillCatalog> | undefined
  let pages: Promise<SkillPage[]> | undefined
  // Read on first use, so a kernel no agent talks to never reads them, and then kept: the files only change with the app.
  const loaded = () => (catalog ??= loadSkills(root, { onWarning: ({ path, message }) => warn(`MCP skills: ${path}: ${message}`) }))
  const files = nodeSkillFiles(root)
  return {
    pages: () => (pages ??= loaded().then(pagesOf)),
    async attach(mcp) {
      ;(await loaded()).attach(mcp)
    },
    async file(path) {
      // Only a path the catalog lists reaches the disk, so no `..` or hidden file does; decoded as the catalog encoded it.
      const published = (await loaded()).entries.flatMap((skill) =>
        skill.resources === 'dynamic' ? [] : skill.resources.map((r) => r.uri.slice(SCHEME.length)),
      )
      const decoded = (listed: string) => listed.split('/').map(decodeURIComponent).join('/')
      if (published.includes(path)) return files.read(decoded(path))
      const folder = published.filter((listed) => path === `${listed.split('/')[0]}.zip`).map(decoded)
      if (folder.length === 0) return null
      const pieces: Uint8Array[] = []
      const zip = new ZipWriter((piece) => Promise.resolve(void pieces.push(piece)))
      for (const file of folder) await zip.add(file, await files.read(file), true)
      await zip.finish()
      return Buffer.concat(pieces)
    },
  }
}
