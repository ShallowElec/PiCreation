import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { mirrorsFileSchema, urlTemplate } from './mirrors'

const rule = {
  from: 'https://huggingface.co/{path*}',
  to: 'https://hf-mirror.com/{path*}',
  example: { from: 'https://huggingface.co/a/b/resolve/main/x.bin', to: 'https://hf-mirror.com/a/b/resolve/main/x.bin' },
}
const file = (mirror: object, upstream: object = {}) => ({
  schemaVersion: 1,
  upstreams: [{ id: 'huggingface', name: 'Hugging Face', match: ['https://huggingface.co/{path*}'], ...upstream }],
  mirrors: [{ id: 'hf-mirror', name: 'hf-mirror', upstream: 'huggingface', rewrite: [rule], ...mirror }],
})

describe('mirrorsFileSchema', () => {
  it('accepts a rule whose example rewrites as stated, and fills in the defaults', () => {
    expect(mirrorsFileSchema.parse(file({})).mirrors[0]).toMatchObject({ exact: true, partial: false, index: true })
  })

  it('accepts an endpoint on the host the mirror rewrites to', () => {
    expect(mirrorsFileSchema.parse(file({ env: { HF_ENDPOINT: 'https://hf-mirror.com' } })).mirrors[0]?.env).toEqual({
      HF_ENDPOINT: 'https://hf-mirror.com',
    })
  })

  it.each([
    [
      'an example that rewrites elsewhere',
      file({ rewrite: [{ ...rule, example: { ...rule.example, to: 'https://hf-mirror.com/x' } }] }),
      'rule https://huggingface.co/{path*}: example',
    ],
    [
      'an example the rule does not match',
      file({ rewrite: [{ ...rule, example: { ...rule.example, from: 'https://github.com/a' } }] }),
      'does not match it',
    ],
    [
      'an http target',
      file({ rewrite: [{ ...rule, to: 'http://hf-mirror.com/{path*}' }] }),
      'http://hf-mirror.com/{path*} must start with https://',
    ],
    [
      'a target name the source does not bind',
      file({ rewrite: [{ ...rule, to: 'https://hf-mirror.com/{rev}/{path*}' }] }),
      'uses rev, which https://huggingface.co/{path*} does not bind',
    ],
    [
      'a wildcard host',
      file({}, { match: ['https://{host}.huggingface.co/{path*}'] }),
      'https://{host}.huggingface.co/{path*} must start with https:// and a literal host',
    ],
    [
      'a host the rest of the URL can extend',
      file({}, { match: ['https://huggingface.co{path*}'] }),
      'https://huggingface.co{path*} must start with',
    ],
    ['a rest before the end of a pattern', file({}, { match: ['https://huggingface.co/{path*}/x'] }), 'has a {name*} before its end'],
    ['a stray brace', file({}, { match: ['https://huggingface.co/{path'] }), 'has a brace'],
    ['adjacent variables', file({}, { match: ['https://huggingface.co/{a}{b}'] }), 'has two variables in one path segment'],
    [
      'two variables in one segment',
      file({}, { match: ['https://huggingface.co/{a}-{b}/{path*}'] }),
      'has two variables in one path segment',
    ],
    ['a variable that is not an endpoint', file({ env: { LD_PRELOAD: 'https://hf-mirror.com/x.so' } }), 'LD_PRELOAD'],
    ['an http endpoint', file({ env: { HF_ENDPOINT: 'http://hf-mirror.com' } }), 'HF_ENDPOINT http://hf-mirror.com is not an https URL'],
    [
      'an endpoint on a host the mirror does not rewrite to',
      file({ env: { HF_ENDPOINT: 'https://hf-mirror.com.evil.com' } }),
      'on a host this mirror rewrites to',
    ],
    ['a probe the upstream does not own', file({}, { probe: 'https://example.com/big.bin' }), 'probe must be a URL this upstream matches'],
  ])('refuses %s, naming the rule', (_, value, message) => {
    const parsed = mirrorsFileSchema.safeParse(value)
    expect(parsed.success).toBe(false)
    expect(z.prettifyError(parsed.error as z.ZodError)).toContain(message)
  })
})

describe('urlTemplate', () => {
  it.each([
    ['https://h.co/{owner}/{name}', 'https://h.co/a/b', { owner: 'a', name: 'b' }],
    ['https://h.co/{owner}/{name}', 'https://h.co/a/b/c', undefined],
    ['https://h.co/{owner}/{rest*}', 'https://h.co/a/b/c?download=true', { owner: 'a', rest: 'b/c?download=true' }],
    ['https://h.co/{name}', 'https://h.co/a?x=1', undefined],
    ['https://h.co/{path*}', 'https://h.co/a%2Fb/c%20d.bin', { path: 'a%2Fb/c%20d.bin' }],
    ['https://h.co/x.y/{path*}', 'https://h.co/xzy/a', undefined],
  ])('%s matches %s as %j', (template, url, values) => {
    expect(urlTemplate(template).match(url)).toEqual(values)
  })

  it.each([
    ['https://h.co/{path*}', 'https://h.co/{owner}/{name}/resolve/{rev}/{path*}', true],
    ['https://h.co/{owner}/x/{path*}', 'https://h.co/{owner}/{path*}', false],
    ['https://h.co/{name}', 'https://h.co/{path*}', false],
    ['https://h.co/{a}/{r*}', 'https://h.co/{r*}', false],
    ['https://h.co/{name}.bin', 'https://h.co/{name}', false],
    ['https://h.co/{path*}', 'https://h.co.evil.com/{path*}', false],
  ])('%s covers %s: %s', (outer, inner, covers) => {
    expect(urlTemplate(outer).covers(urlTemplate(inner))).toBe(covers)
  })
})
