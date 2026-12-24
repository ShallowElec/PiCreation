import { expect, it } from 'vitest'
import { because, DISK_FULL, inWords, messageOf, NO_ROOM, UNKNOWN, worded } from './reason'
import { KernelError } from './rpc'

const failed = (code: string, message = `${code}: it failed, open '/run/media/ming/灯塔/project.json'`) =>
  Object.assign(new Error(message), { code })
/** What `JSON.parse` says of `text`. */
const parsing = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch (error) {
    return error
  }
}

it.each([
  ['ENOENT', '找不到要用的文件或文件夹，它可能已被移走或删除'],
  ['EACCES', '没有读写这个文件或文件夹的权限'],
  ['EPERM', '没有读写这个文件或文件夹的权限'],
  ['EROFS', '这个位置只能读，不能写入'],
  ['ENOSPC', '磁盘空间不足，腾出空间后重试'],
  ['EDQUOT', '磁盘空间不足，腾出空间后重试'],
  ['EIO', '磁盘读写出错，请检查这块磁盘'],
  ['EEXIST', '同名的文件或文件夹已经存在'],
  ['ENOTEMPTY', '文件夹不是空的'],
  ['EBUSY', '文件正被其他程序占用'],
  ['ETXTBSY', '文件正被其他程序占用'],
  ['EISDIR', '需要文件，不是文件夹'],
  ['ENOTDIR', '需要文件夹，不是文件'],
  ['ENAMETOOLONG', '名字太长'],
  ['EXDEV', '不能直接移到另一块磁盘'],
  ['EMFILE', '同时打开的文件太多，请稍后再试'],
  ['ENFILE', '同时打开的文件太多，请稍后再试'],
  ['EFBIG', '文件太大，这块磁盘的格式存不下'],
  ['ENOMEM', '内存不足，请关闭占用内存的程序'],
  ['EADDRINUSE', '端口已被其他程序占用'],
  ['EADDRNOTAVAIL', '这台机器没有这个地址，请换一个地址'],
  ['ECONNREFUSED', '对方拒绝连接，服务可能没有运行'],
  ['ENETUNREACH', '网络不通，请检查网络'],
  ['EHOSTUNREACH', '网络不通，请检查网络'],
  ['ECONNRESET', '连接已断开'],
  ['EPIPE', '连接已断开'],
  ['UND_ERR_SOCKET', '连接已断开'],
  ['ETIMEDOUT', '连接超时'],
  ['UND_ERR_CONNECT_TIMEOUT', '连接超时'],
  ['UND_ERR_HEADERS_TIMEOUT', '连接超时'],
  ['UND_ERR_BODY_TIMEOUT', '连接超时'],
  ['ENOTFOUND', '找不到这个地址，请检查网络'],
  ['EAI_AGAIN', '找不到这个地址，请检查网络'],
  ['ERR_INVALID_URL', '地址无效，请检查是否输入正确'],
  ['CERT_HAS_EXPIRED', '证书无效，请检查系统时间或代理设置'],
  ['CERT_NOT_YET_VALID', '证书无效，请检查系统时间或代理设置'],
  ['DEPTH_ZERO_SELF_SIGNED_CERT', '证书无效，请检查系统时间或代理设置'],
  ['SELF_SIGNED_CERT_IN_CHAIN', '证书无效，请检查系统时间或代理设置'],
  ['UNABLE_TO_GET_ISSUER_CERT_LOCALLY', '证书无效，请检查系统时间或代理设置'],
  ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', '证书无效，请检查系统时间或代理设置'],
  ['ERR_TLS_CERT_ALTNAME_INVALID', '证书无效，请检查系统时间或代理设置'],
  ['ERR_SSL_WRONG_VERSION_NUMBER', '无法建立安全连接，请检查代理设置'],
  ['ERR_PROXY_TUNNEL', '无法连接代理，请检查代理设置'],
])('says %s in words, as an error’s code, its cause’s, one of several’s, and in what only its text says', (code, words) => {
  const error = failed(code)
  for (const said of [
    error,
    new TypeError('fetch failed', { cause: error }),
    new AggregateError([new Error('no'), error], 'all of them failed'),
    // Such as one over Electron's IPC, which carries the message alone.
    `Error invoking remote method 'shell:save': Error: ${error.message}`,
  ])
    expect(inWords(said)).toBe(words)
})

