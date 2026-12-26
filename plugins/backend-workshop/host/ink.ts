import type { Tool } from './workshop.ts'

export const ink: Tool = {
  kind: 'ink',
  name: 'JKLinenet 智能提线',
  model: 'jklinenet-v1',
  output: 'image',
  maxInputs: 12,
  hardware: 'cpu',
  ram: 2,
  licence: {
    name: 'MIT',
    commercial: true,
    url: 'https://github.com/ElyMeteor/JKLinenet/blob/v1.0.0/LICENSE',
  },
  terms:
    'JKLinenet v1.0.0 的代码和权重采用 MIT 许可，可商用。复制或分发软件及其重要部分时，须保留版权声明和许可全文。作者不提供担保。请确认已阅读许可，并有权使用输入素材。权重来源：https://github.com/ElyMeteor/JKLinenet/releases/tag/v1.0.0',
  note: '在本机 CPU 上逐张提线，保留原图尺寸。透明区域按白底处理，输出白底黑线 PNG。',
  files: [
    {
      key: 'weights',
      file: 'jkl_v1.pt',
      urls: ['https://github.com/ElyMeteor/JKLinenet/releases/download/v1.0.0/jkl_v1.pt'],
      size: 35_491_528,
      sha256: '5f55924adb1d28a448bf97916666d0c6b049edebd0f3e52f2e6898d27353241e',
    },
  ],
}
