import { describe, expect, it } from 'vitest'
import { fieldSchema } from './fields'

const choice = [{ value: 'auto', title: '自动' }]

describe('fieldSchema', () => {
  it.each([
    [{ type: 'text', default: '127.0.0.1' }, { options: choice }],
    [{ type: 'secret' }, { default: 'sk-1' }],
    [{ type: 'number', min: 1, max: 150, step: 1, integer: true, default: 30 }, { options: choice }],
    [{ type: 'boolean', default: true }, { min: 0 }],
    [{ type: 'choice', options: choice, default: 'auto' }, { integer: true }],
    [{ type: 'file', default: '/opt/moss-server' }, { step: 1 }],
    [{ type: 'folders', default: ['/models'] }, { options: choice }],
  ])('each field type accepts its own options and refuses another type’s: %o', (own, foreign) => {
    const field = { title: '字段', description: '说明', ...own }
    expect(fieldSchema.safeParse(field).success).toBe(true)
    expect(fieldSchema.safeParse({ ...field, ...foreign }).success).toBe(false)
  })
})
