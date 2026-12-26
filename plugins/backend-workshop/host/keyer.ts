import release from '../python/keyer/release.json' with { type: 'json' }
import type { Tool } from './workshop.ts'

export const keyer: Tool = {
  kind: 'keyer',
  name: 'CorridorKey 2.0 绿幕抠像',
  model: 'corridorkey-2-0',
  output: 'video',
  maxInputs: 2,
  hardware: 'cuda',
  vram: 4,
  vramFor: ({ width, height }) => (width * height > 2560 * 1440 ? 6 : 4),
  ram: 16,
  bf16: true,
  licence: {
    name: 'Corridor Key Licence 2.0（附加条款）',
    commercial: false,
    url: 'https://github.com/nikopueringer/CorridorKey2.0/blob/485f5e9ab759ead6138cc990776184b59d6ea971/LICENSE',
  },
  terms:
    'CorridorKey 2.0 由 Zachary Harris、Niko 和 Corridor Digital 合作开发，版权归 Corridor Digital LLC。适用 CC BY-NC-SA 4.0 及优先适用的附加条款。合规处理的作品归你，可商用。不得重打包、转售、再分发工具、代码或权重，不得收费提供访问、API 或推理服务。公开衍生版本须免费、醒目标明 CorridorKey 并按相同或实质等同条款共享。商业软件或推理服务集成须事先取得书面协议：contact@corridordigital.com。机构及控制、受控或同受控制的关联实体上财年总营收超过 2000 万美元，须在下载使用前为每名使用者购买席位：https://corridorkey.com 。' +
    '确认后从 https://github.com/nikopueringer/CorridorKey2.0 和各原发布方下载并在本机运行固定版本的代码与权重。另须遵守 NVIDIA C-RADIO 的 NVIDIA Open Model License（https://huggingface.co/nvidia/C-RADIOv4-SO400M ）、MoGe 与 utils3d 的 MIT、DINOv2 的 Apache-2.0 和 Google DeepMind RVM 权重的 CC BY 4.0。请确认已阅读并符合全部许可和席位条件；确认不代表购买或取得授权。',
  note: '原分辨率绿幕、蓝幕抠像。需支持 BF16 的 NVIDIA RTX 30 系列或更新显卡，1440p 以内至少 4 GB 显存，4K 至少 6 GB。低显存模式分阶段处理，会占用更多临时磁盘空间。',
  errors: {
    20: 'CorridorKey 缓存空间不足，请释放临时磁盘空间或缩短视频。',
    21: 'CorridorKey 处理超过 1440p 的视频需要至少 6 GB 显存，请缩小分辨率或更换显卡。',
  },
  files: [
    ...Object.entries(release.artifacts).map(([key, part]) => ({ key, ...part })),
    ...Object.entries(release.radio).map(([key, part]) => ({
      key,
      ...part,
      file: `cradio/${key}`,
      urls: [release.radioUrl + key],
      data: true,
    })),
  ],
}
