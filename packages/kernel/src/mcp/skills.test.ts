import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SKILLS_DIR } from '@picreation/agent/skills'
import { describe, expect, it } from 'vitest'
import { skillsIn } from './skills'
import { agent, modern, testServer } from './testing'

/** The files of the picreation skill as it ships, by their paths under the skills' folder. */
async function shipped(): Promise<Map<string, Buffer>> {
  const files = await readdir(join(SKILLS_DIR, 'picreation'), { recursive: true, withFileTypes: true })
  const paths = files.filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name).slice(SKILLS_DIR.length + 1))
  return new Map(await Promise.all(paths.map(async (path) => [path, await readFile(join(SKILLS_DIR, path))] as const)))
}

describe('the skills offered over MCP', () => {
  it('lists the picreation skill with its frontmatter, and each file’s digest and size as its bytes are', async () => {
    const warnings: string[] = []
    const mcp = testServer({ skills: skillsIn(SKILLS_DIR, (message) => warnings.push(message)) })
    const { body } = await modern(mcp, agent(['view']), 'skills/list')
    const [skill] = body.result?.['skills'] as [
      { uri: string; frontmatter: { name: string }; resources: { uri: string; digest: string; size: number }[] },
    ]
    const files = [...(await shipped())].map(([path, bytes]) => ({
      uri: `skill://${path}`,
      digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
      size: bytes.length,
    }))
    expect([skill.uri, skill.frontmatter.name, warnings]).toEqual(['skill://picreation/SKILL.md', 'picreation', []])
    expect(skill.resources).toEqual(expect.arrayContaining(files.map((f) => expect.objectContaining(f) as unknown)))
    expect(skill.resources).toHaveLength(files.length)
  })

  it('reads SKILL.md over MCP and as a file, the same bytes', async () => {
    const skills = skillsIn(SKILLS_DIR, () => undefined)
    const uri = 'skill://picreation/SKILL.md'
    const { body } = await modern(testServer({ skills }), agent(['view']), 'resources/read', { uri })
    const [read] = body.result?.['contents'] as [{ uri: string; text: string }]
    const bytes = (await shipped()).get('picreation/SKILL.md')
    expect([read.uri, read.text]).toEqual([uri, bytes?.toString('utf8')])
    expect(Buffer.from((await skills.file('picreation/SKILL.md')) ?? []).equals(bytes ?? Buffer.alloc(1))).toBe(true)
  })

  it.each([
    '../package.json',
    'picreation/../../package.json',
    'picreation/./SKILL.md',
    '%2e%2e/package.json',
    '/picreation/SKILL.md',
    'picreation',
    'picreation/references',
    'picreation/SKILL.md/',
    '',
  ])('serves no file at %j, which no skill publishes', async (path) => {
    expect(await skillsIn(SKILLS_DIR, () => undefined).file(path)).toBeNull()
  })
})
