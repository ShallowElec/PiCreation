import { z } from 'zod'
import type { skillsIn } from '../mcp/skills'
import { KernelError } from '../shared/rpc'
import type { ToolDef } from './registry'

const input = z.strictObject({ name: z.string().min(1).max(64).optional() })

export function readSkill(skills: Pick<ReturnType<typeof skillsIn>, 'pages' | 'file'>): ToolDef<z.infer<typeof input>> {
  return {
    name: 'read_skill',
    title: '查阅创作指南',
    description: 'List creative skills and PiCreation references with no arguments. Pass an exact name to read one.',
    effect: 'read',
    input,
    source: 'builtin',
    audience: ['builtin'],
    does: [],
    async run({ name }) {
      const pages = await skills.pages()
      if (name === undefined) return { text: pages.map((p) => `${p.name}: ${p.description}`).join('\n') }
      const page = pages.find((p) => p.name === name)
      const bytes = page && (await skills.file(page.path))
      if (!bytes) throw new KernelError('not-found', 'No such skill. Call read_skill without arguments to list names.')
      // MCP clients read the original file, including the instructions for tools only they have.
      const text = new TextDecoder().decode(bytes).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
      return {
        text: text
          .split(/(?=^## )/m)
          .filter((section) => !section.startsWith('## External agents only'))
          .join('')
          .trim(),
      }
    },
  }
}
