/**
 * 本机连接, in 通用: the loopback port the shell starts the kernel on, which the browser extension and agents' HTTP
 * configs keep. Only the shell has one; a kernel run from the command line listens where its `--port` says, so a page in
 * a browser shows the port's field marked as the desktop app's. A server's page does not show it (`General`).
 */
import { useEffect, useState } from 'react'
import type { LocalPort } from '../../../shared/shell'
import * as act from '../../actions'
import { shell } from '../../shell'
import { Unavailable, Status } from '../../ui/labels'
import { Group, PortInput, Row } from './primitives'

/** The shell's kernel port, null in a browser and until the shell answers, and how to set it for the next launch. */
export function useLocalPort(): [LocalPort | null, (port: number) => void] {
  const [local, setLocal] = useState<LocalPort | null>(null)
  useEffect(() => void shell?.localPort().then(setLocal, act.failed), [])
  return [local, (port) => void shell?.setLocalPort(port).then(setLocal, act.failed)]
}

/** Shown while the kernel listens elsewhere than it asked, since what kept the asked port then fails to connect. */
export function PortTaken({ local }: { local: LocalPort }) {
  if (local.listening === local.asked) return null
  return <Status tone="warn">{`端口 ${local.asked} 被占用`}</Status>
}

function portNote({ port, asked, listening }: LocalPort): string {
  if (port !== asked) return `重新打开应用后改用 ${port}。`
  if (listening !== asked) return `扩展与外部 Agent 需改用 ${listening}；关闭占用 ${asked} 的程序后重启即可恢复。`
  return '1024–65535，重启应用后生效。'
}

export function LocalConnection() {
  const [local, change] = useLocalPort()
  if (shell && !local) return null
  return (
    <Group title="本机连接" note="浏览器扩展和外部 Agent 经此端口连接 PiCreation，每次请求需访问令牌。">
      <Row label="端口" note={local && portNote(local)} detail={local && <PortTaken local={local} />}>
        {local ? (
          <PortInput value={local.port} label="本机端口" onChange={change} />
        ) : (
          <Unavailable look="pref-input port-field" label="本机端口" why="命令行启动时用 --port 指定" />
        )}
      </Row>
    </Group>
  )
}
