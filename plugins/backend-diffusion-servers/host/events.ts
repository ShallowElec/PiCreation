import { object, type Json } from './server.ts'

/** Multimodal.cpp sends one JSON event per step or download update. The final line can hold a whole MP4. */
export async function* events(response: Response): AsyncGenerator<Json> {
  if (!response.body) throw new Error('Multimodal.cpp 没有返回事件流，请检查服务版本')
  const decoder = new TextDecoder()
  let tail = ''
  let data = ''
  for await (const chunk of response.body) {
    const text = decoder.decode(chunk, { stream: true })
    let start = 0
    for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
      const line = (tail + text.slice(start, end)).trimEnd()
      start = end + 1
      tail = ''
      if (line.startsWith('data:')) data += (data ? '\n' : '') + line.slice(5).trimStart()
      if (line || !data) continue
      let event: unknown
      try {
        event = JSON.parse(data)
      } catch {
        // A native JSON parse error can quote part of the user's content.
        throw new Error('Multimodal.cpp 返回的事件不完整，请检查服务日志')
      }
      if (!object(event)) throw new Error('Multimodal.cpp 返回的事件格式无效，请检查服务版本')
      data = ''
      yield event
    }
    tail += text.slice(start)
  }
  if (data || tail.trim()) throw new Error('Multimodal.cpp 的事件流提前中断，请检查服务日志')
}
