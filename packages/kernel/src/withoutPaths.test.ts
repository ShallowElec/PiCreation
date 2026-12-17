import { expect, it } from 'vitest'
import { withoutPaths } from './withoutPaths'

it.each([
  ['插件只能下载到它的数据文件夹或模型库文件夹：/home/ann/.picreation/x', '插件只能下载到它的数据文件夹或模型库文件夹：x'],
  ['无法读取/home/ann/x.png', '无法读取x.png'],
  ['无法打开“/home/ann/x.png”', '无法打开“x.png”'],
  ['「/home/ann/x」', '「x」'],
  ['open file:///home/ann/x.png', 'open x.png'],
  ['curl -F f=@/home/ann/x', 'curl -F f=@x'],
  ['文件夹 /home/ann。', '文件夹 <folder>。'],
  ['文件夹 /home/ann，不存在', '文件夹 <folder>，不存在'],
  ['PYTHONPATH=/home/ann:/opt/lib', 'PYTHONPATH=<folder>:lib'],
  ['mkdir: /home/ann: Permission denied', 'mkdir: <folder>: Permission denied'],
  ['cannot import /opt/ComfyUI/custom_nodes/a/b.py', 'cannot import b.py'],
  ['see https://example.com/a/b or http://127.0.0.1:8188/prompt', 'see https://example.com/a/b or http://127.0.0.1:8188/prompt'],
  ['cannot list /var/home/ann/x', 'cannot list x'],
  ['cannot list /home/ann.bak/x', 'cannot list x'],
  ['cannot list ~/models/x.safetensors', 'cannot list x.safetensors'],
  ['cannot list /home/ann', 'cannot list <folder>'],
  ['cannot list /home/ann/ now', 'cannot list <folder> now'],
  ['cannot list /home/ann/.picreation', 'cannot list <folder>'],
  ['cannot write to /home/ann.', 'cannot write to <folder>.'],
  ['HOME=/home/ann.', 'HOME=<folder>.'],
  ['cannot list /home/ann/x.png.', 'cannot list x.png.'],
  ['cannot list /home/anna/x', 'cannot list x'],
  ['a / b // c and/or 1/2', 'a / b // c and/or 1/2'],
  ['cannot open /home/张三/x.png', 'cannot open x.png'],
  ['cannot list /home/张三', 'cannot list <folder>'],
  ['cannot open /mnt/数据/模型/sd/x.safetensors', 'cannot open x.safetensors'],
  ['cannot open /home/josé/x.png', 'cannot open x.png'],
  ['cannot open /home/ann/下载/x.png', 'cannot open x.png'],
  ['文件夹 /home/ann/。', '文件夹 <folder>。'],
  ['无法读取 /home/ann/x.png失败', '无法读取 x.png失败'],
  ['/home/ann/x，以及/opt/y', 'x，以及y'],
  ['加载模型/VAE', '加载模型/VAE'],
  ['图生图/ControlNet 失败', '图生图/ControlNet 失败'],
  ['100%/s and loading 5 /s', '100%/s and loading 5 /s'],
  ['see http://[::1]/api/prompt', 'see http://[::1]/api/prompt'],
  ['open file:///home/张三', 'open <folder>'],
  ['open file:///home/josé', 'open <folder>'],
  ['“file:///home/张三。”', '“<folder>。”'],
  ['open file:///mnt/数据/模型', 'open 模型'],
  ['cannot open /home/ann/模型/真人.safetensors', 'cannot open 真人.safetensors'],
  ['cannot open /srv/ann/真人.png失败', 'cannot open 真人.png失败'],
  ['cannot list /home/李四', 'cannot list 李四'],
  ['cannot list /data/模型', 'cannot list 模型'],
  ['加载/模型', '加载/模型'],
  ['cannot list /home/ann/x.tar.gz', 'cannot list x.tar.gz'],
])('tells %j in an engine’s words as %j', (said, cut) => {
  expect(withoutPaths(said, ['/home/ann', '/home/ann/.picreation', '/home/张三', '/home/josé'])).toBe(cut)
})

it.each([
  ['dots', '/d/x' + '.'.repeat(200_000) + 'a', [], 'x' + '.'.repeat(200_000) + 'a'],
  ['slashes after a known folder', '/home/ann' + '/'.repeat(200_000) + 'x', ['/home/ann'], 'x'],
])('tells a path with a run of 200 000 %s without stalling', (_, said, folders, cut) => {
  expect(withoutPaths(said, folders)).toBe(cut)
})
