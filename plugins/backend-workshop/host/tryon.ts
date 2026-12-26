import type { Tool } from './workshop.ts'

const pose = 'https://huggingface.co/fashn-ai/DWPose/resolve/548b5df25b84d9f4aac0611dfa1c2a7a12f15571'
const parser = 'https://huggingface.co/fashn-ai/fashn-human-parser/resolve/1f80c34dbab321c5730dda5c3fea279fd3e97498'

export const tryon: Tool = {
  kind: 'tryon',
  name: 'FASHN VTON 1.5 虚拟试衣',
  model: 'fashn-vton-1-5',
  output: 'image',
  maxInputs: 2,
  hardware: 'cuda',
  vram: 8,
  ram: 8,
  bf16: true,
  licence: {
    name: 'Apache-2.0 + NVIDIA SegFormer（仅限非商业研究或评估）',
    commercial: false,
    url: 'https://github.com/NVlabs/SegFormer/blob/master/LICENSE',
  },
  terms:
    '仅限非商业研究或评估，不得用于商品展示、付费服务等商业用途。将从 https://github.com/fashn-AI/fashn-vton-1.5 和 https://huggingface.co/fashn-ai 下载试衣程序和模型。FASHN VTON 1.5、DWPose 和 YOLOX 采用 Apache-2.0；配套的 FASHN Human Parser 继承 NVIDIA SegFormer 许可，限制也适用于其衍生作品。即使选择免分割，本套件仍按此限制提供。再分发须遵守各自许可，保留许可全文和原始声明。请确认已阅读并接受上述许可，且有权使用人物肖像和服装图片。',
  note: '仅限非商业研究或评估。依次选择人物照和服装照，可用平铺图或模特穿着照。输出 576 × 864 PNG，需支持 BF16 的 NVIDIA 显卡，约 8 GB 显存。',
  errors: {
    20: '在模特照中未识别到所选类别的服装，请核对类别，或改用服装平铺图',
    21: '未能识别人物姿势，请选择人物清晰、遮挡较少的照片',
  },
  files: [
    {
      key: 'model',
      file: 'model.safetensors',
      urls: ['https://huggingface.co/fashn-ai/fashn-vton-1.5/resolve/b56146615d758bcdfa0af3083b567c459ac8cde5/model.safetensors'],
      size: 1_943_668_048,
      sha256: 'd6cd38286885bc29fa487ea9383f80ffeb95862e7747c630d42c5d3c05bdd35a',
    },
    {
      key: 'source',
      file: 'fashn-vton-1.5.zip',
      urls: ['https://codeload.github.com/fashn-AI/fashn-vton-1.5/zip/194a30deb69ebf9acc445a13a8695a0d85aa16ea'],
      size: 223_102,
      sha256: '81ba358558f2d9ec631b6091b21c647f829894d2042e134fb684969376248945',
      data: true,
    },
    {
      key: 'detector',
      file: 'dwpose/yolox_l.onnx',
      urls: [`${pose}/yolox_l.onnx`],
      size: 216_746_733,
      sha256: '7860ae79de6c89a3c1eb72ae9a2756c0ccfbe04b7791bb5880afabd97855a411',
      data: true,
    },
    {
      key: 'pose',
      file: 'dwpose/dw-ll_ucoco_384.onnx',
      urls: [`${pose}/dw-ll_ucoco_384.onnx`],
      size: 134_399_116,
      sha256: '724f4ff2439ed61afb86fb8a1951ec39c6220682803b4a8bd4f598cd913b1843',
      data: true,
    },
    {
      key: 'parser',
      file: 'parser/model.safetensors',
      urls: [`${parser}/model.safetensors`],
      size: 256_146_352,
      sha256: 'e43c8c8a9b04f28798f0a4630cf18caa2cdb27a0d454fae43a5716e6f7078244',
    },
    {
      key: 'config',
      file: 'parser/config.json',
      urls: [`${parser}/config.json`],
      size: 1_654,
      sha256: '87bd5b66419dbfa7c02cfbeb94e292454863b1606c5df29526b19a6c1de70d9f',
      data: true,
    },
  ],
}
