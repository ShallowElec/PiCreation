import type { Tool } from './workshop.ts'

const release = 'https://github.com/sczhou/ProPainter/releases/download/v0.1.0'
const revision = '326782529a63d997cab80ab21439b92ed422b3d3'

export const clean: Tool = {
  kind: 'clean',
  name: 'ProPainter 视频消除',
  model: 'propainter-v0-1-0',
  output: 'video',
  maxInputs: 2,
  hardware: 'either',
  vram: 4,
  ram: 8,
  licence: { name: 'NTU S-Lab License 1.0', commercial: false, url: `https://github.com/sczhou/ProPainter/blob/${revision}/LICENSE` },
  terms:
    '将从 https://github.com/sczhou/ProPainter 下载官方推理代码及 v0.1.0 的 ProPainter、光流补全和 RAFT 权重，在本机执行。' +
    '代码和模型仅限非商业使用；商用或商业再分发须先向作者另行取得许可。非商业再分发也须保留版权、许可条件与免责声明，未经书面同意不得借作者或贡献者名义背书。' +
    '请确认接受许可、用途符合限制，且有权编辑所选内容。',
  note: '按白色蒙版消除，保留原尺寸、帧率及声音。建议使用 NVIDIA 显卡，CPU 较慢。上游半精度 50 帧约需 6 GB（640×480）或 19 GB（1280×720）显存；不足时请减小处理比例或窗口。',
  files: [
    {
      key: 'painter',
      file: 'ProPainter.pth',
      urls: [`${release}/ProPainter.pth`],
      size: 157780510,
      sha256: '12c070c4b48f374c91d8a2a17851140b85c159621080989f9e191bbc18bd6591',
    },
    {
      key: 'flow',
      file: 'recurrent_flow_completion.pth',
      urls: [`${release}/recurrent_flow_completion.pth`],
      size: 20348681,
      sha256: '22939a1a7900da878dbe1ccd011d646b1bfb30b8290039d8ff0e0c2fefbfd283',
    },
    {
      key: 'raft',
      file: 'raft-things.pth',
      urls: [`${release}/raft-things.pth`],
      size: 21108000,
      sha256: 'fcfa4125d6418f4de95d84aec20a3c5f4e205101715a79f193243c186ac9a7e1',
    },
    {
      key: 'source',
      file: `ProPainter-${revision}.zip`,
      urls: [`https://codeload.github.com/sczhou/ProPainter/zip/${revision}`],
      size: 58397740,
      sha256: 'b04a9bb338f527a986629f65020ff581719b34ab9807a07d9d4440cf7bf625e4',
      data: true,
    },
  ],
  errors: {
    6: '当前处理比例和窗口所需的内存或显存不足，请减小比例或缩短窗口',
    20: '视频消除需要至少两帧原片，请换用更长的视频',
    21: '蒙版需要同时包含消除区和保留区，请用白色标出目标，黑色保留背景',
    22: '请使用同尺寸的单张静态蒙版，或尺寸、帧率和帧数均与原片相同的蒙版视频',
  },
  validate(r) {
    const spec = r.creation?.studio
    if (r.media?.length !== 2 || spec?.kind !== 'clean') return '请选择一段原片和一张静态蒙版或一段蒙版视频'
    if (!Number.isInteger(spec.grow) || spec.grow < 0 || spec.grow > 64) return '蒙版扩张需为 0 到 64 个原片像素的整数'
    if (!Number.isInteger(spec.window) || spec.window < 10 || spec.window > 80) return '视频消除的处理窗口需为 10 到 80 帧的整数'
    if (!Number.isFinite(spec.scale) || spec.scale < 0.1 || spec.scale > 1) return '视频消除的处理比例需为 10% 到 100%'
  },
}
