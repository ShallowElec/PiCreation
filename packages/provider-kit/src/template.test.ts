import { describe, expect, it } from 'vitest'
import { render, TABLES } from './template'

describe('render', () => {
  const tables = { [TABLES]: { kinds: { LORA: 'lora' } } }

  it.each<[string, Record<string, unknown>, unknown]>([
    ['{{a|string}}', { a: 3 }, '3'],
    ['{{a|uri}}', { a: 'a b/c' }, 'a%20b%2Fc'],
    ['{{a|segments}}', { a: 'dir/a b#1.safetensors' }, 'dir/a%20b%231.safetensors'],
    ['{{a|lower}}', { a: 'SDXL' }, 'sdxl'],
    ['{{a|trim}}', { a: ' word, , ' }, 'word'],
    ['{{a|number}}', { a: '12' }, 12],
    ['{{a|number}}', { a: 'twelve' }, undefined],
    ['{{a|first}}', { a: ['x', 'y'] }, 'x'],
    ['{{a|default:b}}', { b: 'z' }, 'z'],
    ['{{a|default:b}}', { a: 'y', b: 'z' }, 'y'],
    ['/api{{a|prefix:/revision/}}', { a: 'main' }, '/api/revision/main'],
    ['/api{{a|prefix:/revision/}}', {}, '/api'],
    ['{{a|table:kinds}}', { a: 'LORA', ...tables }, 'lora'],
    ['{{a|table:kinds}}', { a: 'Checkpoint', ...tables }, undefined],
    ['{{a|table:kinds}}', { a: 'constructor', ...tables }, undefined],
    ['{{ a | first | lower }}', { a: ['SDXL'] }, 'sdxl'],
    ['/{{a|uri}}', {}, undefined],
  ])('applies each filter: %s with %j is %j', async (template, variables, expected) => {
    expect(await render(template, variables)).toBe(expected)
  })

  it('fails on a filter it does not know, naming it', async () => {
    await expect(render('{{a|upper}}', { a: 'x' })).rejects.toThrow('unknown template filter upper')
  })
})
