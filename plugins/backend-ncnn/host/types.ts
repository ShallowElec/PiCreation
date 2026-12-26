import type { GenerateRequest, JobContext, PluginContext } from '@picreation/plugin-api'

export type Tool = 'zimage' | 'qwenimage' | 'h3image' | 'h3' | 'rife' | 'realesrgan' | 'realcugan'
export type Pack =
  | 'z-image-turbo'
  | 'z-image'
  | 'z-image-control'
  | 'z-image-control-tile'
  | 'qwenimage21'
  | 'qwenimage21-turbo'
  | 'qwen-control'
  | 'h3image'
  | 'h3'
  | 'h3-ref'
export type Available = ReadonlySet<Pack>

export interface Execution {
  ctx: PluginContext
  request: GenerateRequest
  job: JobContext
  command: string
  root: string
  seed: number
  cpu: boolean
}
