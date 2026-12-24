import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ownFolder, shownError } from './ownFolder'
import { ROLES } from './shared/auth'
import { KernelError } from './shared/rpc'
import { told } from './told'

const member = ownFolder({ root: '/r/people/a', scopes: [...ROLES.member] })!
/** A file in a folder that is there, whose path starts at the root of this machine. */
const HERE = join(import.meta.dirname, '保密', 'x.safetensors')

it.each([
  ['a name with slashes', '「正面/侧面/背面」的图片文件不在项目文件夹里', '「正面/侧面/背面」的图片文件不在项目文件夹里'],
  ['a path from their folder', '找不到 /r/people/a/projects/灯塔/夜/gone.png', '找不到 ./projects/灯塔/夜/gone.png'],
  ['one in quotes', "open '/r/people/a/projects/情人节 惊喜/夜/gone.png'", "open './projects/情人节 惊喜/夜/gone.png'"],
  ['a name before a path of the server’s', '「正面/侧面/背面」：/srv/保密/x.png', '「正面/侧面/背面」：x.png'],
  ['a path of the server’s right after a word', `无法读取${HERE}`, '无法读取x.safetensors'],
  ['one after a name with slashes', `正面/侧面：复制到${HERE}`, '正面/侧面：复制到x.safetensors'],
  ['one with folders in Chinese', '没有权限：/srv/保密/情人节/x.png', '没有权限：x.png'],
  ['one of Windows', '无法读取D:\\保密\\情人节\\x.png', '无法读取x.png'],
  ['one of a share', '无法读取//nas/保密/情人节/x.png', '无法读取x.png'],
])('tells a member of %s, whole where it is theirs and without the server’s folders', (_, said, shown) => {
  // As the kernel answers a member's call: from their folder first, then as it leaves the server.
  const { message, detail } = told(shownError(member, new KernelError('unavailable', said, { detail: `Error: ${said}` })), true)
  expect({ message, detail }).toEqual({ message: shown, detail: `Error: ${shown}` })
})
