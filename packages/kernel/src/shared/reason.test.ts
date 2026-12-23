import { expect, it } from 'vitest'
import { because, DISK_FULL, inWords, messageOf, NO_ROOM } from './reason'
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

it.each([13, 4874])('knows SQLite’s error %i for a full disk, a server’s for who only its owner can help', (errcode) => {
  const error = Object.assign(new Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR', errcode })
  expect([inWords(error), inWords(error, true)]).toEqual([NO_ROOM, DISK_FULL])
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
  ['one that quotes it', new Error("cannot use '雾 港.png'"), undefined],
  ['a file’s own text that JSON.parse quotes', parsing('{"名字": 灯塔海边的图}'), undefined],
  ['nothing it knows', new Error('Unexpected token } in JSON'), undefined],
  ['nothing at all', undefined, undefined],
])('takes %s for words, or for none', (_, error, words) => {
  expect(inWords(error)).toBe(words)
})

it('says what failed and why, and leaves the system’s own words behind it', () => {
  const error = because('无法打开项目「灯塔」', failed('EROFS'))
  expect([error.code, error.message]).toEqual(['unavailable', '无法打开项目「灯塔」：这个位置只能读，不能写入'])
  expect(messageOf(error)).toBe(`${error.message}: EROFS: it failed, open '/run/media/ming/灯塔/project.json'`)
})

it('says only what failed when there are no words for why, with the code of the error behind it', () => {
  expect(because('无法打开项目', new Error('Unexpected token }'))).toMatchObject({ code: 'unavailable', message: '无法打开项目' })
  expect(because('无法移动项目', new KernelError('folder-gone', '找不到项目文件夹'))).toMatchObject({
    code: 'folder-gone',
    message: '无法移动项目：找不到项目文件夹',
  })
})
