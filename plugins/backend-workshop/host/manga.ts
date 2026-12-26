import type { Tool } from './workshop.ts'

const magi = 'https://huggingface.co/ragavsachdeva/magiv2/resolve/fbc890fec52977142e8ee00bfe26e9458b65517c'
const trocr = 'https://huggingface.co/microsoft/trocr-base-printed/resolve/93450be3f1ed40a930690d951ef3932687cc1892'

function part(source: string, key: string, size: number, sha256: string) {
  return { key, file: source === trocr ? `trocr/${key}` : key, urls: [`${source}/${key}`], size, sha256, data: true }
}

export const manga: Tool = {
  kind: 'manga',
  name: 'Magi v2 漫画拆解',
  model: 'magi-v2',
  output: 'image',
  maxInputs: 15,
  hardware: 'either',
  vram: 5,
  ram: 8,
  licence: {
    name: 'Magi v2 非商业许可',
    commercial: false,
    url: 'https://huggingface.co/ragavsachdeva/magiv2#license-and-citation',
  },
  terms:
    'Magi v2 由牛津大学 Ragav Sachdeva 等发布，限个人、研究、非商业和非营利用途。商业或其他用途须事先联系作者另行取得许可：https://ragavsachdeva.github.io/ 。安装会从 https://huggingface.co/ragavsachdeva/magiv2 下载固定版本的权重及推理代码，并从 https://huggingface.co/microsoft/trocr-base-printed 下载文字处理配置和词表，校验后在本机运行。TrOCR 模型卡未单列许可。请确认已阅读相关条款，有权使用上述文件、漫画和角色参考图；确认不等于取得商业授权。',
  note: '按输入页序、页内从右到左拆分。绿框为分格，蓝框为角色，橙框为对白；编号从 1 开始，问号表示姓名不明。OCR 主要适用于英文，竖排和中日文可能误读。分格、角色及说话人均为推测，请核对。',
  errors: {
    20: '漫画或角色图片尺寸不合适，请使用宽高各 10–8192 像素且总像素不超过 4096 × 4096 的图片。',
    21: '漫画检测结果过多，请分批处理或裁切页面。每页各类框最多 128 个，每条对白最多 1000 字，整批最多 65536 字。',
  },
  files: [
    {
      key: 'weights',
      file: 'magiv2.pt',
      urls: [`${magi}/pytorch_model.bin`],
      size: 2_063_693_064,
      sha256: '56392403204d3a4cca38694a3a260a6929d741869d802d6b14de35b4eab4c4b8',
    },
    part(magi, 'config.json', 13_383, 'd55b3b0b6c16d61c97c4afd79b0d0e9b2371a4a3442f7dbef2ff838cb089e19f'),
    part(magi, 'configuration_magiv2.py', 1_696, '28e65be99f4287dea300a49ae65ced263054b756113d1f37baf8f1b0fd94e72b'),
    part(magi, 'modelling_magiv2.py', 40_723, '1188ebcb84985fe812e222e51bf0889c586bdbe6f2913f7cbefaf43ffe74e6de'),
    part(magi, 'processing_magiv2.py', 10_060, '2ff8e760e65848ee5d02eaca84ce24381ced97e4cbcf26d2f838d05362a946a8'),
    part(magi, 'utils.py', 16_433, 'ea9d9182ee2d02f8dba1cca634dfc3e3528bab50de9e9efa286822ac5ee3195f'),
    part(trocr, 'preprocessor_config.json', 224, '2fcc0da9466ee00be0403b26027373039e032820ebac409e207b32e52e52119d'),
    part(trocr, 'tokenizer_config.json', 1_118, '5a1356884c6ae736a621841535264ba7c5bebd52f169258add2c48fcbb32d50a'),
    part(trocr, 'special_tokens_map.json', 772, 'c611b1f7d416eb001ee4f293d903ea8c88e703463f1d403f1866a0352743fd00'),
    part(trocr, 'merges.txt', 456_318, '1ce1664773c50f3e0cc8842619a93edc4624525b728b188a9e0be33b7726adc5'),
    part(trocr, 'vocab.json', 898_822, '06b4d46c8e752d410213d9548eb27a54db70fda0319b6271fb8d59dead5e1cab'),
  ],
}
