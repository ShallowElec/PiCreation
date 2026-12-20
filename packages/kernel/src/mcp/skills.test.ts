import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { SKILLS_DIR } from '@picreation/agent/skills'
import { describe, expect, it } from 'vitest'
import { skillsIn } from './skills'
import { agent, modern, testServer } from './testing'

const NAMES = ['picreation', 'picreation-scene-draft', 'picreation-shot-list', 'picreation-continuity'] as const

/** The files of one skill as it ships, by their paths under the skills' folder. */
async function shipped(name: string): Promise<Map<string, Buffer>> {
  const files = await readdir(join(SKILLS_DIR, name), { recursive: true, withFileTypes: true })
  const paths = files.filter((f) => f.isFile()).map((f) => relative(SKILLS_DIR, join(f.parentPath, f.name)).split(sep).join('/'))
  return new Map(await Promise.all(paths.map(async (path) => [path, await readFile(join(SKILLS_DIR, path))] as const)))
}

describe('the skills offered over MCP', () => {
  it('lists every shipped skill with its frontmatter, and each file’s digest and size as its bytes are', async () => {
    const warnings: string[] = []
    const mcp = testServer({ skills: skillsIn(SKILLS_DIR, (message) => warnings.push(message)) })
    const { body } = await modern(mcp, agent(['view']), 'skills/list')
    const skills = body.result?.['skills'] as {
      uri: string
      frontmatter: { name: string }
      resources: { uri: string; digest: string; size: number }[]
    }[]
    expect(warnings).toEqual([])
    expect(skills.map((skill) => skill.frontmatter.name).sort()).toEqual([...NAMES].sort())
    for (const skill of skills) {
      const name = skill.frontmatter.name
      const files = [...(await shipped(name))].map(([path, bytes]) => ({
        uri: `skill://${path}`,
        digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
        size: bytes.length,
      }))
      expect(skill.uri).toBe(`skill://${name}/SKILL.md`)
      expect(skill.resources).toEqual(expect.arrayContaining(files.map((file) => expect.objectContaining(file) as unknown)))
      expect(skill.resources).toHaveLength(files.length)
    }
  })

  it.each(NAMES)('serves the same %s entry over MCP and as a file', async (name) => {
    const skills = skillsIn(SKILLS_DIR, () => undefined)
    const path = `${name}/SKILL.md`
    const uri = `skill://${path}`
    const { body } = await modern(testServer({ skills }), agent(['view']), 'resources/read', { uri })
    const bytes = await readFile(join(SKILLS_DIR, path))
    expect(body.result?.['contents']).toEqual([expect.objectContaining({ uri, text: bytes.toString('utf8') })])
    expect(Buffer.from((await skills.file(path)) ?? [])).toEqual(bytes)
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
