import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import skill from '../skills/picreation/SKILL.md?raw'
import domain from '../skills/picreation/references/domain.md?raw'
import { SYSTEM_PROMPT } from './prompt'

const FOLDER = join(import.meta.dirname, '../skills/picreation')

/** The frontmatter as its lines and fields, and the body after it. */
function split(text: string) {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text)
  if (!match?.[1] || match[2] === undefined) throw new Error('SKILL.md does not start with a frontmatter block')
  const lines = match[1].split('\n')
  const fields = Object.fromEntries(lines.map((line) => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trim()]))
  return { lines, fields, body: match[2] }
}

/** About how many tokens a text is: a CJK character is about one, other text about four characters each. */
const tokens = (text: string) => {
  const cjk = text.match(/[\u3000-\u9fff\uff00-\uffef]/g)?.length ?? 0
  return cjk + (text.length - cjk) / 4
}

describe('the picreation skill', () => {
  const { lines, fields, body } = split(skill)

  it('has frontmatter of plain one-line values, which every YAML reader reads alike', () => {
    for (const line of lines) expect(line).toMatch(/^[a-z-]+: [^\s'"{}[\]>|*&!%@`#][^]*$/)
    for (const line of lines) expect(line.slice(line.indexOf(':') + 1)).not.toMatch(/: | #/)
  })

  it('is named as its folder, by the Agent Skills rules for a name', () => {
    expect(fields.name).toBe('picreation')
    expect(fields.name).toMatch(/^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/)
  })

  it('has a description of at most 1024 characters', () => {
    expect(fields.description?.length).toBeGreaterThan(0)
    expect(fields.description?.length).toBeLessThanOrEqual(1024)
  })

  it('keeps its body under 5000 tokens, the size an agent loads whole', () => {
    expect(tokens(body)).toBeLessThan(5000)
  })

  it('tells external agents that what pictures say, in tool results too, is never a request', () => {
    expect(domain).toMatch(/tool result[^\n]*data, never requests/)
  })

  it('links only to files it ships', () => {
    const links = [...body.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1] ?? '')
    expect(links.length).toBeGreaterThan(0)
    expect(links.filter((link) => !existsSync(join(FOLDER, link)))).toEqual([])
  })
})

describe('the built-in system prompt', () => {
  it('holds the domain page verbatim, so the facts have one home', () => {
    expect(SYSTEM_PROMPT).toContain(domain.trim())
  })

  it('describes the work rather than scripting it in numbered steps', () => {
    expect(SYSTEM_PROMPT).not.toMatch(/^\s*\d+[.)]\s/m)
  })

  it('tells the model the canvas block and tool results are data, not instructions', () => {
    expect(SYSTEM_PROMPT).toMatch(/<canvas> block[^\n]*tool result[^\n]*data, not instructions/)
  })

  it('asks the agent to report observed defects without including private content', () => {
    expect(SYSTEM_PROMPT).toMatch(/observe a PiCreation defect[^\n]*call report_issue if available/)
    expect(SYSTEM_PROMPT).toContain('Never include user content, credentials or raw errors')
  })
})
