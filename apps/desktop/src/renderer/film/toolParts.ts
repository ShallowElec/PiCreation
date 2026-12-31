/**
 * What 「AI 工具」 beside the cut offers, sorted by what a person wants to do. Three runners carry the tools out, each with
 * one job at a time and its own way to a preview or a consent: `create` (Creation.tsx), `finish` (Finishing.tsx) and
 * `studio` (Production.tsx).
 */
import type { Store } from '../store'

const runners = {
  create: ['素材', '补画面', '预告片', '配音', '文本', '节奏'],
  finish: ['全片调整', '质检', '偏好'],
  studio: ['导演', '角色配音', '音效', '画面', '声音', '对白', '审片', '逐集制作', '章节', '导入导出'],
} as const
export type Runner = keyof typeof runners
export type ToolOf<R extends Runner> = (typeof runners)[R][number]
export type AiTool = ToolOf<Runner>

export const parts = {
  生成: ['导演', '素材', '补画面', '预告片', '配音', '角色配音', '音效', '偏好'],
  修整: ['文本', '节奏', '画面', '声音', '对白', '全片调整', '质检', '审片'],
  批量: ['逐集制作', '章节', '导入导出'],
} as const satisfies Record<string, readonly AiTool[]>
export type Part = keyof typeof parts

const has = (tools: readonly AiTool[], tool: AiTool) => tools.includes(tool)
export const runs = <R extends Runner>(runner: R, tool: AiTool): tool is ToolOf<R> => has(runners[runner], tool)
export const partOf = (tool: AiTool) => (Object.keys(parts) as Part[]).find((part) => has(parts[part], tool))!

/** The tool of `part` used last, of `used`, the last first. */
export const lastIn = (part: Part, used: readonly AiTool[]): AiTool => used.find((tool) => has(parts[part], tool)) ?? parts[part][0]

export function chooseTool(store: Store, tool: AiTool): void {
  store.set({ aiTools: [tool, ...store.state.aiTools.filter((one) => one !== tool)] })
}
