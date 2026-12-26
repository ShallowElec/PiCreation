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
  | 'h3-direct-audio'
  | 'h3-ref-audio'
  | 'h3-ref-video'
export type Available = ReadonlySet<Pack>

export interface H3Features {
  direct: boolean
  reference: boolean
  audio: boolean
  video: boolean
  problem?: string
}

export interface Execution {
  ctx: PluginContext
  request: GenerateRequest
  job: JobContext
  command: string
  root: string
  seed: number
  cpu: boolean
}