it.each([
  ['ERR_CONNECTION_REFUSED', '对方拒绝连接，服务可能没有运行'],
  ['ERR_INTERNET_DISCONNECTED', '网络不通，请检查网络'],
  ['ERR_ADDRESS_UNREACHABLE', '网络不通，请检查网络'],
  ['ERR_CONNECTION_RESET', '连接已断开'],
  ['ERR_CONNECTION_CLOSED', '连接已断开'],
  ['ERR_CONNECTION_ABORTED', '连接已断开'],
  ['ERR_EMPTY_RESPONSE', '连接已断开'],
  ['ERR_NETWORK_CHANGED', '连接已断开'],
  ['ERR_TIMED_OUT', '连接超时'],
  ['ERR_CONNECTION_TIMED_OUT', '连接超时'],
  ['ERR_NAME_NOT_RESOLVED', '找不到这个地址，请检查网络'],
  ['ERR_PROXY_CONNECTION_FAILED', '无法连接代理，请检查代理设置'],
  ['ERR_TUNNEL_CONNECTION_FAILED', '无法连接代理，请检查代理设置'],
  ['ERR_CERT_AUTHORITY_INVALID', '证书无效，请检查系统时间或代理设置'],
  ['ERR_CERT_COMMON_NAME_INVALID', '证书无效，请检查系统时间或代理设置'],
  ['ERR_CERT_DATE_INVALID', '证书无效，请检查系统时间或代理设置'],
  ['ERR_SSL_PROTOCOL_ERROR', '无法建立安全连接，请检查代理设置'],
])('says Chromium’s %s in words, which it tells in its message alone', (code, words) => {
  for (const said of [new Error(`net::${code}`), `https://gpu.example.com/\n${code}`]) expect(inWords(said)).toBe(words)
})

it.each([13, 4874])('knows SQLite’s error %i for a full disk, a server’s for who only its owner can help', (errcode) => {
  const error = Object.assign(new Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR', errcode })
  expect([inWords(error), inWords(error, true)]).toEqual([NO_ROOM, DISK_FULL])
})

it.each([
  ['a locked database', 5, '文件正被其他程序占用'],
  ['one locked as another process recovers it', 261, '文件正被其他程序占用'],
  ['a read-only one', 8, '这个位置只能读，不能写入'],
])('says %s in words, by the errcode SQLite gives it', (_, errcode, words) => {
  expect(inWords(Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode }))).toBe(words)
})

it.each([
  ['that asks for a login', 407, '代理需要登录，请检查代理的用户名和密码'],
  ['that does not get through', 502, '无法连接代理，请检查代理设置'],
])('says what a proxy %s means, which Node’s fetch tells in its cause’s text', (_, status, words) => {
  const aborted = Object.assign(new Error(`Proxy response (${status}) !== 200 when HTTP Tunneling`), { code: 'UND_ERR_ABORTED' })
  expect(inWords(new TypeError('fetch failed', { cause: new Error('Request was cancelled.', { cause: aborted }) }))).toBe(words)
})

it('says of a port that may not be used that it is the port, not a file', () => {
  const denied = Object.assign(new Error('listen EACCES: permission denied 0.0.0.0:81'), { code: 'EACCES', syscall: 'listen' })
  expect(inWords(denied)).toBe('没有使用这个端口的权限，请换一个端口')
})

it('says that a request ran out of time, whose error has no code of the table', () => {
  expect(inWords(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))).toBe('连接超时')
})

