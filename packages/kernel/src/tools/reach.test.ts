import { expect, it } from 'vitest'
import { SERVER_WORKER_CALLS } from '../shared/calls/machines'
import { builtinTools } from '../fixtures/builtinTools'
import { ASKED_KEYWORD } from './asked'
import { actions as byId, personOnly } from './actionIndex'
import { checkReach } from './general'
import { pageInputs } from './pageActions'
import { isRead } from './readApp'

const actions = [...byId().values()]
const tools = builtinTools()

it.each(['builtin', 'mcp'] as const)('reaches every action for %s except the decisions left to a person', (audience) => {
  const done = new Set(tools.list(audience).flatMap((tool) => tool.does ?? []))
  const expected = actions.filter(({ id }) => !Object.hasOwn(personOnly, id))
  expect([...done].filter((id) => !byId().has(id))).toEqual([])
  expect(expected.filter(({ id }) => !done.has(id))).toEqual([])
  expect(Object.entries(personOnly).filter(([id, reason]) => !reason || !byId().has(id) || done.has(id))).toEqual([])
  expect(expected.filter(({ source, id }) => (source === 'page' || source === 'shell') && !pageInputs[id])).toEqual([])
  const read = new Set(tools.get('read_app')!.does)
  expect(expected.filter(isRead).filter(({ id }) => !read.has(id))).toEqual([])
})

it('keeps every scoped action out of reach of a token lacking all of its required scopes', () => {
  const principal = { name: 'Codex', id: 'c', kind: 'agent' as const, createdAt: 1, expiresAt: null, scopes: [] }
  for (const action of actions) expect(() => checkReach(action, { principal })).toThrow(/needs/)
})

it("has the owner's page reach every action of the worker's, and no other call of it be one", () => {
  const worker = actions.filter((a) => a.source === 'worker').map((a) => a.id)
  expect(worker.filter((id) => !(SERVER_WORKER_CALLS as readonly string[]).includes(id))).toEqual([])
})

it('keeps learning private and leaves external agents to read web pages themselves and use MCP resources for skills', () => {
  const theirs = new Set(tools.list('mcp'))
  const without = tools.list('builtin').filter((tool) => !theirs.has(tool))
  expect(without.map((tool) => tool.name)).toEqual(['learn', 'read_docs', 'read_skill'])
})

it('has every field of a tool that does anything named in the app’s language, for the question about it', () => {
  type Sub = { properties?: Record<string, Sub>; [ASKED_KEYWORD]?: { count?: string }; [key: string]: unknown }
  const unnamed = (sub: unknown, at: string): string[] => {
    if (Array.isArray(sub)) return sub.flatMap((s) => unnamed(s, at))
    if (typeof sub !== 'object' || sub === null) return []
    const { properties = {}, ...rest } = sub as Sub
    // A named field shown as a count or a masked value never shows its children.
    if (rest[ASKED_KEYWORD] && (rest[ASKED_KEYWORD].count || rest.writeOnly === true)) return []
    return [
      ...Object.entries(properties).flatMap(([key, field]) => [
        // A record's fields are the app's or a plugin's own, which `words` calls by their names.
        ...(JSON.stringify(field).includes(ASKED_KEYWORD) || ('propertyNames' in field && 'additionalProperties' in field)
          ? []
          : [`${at}.${key}`]),
        ...unnamed(field, `${at}.${key}`),
      ]),
      ...Object.values(rest).flatMap((s) => unnamed(s, at)),
    ]
  }
  const doing = [...new Set([...tools.list('builtin'), ...tools.list('mcp')])].filter(
    ({ name, effect }) => effect !== 'read' || ['read_docs', 'find_model_on_site'].includes(name),
  )
  expect(doing.length).toBeGreaterThan(10)
  expect(doing.flatMap((def) => unnamed(tools.marked(def), def.name))).toEqual([])
})
