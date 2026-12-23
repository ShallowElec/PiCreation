import { expect, it } from 'vitest'
import { installFailure, UvError } from './installFailure'

/** What uv 0.9 says, a line each. */
const said = (...lines: string[]) => new UvError('pip', lines, 2)
const system = (message: string) => Object.assign(new Error(message), { syscall: 'mkdir' })

it.each<[string, unknown, string]>([
  [
    'no connection',
    said(
      'error: Failed to fetch: `https://pypi.org/simple/numpy/`',
      'Caused by: Request failed after 3 retries',
      'Caused by: error sending request for url (https://pypi.org/simple/numpy/)',
      'Caused by: client error (Connect)',
      'Caused by: dns error',
    ),
    '无法连接下载源：检查网络或代理后重试',
  ],
  [
    'no connection, as Node says it',
    new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:9') }),
    '无法连接下载源：检查网络或代理后重试',
  ],
  [
    'a full disk',
    said('error: Failed to download `numpy==2.5.5`', 'Caused by: No space left on device (os error 28)'),
    '磁盘空间不足，腾出空间后重试',
  ],
  [
    'a full disk on Windows in Chinese',
    said('error: Failed to install: a.whl', 'Caused by: 磁盘空间不足。 (os error 112)'),
    '磁盘空间不足，腾出空间后重试',
  ],
  ['a full disk, as Node says it', system("ENOSPC: no space left on device, mkdir '/home/小明/envs'"), '磁盘空间不足，腾出空间后重试'],
  [
    'a file that is not the locked one',
    said('× Failed to download `six==1.17.0`', '╰─▶ Hash mismatch for `six==1.17.0`'),
    '下载的文件校验失败：重试或换源',
  ],
  [
    'an index that fails',
    said(
      'error: Failed to fetch: `https://pypi.org/simple/`',
      'Caused by: HTTP status server error (502 Bad Gateway) for url (https://pypi.org/simple/)',
    ),
    '下载源暂时出错：稍后重试或换源',
  ],
  ['a file the source lacks', said('Caused by: HTTP status client error (404 Not Found)'), '下载源没有返回文件：换源重试'],
  ['a file another program holds', system('EBUSY: resource busy or locked'), '文件正被其他程序占用'],
  [
    'no build for the system',
    said(
      '× No solution found when resolving dependencies:',
      '╰─▶ Because onnxruntime==1.32.0 has no wheels with a matching platform tag (e.g., `macosx_13_0_arm64`)',
    ),
    '没有适合此系统的软件包：更新系统或 PiCreation 后重试',
  ],
  ['anything else', said(), '安装时出错：重试'],
])('tells %s in a sentence that says what to do', (_, error, problem) => {
  expect(installFailure(error, '安装时出错：重试').message).toBe(problem)
})

it('keeps the words it came in, those of its causes too, without the folders of this computer', () => {
  const error = new Error('spawn failed', { cause: said('error: `/home/ann/envs/a.whl`', 'Caused by: `C:\\Users\\Ann B\\envs\\b.whl`') })
  expect(installFailure(error, '').detail).toBe('spawn failed: error: `a.whl`\nCaused by: `b.whl`')
})

it('leaves a failure told in Chinese as it is, with what it was told from', () => {
  expect(installFailure(new Error('需要 Python 3.12'), '')).toEqual({ message: '需要 Python 3.12' })
  expect(installFailure(new Error('磁盘空间不足', { cause: 'os error 28' }), '')).toEqual({
    message: '磁盘空间不足',
    detail: 'os error 28',
  })
})