it.each([
  [
    'a sentence of the app’s, whatever is behind it',
    new Error('项目「灯塔」正在另一台电脑上打开', { cause: failed('EACCES') }),
    '项目「灯塔」正在另一台电脑上打开',
  ],
  ['an English sentence that names a file in Chinese', new Error('Input file is missing: /home/ming/图片/雾港.png'), undefined],
  ['one whose folder has a space in its name', new Error('Input file is missing: /srv/bob/情人节 惊喜/assets/gone.png'), undefined],
  ['one that quotes it', new Error("cannot use '雾 港.png'"), undefined],
  ['one whose file has a space in its name', new Error('Input file is missing: /srv/bob/情人节 惊喜.png'), undefined],
  ['one that names a file alone', new Error('Cannot read 雾 港（终稿）.safetensors: bad header'), undefined],
  ['one that names a file by its version', new Error('Cannot read 国风3.2.safetensors: bad header'), undefined],
  ['a sentence that ends in a file’s name', new Error('ComfyUI 找不到灯塔.png'), 'ComfyUI 找不到灯塔.png'],
  ['one that starts in English', new Error('sd server 启动失败：找不到 灯塔.gguf'), 'sd server 启动失败：找不到 灯塔.gguf'],
  [
    'one that starts with a folder’s spaces',
    new Error('/data/my big models 里已经有 ae.safetensors'),
    '/data/my big models 里已经有 ae.safetensors',
  ],
  ['one that ends in an English name', new Error('sd server 没有这个文件 model.safetensors'), 'sd server 没有这个文件 model.safetensors'],
  ['one that quotes an English name', new Error('「gpu box」上没有模型「ae.safetensors」'), '「gpu box」上没有模型「ae.safetensors」'],
  ['one that quotes a Chinese name', new Error('sd server 没有模型「灯塔.safetensors」'), 'sd server 没有模型「灯塔.safetensors」'],
  ['one that ends in English', new Error('无法读取 灯塔.png: no such file'), '无法读取 灯塔.png: no such file'],
  [
    'a sentence that starts with a folder and has a slash later',
    new Error('/srv/models 不是空文件夹：先移走图片/视频'),
    '/srv/models 不是空文件夹：先移走图片/视频',
  ],
  ['a file’s own text that JSON.parse quotes', parsing('{"名字": 灯塔海边的图}'), undefined],
  ['nothing it knows', new Error('Unexpected token } in JSON'), undefined],
  ['nothing at all', undefined, undefined],
])('takes %s for words, or for none', (_, error, words) => {
  expect(inWords(error)).toBe(words)
})

// Read again from each of its characters, this takes over ten seconds on the kernel's one thread; read once, milliseconds.
it('reads a long text that names no file in time that grows with its length', () => {
  const started = performance.now()
  inWords(new Error(`cannot open ${'字'.repeat(40_000)}`))
  expect(performance.now() - started).toBeLessThan(1000)
})

it('says what failed and why, and leaves the system’s own words behind it', () => {
  const error = because('无法打开项目「灯塔」', failed('EROFS'))
  expect([error.code, error.message]).toEqual(['unavailable', '无法打开项目「灯塔」：这个位置只能读，不能写入'])
  expect(messageOf(error)).toBe(`${error.message}: EROFS: it failed, open '/run/media/ming/灯塔/project.json'`)
})

const EROFS = "EROFS: it failed, open '/run/media/ming/灯塔/project.json'"
it.each([
  [
    'a sentence, and what the system said behind it',
    because('无法打开项目', failed('EROFS')),
    '无法打开项目：这个位置只能读，不能写入',
    EROFS,
  ],
  ['the words for a bare error, and all of it', failed('EROFS'), '这个位置只能读，不能写入', EROFS],
  ['one nobody has words for, and all of it', new Error('404'), UNKNOWN, '404'],
  ['a sentence alone', new Error('没有这台服务器'), '没有这台服务器', undefined],
  ['one that its detail repeats', new KernelError('refused', '没有这台服务器', { detail: '没有这台服务器' }), '没有这台服务器', undefined],
  [
    'what a call answered, its detail and not what the process kept behind it',
    new KernelError('unavailable', '无法打开项目', { detail: 'EROFS', cause: new Error('/srv/data') }),
    '无法打开项目',
    'EROFS',
  ],
])('tells a person %s', (_, error, message, detail) => {
  expect(worded(error)).toEqual({ message, ...(detail && { detail }) })
})

it('says only what failed when there are no words for why, with the code of the error behind it', () => {
  expect(because('无法打开项目', new Error('Unexpected token }'))).toMatchObject({ code: 'unavailable', message: '无法打开项目' })
  expect(because('无法移动项目', new KernelError('folder-gone', '找不到项目文件夹'))).toMatchObject({
    code: 'folder-gone',
    message: '无法移动项目：找不到项目文件夹',
  })
})
