import type { Risk } from '@picreation/core'
import { expect, it } from 'vitest'
import { z } from 'zod'
import { fieldRisks, risks, risksBy } from './actions'
import { type AgentMode, catalogue, gate, risksOf } from './catalogue'

const actions = catalogue({})
const action = (id: string) => actions.find((a) => a.id === id)!

const NONE: Risk[] = []

// For each mode, in turn: 全部审核, 自动, 全部放行.
it.each([
  ['looks', { undo: 'look', risks: NONE, own: false }, 'do', 'do', 'do'],
  ['looks by sending something out', { undo: 'look', risks: ['send'], own: false }, 'plan', 'ask', 'do'],
  ['changes something undo takes back', { undo: 'step', risks: NONE, own: false }, 'plan', 'do', 'do'],
  ['spends', { undo: 'none', risks: ['money'], own: false }, 'plan', 'ask', 'do'],
  ['deletes for good', { undo: 'none', risks: ['purge'], own: false }, 'plan', 'ask', 'do'],
  ['overwrites', { undo: 'none', risks: ['overwrite'], own: false }, 'plan', 'ask', 'do'],
  ['installs code', { undo: 'none', risks: ['code'], own: false }, 'plan', 'ask', 'do'],
  ['lets others in', { undo: 'none', risks: ['expose'], own: false }, 'plan', 'ask', 'do'],
  ['touches keys', { undo: 'none', risks: ['rights'], own: false }, 'plan', 'ask', 'do'],
  ['interrupts the person', { undo: 'none', risks: ['interrupt'], own: false }, 'plan', 'ask', 'do'],
  ['interrupts itself', { undo: 'none', risks: ['interrupt'], own: true }, 'plan', 'do', 'do'],
  ['interrupts itself at a cost', { undo: 'none', risks: ['interrupt', 'money'], own: true }, 'plan', 'ask', 'do'],
] as const)('an action that %s goes as its mode has it', (_, about, ...expected) => {
  expect((['review', 'auto', 'bypass'] satisfies AgentMode[]).map((mode) => gate(mode, about))).toEqual(expected)
})

it.each([
  ['savePreferences', [{ wheel: 'pan' }], []],
  ['savePreferences', [{ autoUpdate: true }], ['code']],
  ['savePreferences', [{ autoUpdate: false }], []],
  ['savePreferences', [{ wheel: 'pan', budget: null }], ['rights']],
  ['savePreferences', [{ agent: { effort: 'low' } }], []],
  ['savePreferences', [{ agent: { turnCap: { amount: 5, currency: 'USD' } } }], ['rights']],
  ['savePreferences', [{ taskModels: { segment: null } }], ['money', 'rights']],
  ['enablePlugin', ['acme.plugin', true], ['code']],
  ['enablePlugin', ['acme.plugin', false], ['interrupt']],
  ['remote.set', [{ enabled: true }], ['expose']],
  ['libraryCall', ['remove', ['flux'], 'comfyui'], ['purge']],
])('%s with %j risks %j', (id, args, expected) => {
  expect(risksOf(action(id), args)).toEqual(expected)
})

it('takes a value and a field that say nothing for all the risks there are', () => {
  const args = z.tuple([z.object({ said: z.boolean().meta(risksBy({ true: ['code'] })), quiet: z.string().optional() })])
  const entry = { args: z.toJSONSchema(args), risks: [], byField: true as const }
  expect(risksOf(entry, [{ said: true }])).toEqual(['code'])
  expect(risksOf(entry, [{ said: false }])).toHaveLength(8)
  expect(risksOf(entry, [{ said: true, quiet: '' }])).toHaveLength(8)
  expect(fieldRisks(entry.args)).toEqual({ risks: ['code'], unsaid: ['[0].quiet'] })
  expect(fieldRisks(z.toJSONSchema(z.object({ a: z.string().meta(risks()) })))).toEqual({ risks: [], unsaid: [] })
})

it('has every argument of an action whose fields differ say what it risks', () => {
  const byField = actions.filter((a) => a.byField)
  expect(byField.length).toBeGreaterThan(0)
  expect(byField.flatMap((a) => fieldRisks(a.args!).unsaid.map((path) => a.id + path))).toEqual([])
})

it('gives an action the keys, the menus and the names of the other ways to it', () => {
  expect(action('undo')).toMatchObject({ title: '撤销', at: 'canvas', keys: ['Mod+Z'], menus: ['star.row'], scope: 'edit' })
  expect(action('run').synonyms).toContain('生成所选图片')
})
