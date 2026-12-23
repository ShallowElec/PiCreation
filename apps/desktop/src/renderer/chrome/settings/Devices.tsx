/**
 * 我的设备, on a server: the person's own devices signed in to it, this one marked, each of which they can sign out; and
 * a code for adding another, which the new device types at the server's address under 我已有账号, or a desktop app
 * with that address in 加入同事的服务器, and which a page of theirs then lets in (`joinAsk`), this one beside the code
 * while it waits. The server's owner sees everyone's devices in 成员 instead.
 */
import { useEffect, useState, type ComponentType } from 'react'
import type { DeviceInfo, DeviceKind } from '@picreation/kernel/shared/gateway'
import * as act from '../../actions'
import { AskCard, useClaimAsks } from '../../ask/AskCard'
import { isJoin } from '../../ask/asks'
import { gateway, onGateway, onGatewayOpen, selfSigned } from '../../gateway'
import { signOut } from '../../shell'
import { Globe, IconButton, Monitor, Plugin, Revoke } from '../../icons'
import type { Store } from '../../store'
import { Chip, Stat } from '../../ui/labels'
import { PairCode } from './Remote'
import { Foot, Group, Row, timeLeft } from './primitives'
import { dateTime } from '../../labels'

const KINDS: Record<DeviceKind, { name: string; Icon: ComponentType }> = {
  browser: { name: '浏览器', Icon: Globe },
  desktop: { name: '桌面应用', Icon: Monitor },
  extension: { name: '浏览器扩展', Icon: Plugin },
}

export function Devices({ store }: { store: Store }) {
  const [devices, setDevices] = useState<DeviceInfo[] | null>(null)
  const [removing, setRemoving] = useState<string | null>(null)
  useEffect(() => {
    const read = () => void gateway['devices.list']().then(setDevices, act.failed)
    // A change told while the stream was down is lost, so the list is read again when it is back.
    const stops = [onGateway('devices', setDevices), onGatewayOpen(read)]
    read()
    return () => stops.forEach((stop) => stop())
  }, [])
  if (!devices) return null
  const remove = ({ id, current }: DeviceInfo) => {
    setRemoving(null)
    // A desktop window signs its own device out through the shell, as 移除 in the 服务器 place does: that also forgets
    // the server, which would otherwise stay listed with a revoked token, and goes back to 本机. A browser's page goes to
    // the server's root, which says the device was removed and leads to pairing again.
    if (current && signOut) return void signOut().catch(act.failed)
    void gateway['devices.remove'](id)
      .then(() => {
        if (!current) return
        // As the server tells the page, which goes before it hears that.
        store.set({ signedOut: 'removed' })
        location.assign('/')
      })
      .catch(act.failed)
  }
  return (
    <>
      <Group title="已登录的设备">
        <ul className="library">
          {devices.map((d) => {
            const { name, Icon } = KINDS[d.kind]
            return (
              <li key={d.id} className="library-item">
                <div className="library-text">
                  <span className="library-name">
                    {d.name}
                    <Chip icon={<Icon />}>{name}</Chip>
                    {d.current && <Chip tone="accent">本设备</Chip>}
                  </span>
                  <span className="library-facts">
                    <Stat label="上次使用">{dateTime(d.lastSeen)}</Stat>
                    <Stat label="地址" mono>
                      {d.lastAddress}
                    </Stat>
                  </span>
                </div>
                {removing === d.id ? (
                  <span className="links">
                    <button className="link bad" onClick={() => remove(d)}>
                      确认移除
                    </button>
                    <button className="link quiet-link" onClick={() => setRemoving(null)}>
                      取消
                    </button>
                  </span>
                ) : (
                  <IconButton label="移除" small onClick={() => setRemoving(d.id)}>
                    <Revoke />
                  </IconButton>
                )}
              </li>
            )
          })}
        </ul>
      </Group>
      <AddDevice store={store} count={devices.length} />
      <Foot text="移除后，该设备立即退出，要再次加入需重新配对；移除本设备会让这个页面退出。">{null}</Foot>
    </>
  )
}

/**
 * 添加设备: a six-digit code while it waits to be typed, with the time it has left, and beside it the fingerprints of a
 * certificate the server made itself: its key's, which a desktop app checks and pins as an invite's, and the
 * certificate's SHA-256, which a browser shows. The device that typed it asks to join right here. It goes once it
 * lapses, or once a device more than when it was made is signed in, as one that used it is.
 */
function AddDevice({ store, count }: { store: Store; count: number }) {
  const [code, setCode] = useState<{
    code: string
    expiresAt: number
    count: number
    shown: { spki: string; certificate: string } | null
  } | null>(null)
  const [now, setNow] = useState(Date.now)
  const left = code ? Math.max(0, code.expiresAt - now) : 0
  const waiting = code !== null && left > 0 && count <= code.count
  useEffect(() => {
    if (!waiting) return
    const tick = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(tick)
  }, [waiting])
  const start = () =>
    void Promise.all([gateway['devices.pairStart'](), selfSigned()]).then(([made, shown]) => {
      setNow(Date.now())
      setCode({ ...made, count, shown })
    }, act.failed)
  if (!waiting)
    return (
      <Group title="添加设备">
        <Row label="配对码" note="5 分钟内有效，仅限一次。">
          <button className="link" onClick={start}>
            生成配对码
          </button>
        </Row>
      </Group>
    )
  return (
    <Group
      title="添加设备"
      note={`在新设备的浏览器里打开 ${location.origin}，选「我已有账号」，或在桌面应用的「加入同事的服务器」里填这个地址，输入配对码，然后在这里允许它加入。`}
    >
      <Row
        label="配对码"
        note={`${timeLeft(Math.ceil(left / 1000))}后失效`}
        detail={
          <span className="library-facts">
            <PairCode code={code.code} />
            {code.shown && (
              <>
                <Stat label="桌面应用指纹" mono>
                  {code.shown.spki}
                </Stat>
                <Stat label="浏览器 SHA-256 指纹" mono>
                  {code.shown.certificate}
                </Stat>
              </>
            )}
          </span>
        }
      >
        <button className="link" onClick={start}>
          重新生成
        </button>
      </Row>
      <Join store={store} />
    </Group>
  )
}

/** A device asking to join, asked here while a code waits rather than in the corner, beside the code it typed. */
export function Join({ store }: { store: Store }) {
  useClaimAsks(isJoin)
  return <AskCard store={store} only={isJoin} />
}
