import type { Tool } from './workshop.ts'

const source = '0079197acd6d16a741f71558809c06c586c579e0'
const release = 'https://huggingface.co/PeiqingYang/MatAnyone2/resolve/40c894a6f68d1f55c86ab0de838d89dc61587930'

export const matte: Tool = {
  kind: 'matte',
  name: 'MatAnyone 2 · 人像精抠',
  model: 'matanyone2',
  output: 'video',
  maxInputs: 3,
  hardware: 'either',
  ram: 8,
  vram: 6,
  licence: {
    name: 'S-Lab License 1.0',
    commercial: false,
    url: `https://github.com/pq-yang/MatAnyone2/blob/${source}/LICENSE.txt`,
  },
  terms:
    '将从 https://github.com/pq-yang/MatAnyone2 下载推理源码，从 https://huggingface.co/PeiqingYang/MatAnyone2 下载作者的模型权重和配置，在本机运行。S-Lab License 1.0 仅允许非商业使用和再分发，修改后仍受限；再分发须保留版权、许可条件和免责声明，未经书面许可不得借作者或贡献者名义背书。权重未另附商用授权。商业使用或商业再分发须事先联系贡献者另获授权。请确认已阅读并同意许可，具备相应授权和处理人物影像的权利。',
  note: '首帧蒙版可用同尺寸图片或追踪蒙版视频，白色为人像。原分辨率输出合成、透明度和前景；720p 建议至少 6 GB 显存，更高分辨率的内存需求急剧增加。CPU 较慢。',
  errors: { 20: '首帧蒙版须同时标出人像和背景，请检查黑白区域或图片透明通道。' },
  files: [
    {
      key: 'weights',
      file: 'model.safetensors',
      urls: [`${release}/model.safetensors`],
      size: 141199924,
      sha256: '70d3bf1d85d0aaf2020f9ef3577239f4f83b77c2ba47fca1eebaaf872f9ad40f',
    },
    {
      key: 'config',
      file: 'config.json',
      urls: [`${release}/config.json`],
      size: 2814,
      sha256: '48dfbea235039093873586f352f0d05fbfdcbfeda094f2d8b257bc6408e68063',
      data: true,
    },
    {
      key: 'source',
      file: 'matanyone2.zip',
      urls: [`https://codeload.github.com/pq-yang/MatAnyone2/zip/${source}`],
      size: 16826566,
      sha256: '23b4aa0818ea19eccc8a0662181befeec1a892ef2bed7e1c010788353b5156c2',
      data: true,
    },
  ],
}
