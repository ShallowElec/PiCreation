import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { SKILLS_DIR } from '@picreation/agent/skills'
import { describe, expect, it } from 'vitest'
import { extract } from '../extract'
import { skillsIn } from './skills'
import { agent, modern, testServer } from './testing'

const NAMES = ['picreation', 'picreation-scene-draft', 'picreation-shot-list', 'picreation-continuity'] as const

/** The files in folder `name` of `root`, one skill as it ships unless told otherwise, by their paths under `root`. */
async function shipped(name: string, root = SKILLS_DIR): Promise<Map<string, Buffer>> {
  const files = await readdir(join(root, name), { recursive: true, withFileTypes: true })
  const paths = files.filter((f) => f.isFile()).map((f) => relative(root, join(f.parentPath, f.name)).split(sep).join('/'))
  return new Map(await Promise.all(paths.map(async (path) => [path, await readFile(join(root, path))] as const)))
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

  it('gives a skill as a zip that unpacks to its whole folder, the files its SKILL.md links to among them', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'picreation-skills-'))
    try {
      const zip = await skillsIn(SKILLS_DIR, () => undefined).file('picreation.zip')
      await writeFile(join(dir, 'picreation.zip'), zip ?? '')
      await extract(join(dir, 'picreation.zip'), join(dir, 'out'))
      const unpacked = await shipped('.', join(dir, 'out'))
      expect(unpacked).toEqual(await shipped('picreation'))
      expect([...unpacked.keys()]).toEqual(expect.arrayContaining(['picreation/references/domain.md', 'picreation/references/tools.md']))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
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
    'references.zip',
    '.zip',
    '',
  ])('serves no file at %j, which no skill publishes', async (path) => {
    expect(await skillsIn(SKILLS_DIR, () => undefined).file(path)).toBeNull()
  })
})
