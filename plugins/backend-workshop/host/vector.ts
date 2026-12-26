import type { Tool } from './workshop.ts'

const release = 'https://huggingface.co/moonbox-dev/starvector-1b-im2svg-ONNX'
const root = `${release}/resolve/eaf2523a86c12edec02a9cbaa54c79aff9292c89/int8`

export const vector: Tool = {
  kind: 'vector',
  name: 'StarVector 1B · 矢量化',
  model: 'starvector-1b-im2svg-int8',
  output: 'image',
  maxInputs: 1,
  hardware: 'cpu',
  ram: 8,
  licence: {
    name: 'Apache-2.0 + BigCode OpenRAIL-M',
    commercial: true,
    url: 'https://huggingface.co/spaces/bigcode/bigcode-model-license-agreement',
  },
  terms:
    `下载 Moonbox 的第三方 ONNX INT8 转换版（${release}），不是官方原始权重。原模型 https://huggingface.co/starvector/starvector-1b-im2svg 和转换版标注 Apache-2.0（https://www.apache.org/licenses/LICENSE-2.0）。` +
    '解码器基于 StarCoderBase，须同时遵守 BigCode OpenRAIL-M 第 4 条和附件 A。允许合规商用；公开展示或分享生成内容时，必须明确、易懂地标注为机器生成。禁止违法、伤害或利用未成年人、制作恶意软件、恶意传播虚假或个人信息、骚扰诽谤、欺骗性冒充、歧视或利用弱势群体、替代专业医疗意见及受限制的自动决策等用途。' +
    '分发模型或提供托管服务时须传递使用限制、附许可与说明、保留归属声明并注明修改。请确认已阅读并同意上述许可，有权处理输入并将审查输出。',
  note: '本机 CPU 推理，适合图标、标志和简单图表，不适合照片。复杂图形可能无法完整生成；编辑已有路径时不重新推理。',
  errors: {
    20: '矢量图不完整，或包含脚本、引用、位图、渐变等不支持的内容。请改用轮廓清晰、色块简单的图片。',
  },
  files: [
    {
      key: 'decoder',
      file: 'decoder.onnx',
      urls: [`${root}/decoder.onnx`],
      size: 67_467_168,
      sha256: '6e2fa6e348d21065c5ad1332a1e6afe999c35638ceb82c4b21e4baa5ad2efdcc',
    },
    {
      key: 'weights',
      file: 'decoder.onnx.data',
      urls: [`${root}/decoder.onnx.data`],
      size: 1_224_536_576,
      sha256: 'd29bb20747caad8ed4d7205df2e1998ab04b57379172ae5c4afba8de96eb552a',
    },
    {
      key: 'image',
      file: 'image.onnx',
      urls: [`${root}/image.onnx`],
      size: 300_252_017,
      sha256: '94a025de0c6cb3e1c0282bb1351a15d92823ec18946dde11478c09ba76cdc592',
    },
    {
      key: 'embed',
      file: 'embed.onnx',
      urls: [`${root}/embed.onnx`],
      size: 100_770_107,
      sha256: 'fc4ac1413a60bfa5f054c53716543a34366dff47fcea4f23b015df273f3b106b',
    },
    {
      key: 'tokenizer',
      file: 'tokenizer.json',
      urls: [`${root}/tokenizer.json`],
      size: 3_475_977,
      sha256: '677ed0fa17c754ab4bdd575102360f7e508051c88d4eb1c73bec0643077248a2',
      data: true,
    },
  ],
}
