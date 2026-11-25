import { describe, expect, it } from 'vitest'
import { validateAnswer, type AskField } from './ask'

const fields: Record<string, AskField> = {
  key: { type: 'secret', title: '密钥' },
  region: { type: 'choice', title: '地区', options: [{ value: 'cn', title: '中国' }], default: 'cn' },
  count: { type: 'number', title: '张数', min: 1, max: 4, integer: true },
  hd: { type: 'boolean', title: '高清', default: false },
}

describe('validateAnswer', () => {
  it.each([
    [
      'takes values that fit and fills in defaults',
      { key: 'k', count: 2 },
      { ok: true, values: { key: 'k', region: 'cn', count: 2, hd: false } },
    ],
    ['refuses a field left out that has no default', { count: 2 }, { ok: false, error: '「密钥」还没有填' }],
    [
      'refuses a value for a field the question does not have',
      { key: 'k', count: 2, admin: true },
      { ok: false, error: '没有「admin」这一项' },
    ],
    ['refuses text where a number goes', { key: 'k', count: '2' }, { ok: false, error: '「张数」要填数字' }],
    ['refuses a number below the minimum', { key: 'k', count: 0 }, { ok: false, error: '「张数」不能小于 1' }],
    ['refuses a fraction where a whole number goes', { key: 'k', count: 1.5 }, { ok: false, error: '「张数」要填整数' }],
    ['refuses a choice that is not an option', { key: 'k', count: 2, region: 'us' }, { ok: false, error: '「地区」要从选项里选一个' }],
    ['refuses a number where yes or no goes', { key: 'k', count: 2, hd: 1 }, { ok: false, error: '「高清」要选是或否' }],
    ['refuses a number where text goes', { key: 7, count: 2 }, { ok: false, error: '「密钥」要填文字' }],
  ])('%s', (_, values, result) => {
    expect(validateAnswer(fields, values)).toEqual(result)
  })
})
