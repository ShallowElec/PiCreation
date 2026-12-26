/**
 * The words for what each capability does, which a provider's refusals and the kernel's both use. It imports only types,
 * so the kernel takes it on its own: the rest of the kit uses `.ts` import paths that the app's other builds refuse.
 */
import type { Capability, KnownCapability } from '@picreation/plugin-api'

/** What each known task does, as words for the user that finish 「模型」不能… */
const VERBS: Record<KnownCapability, string> = {
  'text-to-image': '根据提示词生成图片',
  'image-to-image': '从底图生成',
  inpaint: '局部重绘',
  outpaint: '扩图',
  upscale: '放大图片',
  references: '使用参考图',
  control: '用 ControlNet 构图',
  'text-to-video': '根据提示词生成视频',
  'image-to-video': '从首帧生成视频',
  'last-frame': '按首尾帧生成视频',
  'video-extend': '延长视频',
  'text-to-audio': '生成声音',
  'remove-background': '抠图',
  segment: '选出物体',
  erase: '擦除',
  depth: '生成深度图',
  'instruct-edit': '指令编辑',
  'camera-angle': '换机位',
  'video-interpolate': '给视频补帧',
  'video-upscale': '放大视频',
  'video-to-audio': '给视频配音效',
  'text-to-speech': '朗读文字',
  'isolate-speech': '提取人声',
  'restore-audio': '修复音频',
  'video-caption': '生成视频字幕',
}

/** What `capability` does, in words for the user; a task the app does not know is named as it is. */
export function capabilityVerb(capability: Capability): string {
  return Object.hasOwn(VERBS, capability) ? VERBS[capability as KnownCapability] : `执行「${capability}」`
}
