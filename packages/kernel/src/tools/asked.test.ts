import { expect, it } from 'vitest'
import { z } from 'zod'
import { callDigest, givenBy } from './asked'

const document = { nodes: {}, edges: {}, order: [] } as unknown as Parameters<typeof givenBy>[2]
const json = (schema: z.ZodType) => z.toJSONSchema(schema) as Parameters<typeof givenBy>[0]
const FREE = json(z.object({ headers: z.record(z.string(), z.unknown()), args: z.array(z.string()).optional() }))
const gives = (args: unknown, schema = FREE) => givenBy(schema, args, document).map(({ title, value }) => [title, value])

it.each<[string, unknown, string[][]]>([
  ['hides a free field that is a secret by its own name', { apiKey: 'sesame' }, [['apiKey', '••••']]],
  [
    'shows a value beside one that names a secret',
    { name: 'api_key', value: 'rm -rf' },
    [
      ['name', 'api_key'],
      ['value', 'rm -rf'],
    ],
  ],
  [
    'shows the one field beside one that names a secret',
    { a: 'password', note: '全部删除' },
    [
      ['a', 'password'],
      ['note', '全部删除'],
    ],
  ],
  ['shows a number, which is no secret', { token: 5 }, [['token', '5']]],
])('%s', (_, headers, shown) => {
  expect(gives({ headers })).toEqual(shown)
})

it.each<[string, z.ZodType, unknown, string]>([
  ['hides a declared text that is a secret by its own name', z.object({ passphrase: z.string() }), 'sesame', '••••'],
  ['hides a list of them', z.object({ apiKeys: z.array(z.string()) }), ['sesame', 'mustard'], '••••'],
  ['shows one of the values its tool sets', z.object({ token: z.enum(['short', 'long']) }), 'long', 'long'],
])('%s', (_, schema, value, shown) => {
  const [key] = Object.keys((schema as z.ZodObject).shape)
  expect(gives({ [key!]: value }, json(schema))).toEqual([[key, shown]])
})

it('shows what follows a flag that names a secret', () => {
  expect(gives({ headers: {}, args: ['--api-key', 'rm -rf'] })).toEqual([['args', '--api-key、rm -rf']])
})

it('tells of every card of a call, however many, and says what it leaves out of each', () => {
  const card = Object.fromEntries(Array.from({ length: 26 }, (_, n) => [`f${n}`, n]))
  const schema = json(z.object({ cards: z.array(z.record(z.string(), z.number())) }))
  const told = gives({ cards: [card, card, { last: 1 }] }, schema)
  expect(told.filter(([title]) => title === '另外')).toEqual([
    ['另外', '还有 2 项没有列出'],
    ['另外', '还有 2 项没有列出'],
  ])
  expect(told.at(-1)).toEqual(['last', '1'])
})

it('is another call with another hidden value, and the same with the same', () => {
  const of = (apiKey: string) => callDigest({ name: 'send' }, FREE, { headers: { apiKey } }, [])
  expect(of('sesame')).toBe(of('sesame'))
  expect(of('sesame')).not.toBe(of('mustard'))
})
