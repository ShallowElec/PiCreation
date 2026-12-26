import type { Tool } from './workshop.ts'

export const grade: Tool = {
  kind: 'grade',
  name: 'NLUT · 参考调色',
  model: 'nlut-336999',
  output: 'both',
  maxInputs: 2,
  hardware: 'either',
  vram: 3,
  ram: 4,
  licence: {
    name: 'NLUT 算法 MIT · VGG-19 CC BY 4.0 · 权重商用需另行确认',
    commercial: false,
    url: 'https://github.com/semchan/NLUT/blob/66e271dd5740282d1b0f16d42ed5ca3f763ce818/LICENSE',
  },
  terms:
    'NLUT（https://github.com/semchan/NLUT）算法采用 MIT 许可，分发代码须保留版权和许可声明。作者未单独说明预训练权重的商用授权，取得明确授权前请勿商用或转发权重。内含牛津大学 Simonyan、Zisserman 的 VGG-19 特征提取层，分享或改编须署名、注明修改及许可 https://creativecommons.org/licenses/by/4.0/ 。' +
    '安装会从作者公开的 Google 云端硬盘下载 336999_style_lut.pth，因文件较大，Google 未做病毒扫描。应用会校验 SHA-256。请确认你有权使用该模型、原素材和参考图。',
  note: '在本机用原图或视频首帧与参考图拟合调色表，整段视频共用一张表。复用已存调色表不需要参考图。',
  files: [
    {
      key: 'nlut',
      file: '336999_style_lut.pth',
      urls: ['https://drive.usercontent.google.com/download?id=1tVO0GFa5GeuuXmvPHq9iYpfwSObrUMiv&export=download&confirm=t'],
      size: 236_254_785,
      sha256: 'b8c9bbb765e00ea047399cd0c21b557cc7c839042ff92024777b284e5515c828',
    },
  ],
}
