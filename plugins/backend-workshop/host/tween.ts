import type { Tool } from './workshop.ts'

export const tween: Tool = {
  kind: 'tween',
  name: 'TPS-Inbetween · 线稿补间',
  model: 'tps-inbetween',
  output: 'video',
  maxInputs: 2,
  hardware: 'either',
  vram: 6,
  ram: 8,
  licence: {
    name: 'SuperPoint · 仅限内部非商业研究',
    commercial: false,
    url: 'https://github.com/magicleap/SuperPointPretrainedNetwork/blob/1fda796addba9b6f8e79d586a3699700a86b1cea/LICENSE',
  },
  terms:
    'TPS-Inbetween（https://github.com/Tian-one/tps-inbetween）和 GlueStick（https://github.com/cvg/GlueStick）的代码采用 MIT 许可，分发时须保留版权和许可声明。' +
    '匹配所需的 SuperPoint 权重另受许可限制：仅供符合协议的学术机构、非营利组织或个人自行开展内部非商业研究，不可用于商业制作、分发、转授权或向第三方提供访问。须保密、遵守出口管制，授权终止须删除所有副本。下载或使用即表示接受该协议。' +
    '安装将从各作者公开的来源下载三份权重；Google 云端硬盘无法对 TPS-Inbetween 文件进行病毒扫描，应用会校验 SHA-256。请确认已阅读并接受许可，有权使用全部权重和素材，且本次用途符合限制。',
  note: '两张同尺寸线稿按白底处理。预览含首尾原画，另存按时间排列的黑白补间 PNG。CPU 可用，高分辨率需要更多内存或显存。',
  errors: { 20: '找不到对应线条，请改用轮廓清晰、动作变化较小的两张线稿。' },
  files: [
    {
      key: 'weights',
      file: 'model_latest.pt',
      urls: ['https://drive.usercontent.google.com/download?id=1B15f04lrfClFE34vP_ecHm5WEDTqN6iJ&export=download&confirm=t'],
      size: 55_919_177,
      sha256: 'd64b41a34febe312448b4e7d134ab7bff472c5ef872b350daa8ce146a4b15e74',
    },
    {
      key: 'gluestick',
      file: 'checkpoint_GlueStick_MD.tar',
      urls: ['https://github.com/cvg/GlueStick/releases/download/v0.1_arxiv/checkpoint_GlueStick_MD.tar'],
      size: 112_588_421,
      sha256: '5a7013a1987978c23d71f338f3673d80f9090c4791a955c2f9e1ed4f4dbb3207',
      data: true,
    },
    {
      key: 'superpoint',
      file: 'superpoint_v1.pth',
      urls: [
        'https://raw.githubusercontent.com/magicleap/SuperPointPretrainedNetwork/1fda796addba9b6f8e79d586a3699700a86b1cea/superpoint_v1.pth',
      ],
      size: 5_206_086,
      sha256: '52b6708629640ca883673b5d5c097c4ddad37d8048b33f09c8ca0d69db12c40e',
    },
  ],
}
