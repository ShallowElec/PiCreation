import type { Tool } from './workshop.ts'

export const model3d: Tool = {
  kind: 'model3d',
  name: 'TripoSR 图片建模',
  model: 'triposr-v1',
  output: 'image',
  maxInputs: 1,
  hardware: 'either',
  vram: 6,
  ram: 8,
  licence: {
    name: 'MIT + Apache-2.0',
    commercial: true,
    url: 'https://github.com/VAST-AI-Research/TripoSR/blob/107cefdc244c39106fa830359024f6a2f1c78871/LICENSE',
  },
  terms:
    '安装会从 https://huggingface.co/stabilityai/TripoSR 下载 Tripo AI 与 Stability AI 发布的 TripoSR 权重（MIT），从 https://huggingface.co/BritishWerewolf/U-2-Netp 下载用于自动去背景的 U²-Netp（Apache-2.0，https://www.apache.org/licenses/LICENSE-2.0）。文件经校验后仅在本机运行。再分发请遵守相应许可并保留版权和许可声明。请确认有权使用输入图片和生成的模型。',
  note: '用一张主体清晰的静态图推测形状和颜色，背面和遮挡处可能不准确。输出可复用的 GLB 模型和 768 × 768 预览图。处理器也可运行，较慢。',
  validate(request) {
    const spec = request.creation?.studio
    if (request.width !== 768 || request.height !== 768) return '建模预览图尺寸应为 768 × 768'
    if (
      spec?.kind !== 'model3d' ||
      ![96, 128, 192, 256].includes(spec.resolution) ||
      ![0, 512, 1024, 2048].includes(spec.texture) ||
      !(Number.isFinite(spec.fill) && spec.fill >= 0.5 && spec.fill <= 1) ||
      !['remove', 'alpha', 'keep'].includes(spec.background)
    )
      return '请检查建模精度、贴图大小、主体占比和背景处理方式'
  },
  errors: {
    20: '请使用宽高各 32–8192 像素、总像素不超过 4096 × 4096 的静态图',
    21: '这张图没有可用的透明背景，请改用自动去背景或导入透明图',
    22: '没有找到清晰的前景，请换用背景简单、主体完整的图片或手动抠图',
    23: '未能重建有效的立体表面，请换用轮廓清楚的单个主体或调整主体占比',
  },
  files: [
    {
      key: 'model',
      file: 'model.ckpt',
      urls: ['https://huggingface.co/stabilityai/TripoSR/resolve/5b521936b01fbe1890f6f9baed0254ab6351c04a/model.ckpt'],
      size: 1_677_246_742,
      sha256: '429e2c6b22a0923967459de24d67f05962b235f79cde6b032aa7ed2ffcd970ee',
    },
    {
      key: 'foreground',
      file: 'u2netp.onnx',
      urls: ['https://huggingface.co/BritishWerewolf/U-2-Netp/resolve/7112208dbac3a3642496c8d54e2f0f9bb3dc1dc8/onnx/model.onnx'],
      size: 4_574_861,
      sha256: '309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8',
      data: true,
    },
  ],
}
