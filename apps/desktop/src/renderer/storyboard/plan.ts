/** The request can be copied into an external coding Agent without authorizing any project change. */
export function agentRequest(script: string): string {
  return `请用 PiCreation 的 picreation-shot-list Skill 把下面剧本拆成可编辑分镜。不要生成媒体、修改项目或加入风格偏好。保留剧本中的对白、顺序和空白。用 Markdown 横向表返回，第一行是 Shot 和镜号，随后使用 Source、Action、People、Scene、Sound、Duration、References 行。References 只写可见物和参考图状态，不要猜测已有资产。\n\n剧本：\n${script.trim()}`
}

/** A scoped MCP handoff. It contains the chosen source only, never the rest of the script or local project details. */
export function agentSelectionRequest({
  episodeId,
  scene,
  anchor,
  source,
}: {
  episodeId: string
  scene: string
  anchor: { start: number; end: number }
  source: string
}): string {
  const args = JSON.stringify({ episodeId, scene, anchor })
  return `请通过 PiCreation MCP 仅处理以下选区。先调用 read_story（无参数）核对当前剧集，再用下面参数调用 read_story。核对返回的 source 与复制的原文完全一致；只使用选区内的完整镜头和返回的参考。随后仅调用 suggest_storyboard 回写候选。不要生成媒体，不要修改现有剧本或分镜。\n\nread_story 参数：\n\`\`\`json\n${args}\n\`\`\`\n\n已选原文：\n${source}`
}
