import type { Tool } from './workshop.ts'

const source = 'https://huggingface.co/litert-community/MediaPipe-PoseLandmarker-Lite'
const revision = '105f65fd3484e46a25fe517a3722932d4392083c'

export const scene3d: Tool = {
  kind: 'scene3d',
  name: '3D 场景与动作迁移',
  model: 'stage-pose-v1',
  output: 'both',
  maxInputs: 13,
  hardware: 'cpu',
  ram: 8,
  licence: {
    name: 'MediaPipe Apache-2.0 · Blender GPL-3.0-or-later',
    commercial: true,
    url: `${source}/blob/${revision}/README.md#license-and-citation`,
  },
  terms:
    '从 Google 或其官方模型仓库下载 MediaPipe Pose Landmarker Lite（FP16 v1），校验后在本机运行。模型及 MediaPipe 采用 Apache 2.0 许可，可商用；再分发须附许可、保留相关声明并标明修改。' +
    '请阅读 MediaPipe 使用与隐私条款（含性能和用量统计说明）：https://developers.google.com/edge/mediapipe/legal/tos 。' +
    '渲染环境另行安装 Blender（bpy，GPL 3.0 或更高版本）。再分发软件须遵守其源码和许可要求，渲染作品本身不因此适用 GPL。请确认有权使用模型、贴图和视频，并已取得出镜者同意。',
  note: '本机 CPU 渲染图片或无声视频，保留场景 GLB。动作迁移仅适合未绑定的直立人形模型。请用固定机位的单人全身视频，首帧须看清人物。位移按画面估算，视频结束后保持最后姿势。',
  errors: {
    30: '无法读取 3D 模型，请改用画布中完整的自包含 GLB 模型。',
    31: '模型缺少有效几何体，请检查模型尺寸或重新生成。',
    32: '场景导出失败或超过 96 MiB，请减少模型数量或降低贴图分辨率。',
    33: '本机 CPU 渲染失败，请降低画面分辨率并检查可用内存和磁盘空间。',
    34: '无法加载 Blender，请在「引擎与平台」中修复 3D 场景运行环境。',
    40: '首帧未识别到完整人物，请裁掉片头或换用单人全身视频。',
    41: '无法连续识别人物动作，请缩短视频或换用全身清晰、遮挡较少的片段。',
    42: '动作视频中检测到多个人物，请裁切画面或换用单人视频。',
    43: '无法加载姿态识别组件。请修复场景运行环境；Linux 还需安装系统 OpenGL ES 库（libGLESv2）。',
    45: '仅支持未绑定的静态模型，请选择原始人物模型。',
    46: '请使用有厚度的直立人物模型，检查关节是否重合或偏离模型。',
  },
  files: [
    {
      key: 'pose',
      file: 'pose_landmarker_lite.task',
      data: true,
      urls: [
        'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task',
        `${source}/resolve/${revision}/pose_landmarker_lite.task`,
      ],
      size: 5_777_746,
      sha256: '59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a',
    },
  ],
}
