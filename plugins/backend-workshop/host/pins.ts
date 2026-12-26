import type { Tool } from './workshop.ts'

export const pins: Tool = {
  kind: 'pins',
  name: 'BootsTAPIR v2 · 多点追踪',
  model: 'bootstapir-v2',
  output: 'video',
  maxInputs: 2,
  hardware: 'either',
  ram: 8,
  vram: 4,
  licence: { name: 'Apache-2.0', commercial: true, url: 'https://www.apache.org/licenses/LICENSE-2.0' },
  terms:
    'Google 的 BootsTAPIR v2 权重（https://huggingface.co/google/tapnet）和推理代码（https://github.com/google-deepmind/tapnet）采用 Apache 2.0 许可，可商用。再分发时须附许可、保留适用声明并注明修改。请确认同意许可并拥有处理视频、贴图和人物影像的权利。',
  note: '首帧最多选 8 个点，在本机追踪并按原分辨率合成。遮挡或出画时隐藏贴图。CPU 也能运行，长片建议使用 NVIDIA 显卡。',
  files: [
    {
      key: 'weights',
      file: 'bootstapir_checkpoint_v2.pt',
      urls: ['https://huggingface.co/google/tapnet/resolve/5d3fb48e76c5422841e38501514121e251beabb7/bootstapir_checkpoint_v2.pt'],
      size: 218886140,
      sha256: '8493c7a69e02c85b9382fbb3c7b8b539b36bc08ede744b9e99feb739a0129f4b',
    },
    {
      key: 'tapnet',
      file: 'tapnet.zip',
      urls: ['https://codeload.github.com/google-deepmind/tapnet/zip/ceedd60bb9f6c9f7c74796e4445aff6c6ddf7c9b'],
      size: 2402081,
      sha256: 'f101e3804644c5db448554f532d8dda44cae162f64568420b01070012179dbe5',
      data: true,
    },
  ],
}
