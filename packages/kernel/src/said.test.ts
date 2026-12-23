import { homedir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { saidBy, shownSaid } from './said'

it.each<[string, unknown, string | undefined]>([
  ['nothing', undefined, undefined],
  ['something other than text', { error: 'x' }, undefined],
  ['only space', ' \n', undefined],
  ['a few lines', ' Traceback:\n  ValueError: no\n', 'Traceback:\n  ValueError: no'],
  // From the start of a line, so no half of a path is left at the front.
  ['more than is kept', `/home/ann/${'x'.repeat(2_000)}\n${'y'.repeat(3_000)}\nout of memory`, `…\n${'y'.repeat(3_000)}\nout of memory`],
  ['one line longer than is kept', `/home/ann/${'x'.repeat(5_000)} out of memory`, '… out of memory'],
])('keeps of an engine that said %s its last words', (_, said, kept) => {
  expect(saidBy(said)).toBe(kept)
})

it.each([
  [`header: ${join(homedir(), 'models/sd xl.safetensors')}`, 'header: sd xl.safetensors'],
  [`cannot list ${homedir()}`, 'cannot list <folder>'],
  ['cannot open /data/kernel/x.json', 'cannot open x.json'],
  // What signs an address, with and without its server, as urllib3 names it.
  ['403 for https://cdn.example.com/a.safetensors?X-Amz-Signature=0f3c&e=1', '403 for https://cdn.example.com/a.safetensors?…'],
  ['见https://cdn.example.com/a?sig=0f3c，下载失败', '见https://cdn.example.com/a?…，下载失败'],
  // A job's id is what its platform is asked about.
  [
    '504 for https://api.bfl.ai/v1/get_result?sig=0f3c&id=764cabcf-b745&e=1 at fal',
    '504 for https://api.bfl.ai/v1/get_result?id=764cabcf-b745… at fal',
  ],
  ['with url: /repos/a/b?X-Amz-Signature=0f3c&Key-Pair-Id=K1 (Caused by x)', 'with url: b?… (Caused by x)'],
  ['X-Amz-Credential=AKIA/eu&X-Amz-Expires=60', 'X-Amz-Credential=••••&X-Amz-Expires=••••'],
  // The login of an address.
  ['http://ann:secretpw@proxy.example.com:8080 refused', 'http://••••@proxy.example.com:8080 refused'],
  ["unable to access 'https://ann:ghp_abc123@github.com/x/y/': 403", "unable to access 'https://••••@github.com/x/y/': 403"],
  // Headers, whole.
  ['Authorization: Basic dXNlcjpwYXNzd29yZA==\nHost: a.example.com', 'Authorization: ••••\nHost: a.example.com'],
  ['Authorization: Bearer hf_abcDEF123', 'Authorization: ••••'],
  ['Authorization: ApiKey abcdef0123456789, Authorization: Api-Key abc', 'Authorization: ••••'],
  [
    "{'authorization': 'Key 1234:abcd', 'Cookie': 'sid=a b; t=1', 'Accept': '*/*'}",
    "{'authorization': '••••', 'Cookie': '••••', 'Accept': '*/*'}",
  ],
  ["curl -H 'Cookie: sid=1; t=2' -v", "curl -H 'Cookie: ••••' -v"],
  ['{\\"authorization\\": \\"Key 1\\", \\"a\\": 1}', '{\\"authorization\\": \\"••••\\", \\"a\\": 1}'],
  ['Bearer hf_abc is no token', 'Bearer •••• is no token'],
  // Values a name says are secret.
  ['{"api_key": "sk-123", "token=abc"}', '{"api_key": "••••", "token=••••"}'],
  ['authToken=ghi, "refreshToken": "def", HF_TOKEN=abc', 'authToken=••••, "refreshToken": "••••", HF_TOKEN=••••'],
  ["password='p w d', x-api-key: jkl456", "password='••••', x-api-key: ••••"],
  ['{"api_key": "abc\\"def", "a": 1}', '{"api_key": "••••", "a": 1}'],
  // What follows such a name in a sentence is none.
  ['Missing token: set HF_TOKEN', 'Missing token: set HF_TOKEN'],
  ['EOS token: 2, max_length: 77', 'EOS token: 2, max_length: 77'],
  ['Invalid HTTP Authorization: Expected "Key <key>", top up', 'Invalid HTTP Authorization: Expected "Key <key>", top up'],
  ['Invalid cookie: sign in again', 'Invalid cookie: sign in again'],
  // Who is at the computer, and in whose home folder.
  ['USER=ann LOGNAME=ann python main.py', 'USER=•••• LOGNAME=•••• python main.py'],
  ['ann@gpu01: Permission denied, ann@10.0.0.5:/x', '••••@gpu01: Permission denied, ••••@10.0.0.5:/x'],
  ['npm warn deprecated glob@7.2.3: use 9, sd@sha256:0f3c', 'npm warn deprecated glob@7.2.3: use 9, sd@sha256:0f3c'],
  ['numpy@latest: use 2, flux@main: not found, sd@v1.2: old', 'numpy@latest: use 2, flux@main: not found, sd@v1.2: old'],
  // Keys on their own, by how they start.
  ['Invalid token hf_AbCdEfGhIjKlMnOpQr passed', 'Invalid token •••• passed'],
  ['Incorrect API key provided: sk-proj-abc123. See', 'Incorrect API key provided: ••••. See'],
  ['the tokenizer’s max_token length is 77', 'the tokenizer’s max_token length is 77'],
  ['hf_hub_download and sk-learn need pip', 'hf_hub_download and sk-learn need pip'],
  // Its limits: what nothing marks as a secret, or a sentence might as well say.
  ['password is hunter2, pwd=hunter2', 'password is hunter2, pwd=hunter2'],
  ['404 for https://files.example.com/people?id=ann&sig=0f3c', '404 for https://files.example.com/people?id=ann…'],
  ["auth=('ann', 'pw'), password: correcthorse", "auth=('ann', 'pw'), password: correcthorse"],
])('shows %j as %j', (said, shown) => {
  expect(shownSaid(said, [homedir(), '/data/kernel'])).toBe(shown)
})

it('shows what is shown already as it is', () => {
  const said = `GET https://ann:pw@a.example.com/b?c=1&id=j1 from ann@gpu01: 401, token=abc, Authorization: Basic YTpi, ${homedir()}/x.png`
  const shown = shownSaid(said, [homedir()])
  expect(shown).not.toBe(said)
  expect(shownSaid(shown, [homedir()])).toBe(shown)
})

it.each([
  ['a.', undefined],
  ['http://', undefined],
  ['X-Amz-', undefined],
  ['eyJ', undefined],
  ['?a=', '?…'],
  ['cookie:', 'cookie:••••'],
  ['token: ', undefined],
  ['ann@', undefined],
])('shows a line of %j 60 000 times over without stalling', (part, shown) => {
  const said = part.repeat(60_000)
  expect(shownSaid(said, [])).toBe(shown ?? said)
})
