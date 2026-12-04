/**
 * 本机连接, in 通用: the loopback port the shell starts the kernel on, which the browser extension and agents' HTTP
 * configs keep. Only the shell has one; a kernel run from the command line listens where its `--port` says, so a page in
 * a browser shows the port's field marked as the desktop app's.
 */
import { useEffect, useState } from 'react'
import type { LocalPort } from '../../../shared/shell'
import * as act from '../../actions'
import { shell } from '../../shell'
import { DesktopOnly, Status } from '../../ui/labels'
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
  return <Status tone="warn">{`端口 ${local.asked} 被占用，这次使用 ${local.listening}`}</Status>
}

function portNote({ port, asked, listening }: LocalPort): string {
  if (port !== asked) return `重新打开应用后改用 ${port}。`
  if (listening !== asked)
    return `浏览器扩展需要按新端口重新配对，外部 Agent 的配置也要改用新端口。关掉占用 ${asked} 的程序后重新打开应用，就会回到 ${asked}。`
  return '1024 到 65535 之间，重新打开应用后生效。'
}

export function LocalConnection() {
  const [local, change] = useLocalPort()
  if (shell && !local) return null
  return (
    <Group title="本机连接" note="浏览器扩展和外部 Agent 通过这个端口连接这台电脑上的 PiCreation，每次请求仍要令牌。">
      <Row label="端口" note={local && portNote(local)} detail={local && <PortTaken local={local} />}>
        {local ? (
          <PortInput value={local.port} label="本机端口" onChange={change} />
        ) : (
          <DesktopOnly look="pref-input port-field" label="本机端口" why="命令行启动的内核用 --port 指定端口" />
        )}
      </Row>
    </Group>
  )
}
