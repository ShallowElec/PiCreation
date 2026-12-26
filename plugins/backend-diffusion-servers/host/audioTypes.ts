import type { GenerateRequest, JobContext, PluginContext } from '@picreation/plugin-api'

export type AudioId = 'kokoro' | 'qwen3-tts' | 'controlfoley' | 'dbs-tiger' | 'overtone'

export interface AudioRun<Id = AudioId> {
  ctx: PluginContext
  request: GenerateRequest
  job: JobContext
  id: Id
  model: string
  command: string
  device: string
}
