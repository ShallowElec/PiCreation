import { expect, it } from 'vitest'
import { capturedDownload, cookieHeader, listedFile, mayNavigate, mayRedirect, windowAnswer } from './siteGuard'

const RULE = { hosts: ['huggingface.co'], signIn: ['accounts.google.com'], downloads: ['/:owner/:name/resolve/*'] }

it.each([
  ['https://huggingface.co/models', true],
  ['https://www.huggingface.co/', true],
  ['https://accounts.google.com/signin', true],
  ['https://evilhuggingface.co/', false],
  ['https://huggingface.co.evil.example/', false],
  ['http://huggingface.co/', false],
  ['https://mail.google.com/', false],
  ['javascript:alert(1)', false],
])('keeps the window on the site and its sign-in hosts: %s → %s', (url, allowed) => {
  expect(mayNavigate(RULE, url)).toBe(allowed)
})

it.each([
  ['https://cdn-lfs.hf.co/file', 'https://huggingface.co/a/b/resolve/main/x.safetensors', true],
  ['https://huggingface.co/login', 'https://huggingface.co/a/b', true],
  ['https://cdn-lfs.hf.co/file', 'https://huggingface.co/a/b', false],
  ['https://cdn-lfs.hf.co/file', 'https://evilhuggingface.co/a/b/resolve/main/x.safetensors', false],
  ['https://cdn-lfs.hf.co/file', 'http://huggingface.co/a/b/resolve/main/x.safetensors', false],
  ['https://cdn-lfs.hf.co/file', 'https://accounts.google.com/a/b/resolve/main/x', false],
])('lets a redirect off the site through only from a download path: to %s from %s → %s', (url, started, allowed) => {
  expect(mayRedirect(RULE, url, started)).toBe(allowed)
})

it.each([
  ['the one file of that name', 'model.safetensors', 'a'],
  ['a file in a folder, by its last segment', 'unet.safetensors', 'b'],
  ['no file of the offer', 'cover.png', undefined],
  ['a name two files share', 'shared.bin', undefined],
])('takes over only a file the offer lists once: %s', (_, filename, id) => {
  const offer = {
    files: [
      { id: 'a', name: 'model.safetensors' },
      { id: 'b', name: 'unet/unet.safetensors' },
      { id: 'c', name: 'text_encoder/shared.bin' },
      { id: 'd', name: 'vae/shared.bin' },
    ],
  }
  expect(listedFile(offer, filename)).toBe(id)
})

it.each([
  ['a model file from a download path', ['https://huggingface.co/a/b/resolve/main/x', 'https://cdn-lfs.hf.co/x'], 'x.safetensors', true],
  ['a model file whose extension is in capitals', ['https://huggingface.co/a/b/resolve/main/x'], 'X.SAFETENSORS', true],
  ['a picture from a download path', ['https://huggingface.co/a/b/resolve/main/x'], 'cover.png', false],
  [
    'a model file whose chain starts off the download paths',
    ['https://huggingface.co/a/b', 'https://huggingface.co/a/b/resolve/main/x'],
    'x.safetensors',
    false,
  ],
  ['a model file linked straight to where it is stored', ['https://cdn-lfs.hf.co/a/b/resolve/main/x'], 'x.safetensors', false],
  ['a model file from a download path over http', ['http://huggingface.co/a/b/resolve/main/x'], 'x.safetensors', false],
  ['a download with no chain', [], 'x.safetensors', false],
])('captures only downloads that start on a declared path: %s', (_, chain, filename, taken) => {
  expect(capturedDownload(RULE, chain, filename)).toBe(taken ? chain[0] : undefined)
})

it('builds the cookie header from the site’s own cookies only', () => {
  const cookies = [
    { name: 'token', value: '1', domain: 'huggingface.co' },
    { name: 'cf_clearance', value: '2', domain: '.huggingface.co' },
    { name: 'sub', value: '3', domain: 'api.huggingface.co' },
    { name: 'SID', value: 'google', domain: '.accounts.google.com' },
    { name: 'evil', value: 'x', domain: 'evilhuggingface.co' },
  ]
  expect(cookieHeader(RULE, cookies)).toBe('token=1; cf_clearance=2; sub=3')
  expect(cookieHeader(RULE, cookies.slice(3))).toBeUndefined()
})

const ANSWERED = 'https://huggingface.co/api/models/a/b'

it.each([
  [200, '{"id":"a/b"}', { id: 'a/b' }],
  [404, 'Not found', null],
])('takes the site answering %s as an answer for the kit', async (status, body, read) => {
  expect(await windowAnswer(new Response(body, { status }), ANSWERED)).toEqual({ status, body: read })
})

it.each([
  [401, 'huggingface.co 回答 HTTP 401，可能需要先登录'],
  [403, 'huggingface.co 回答 HTTP 403，可能需要先登录'],
  [429, 'huggingface.co 回答 HTTP 429'],
  [503, 'huggingface.co 回答 HTTP 503'],
])('fails the lookup when the site answers %s, saying why', async (status, message) => {
  await expect(windowAnswer(new Response('denied', { status }), ANSWERED)).rejects.toThrow(new Error(message))
})
