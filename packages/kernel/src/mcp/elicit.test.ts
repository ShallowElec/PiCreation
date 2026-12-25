import { describe, expect, it } from 'vitest'
import type { AskAnswer, AskField, PendingAsk } from '../shared/ask'
import { answerOf, formOf, takesForms } from './elicit'

const ask = (over: Partial<PendingAsk> = {}): PendingAsk => ({
  id: 'q1',
  at: 0,
  expiresAt: 1000,
  title: '外部 Agent 想生成「灯塔」',
  accept: '允许生成',
  danger: true,
  origin: { kind: 'external', label: '外部 Agent' },
  ...over,
})

describe('formOf', () => {
  it.each<[string, AskField, object, boolean]>([
    ['text', { type: 'text', title: '名字', default: '灯塔' }, { type: 'string', title: '名字', default: '灯塔' }, false],
    ['text with no default', { type: 'text', title: '名字' }, { type: 'string', title: '名字' }, true],
    [
      'whole number',
      { type: 'number', title: '张数', min: 1, max: 4, integer: true },
      { type: 'integer', title: '张数', minimum: 1, maximum: 4 },
      true,
    ],
    ['number', { type: 'number', title: '上限', default: 0.5 }, { type: 'number', title: '上限', default: 0.5 }, false],
    [
      'boolean',
      { type: 'boolean', title: '高清', description: '更慢', default: false },
      { type: 'boolean', title: '高清', description: '更慢', default: false },
      false,
    ],
    [
      'choice',
      { type: 'choice', title: '尺寸', options: [{ value: 'sq', title: '方形' }] },
      { type: 'string', title: '尺寸', oneOf: [{ const: 'sq', title: '方形' }] },
      true,
    ],
  ])('asks for a %s field as its JSON Schema primitive, required unless it has a default', (_, field, schema, required) => {
    const form = formOf(ask({ fields: { x: field } }))
    expect(form?.requestedSchema).toEqual({ type: 'object', properties: { x: schema }, ...(required ? { required: ['x'] } : {}) })
  })

  it('sends no form for a question with a secret field, which stays with the pages', () => {
    expect(formOf(ask({ fields: { name: { type: 'text', title: '名字' }, key: { type: 'secret', title: 'API 密钥' } } }))).toBeNull()
  })

  it('puts the title, message and details in the message, as plain lines', () => {
    const cny = (amount: number) => [{ amount, currency: 'CNY' }]
    const form = formOf(
      ask({
        message: '预计花费 ¥2.00。',
        details: [
          {
            type: 'costs',
            rows: [
              { label: '待确认', cost: [], unpriced: true },
              { label: '这次生成', cost: cny(2) },
            ],
            total: cny(3),
          },
          { type: 'steps', steps: [{ text: '生成灯塔', effect: 'run', cost: cny(2) }] },
          { type: 'link', label: '文档', url: 'https://example.com/docs' },
        ],
      }),
    )
    expect(form?.message.split('\n')).toEqual([
      '外部 Agent 想生成「灯塔」',
      '预计花费 ¥2.00。',
      '待确认：价格未知',
      '这次生成：¥2.00',
      '合计：¥3.00 + 价格未知',
      '· 生成灯塔（¥2.00）',
      '文档：https://example.com/docs',
      '接受即「允许生成」。',
    ])
  })
})

describe('answerOf', () => {
  const fields: Record<string, AskField> = {
    count: { type: 'number', title: '张数', min: 1, max: 4 },
    hd: { type: 'boolean', title: '高清', default: false },
  }
  it.each<[string, Parameters<typeof answerOf>[0], AskAnswer]>([
    [
      'an accepted form, defaults filled in',
      { kind: 'elicit', action: 'accept', content: { count: 2 } },
      { action: 'accept', values: { count: 2, hd: false } },
    ],
    ['accepted values that do not fit', { kind: 'elicit', action: 'accept', content: { count: 9 } }, { action: 'cancel' }],
    ['an accepted form missing a required value', { kind: 'elicit', action: 'accept' }, { action: 'cancel' }],
    ['a declined form', { kind: 'elicit', action: 'decline' }, { action: 'decline' }],
    ['a dismissed form', { kind: 'elicit', action: 'cancel' }, { action: 'cancel' }],
  ])('answers %s as the person meant it, yes only to values that fit', (_, response, answer) => {
    expect(answerOf(response, fields)).toEqual(answer)
  })
})

describe('takesForms', () => {
  it.each<[string, object | undefined, boolean]>([
    ['no capabilities', undefined, false],
    ['no elicitation', { sampling: {} }, false],
    ['a bare elicitation', { elicitation: {} }, true],
    ['forms', { elicitation: { form: {} } }, true],
    ['links only', { elicitation: { url: {} } }, false],
  ])('knows a client with %s takes forms or not', (_, capabilities, takes) => {
    expect(takesForms(capabilities)).toBe(takes)
  })
})
