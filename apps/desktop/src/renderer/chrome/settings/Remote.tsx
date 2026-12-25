/**
 * 远程访问, in 通用: whether other devices may open this canvas, pairing a new one, and the devices that may. Only the shell
 * turns it on or makes a code, each after it asked natively; in a browser both show where they would be, unavailable.
 */
import { useCallback, useEffect, useState } from 'react'
import type { RemoteSettings, RemoteState } from '@picreation/kernel/shared/admin'
import { ROLES, type Principal, type Scope } from '@picreation/kernel/shared/auth'
import type { Shell } from '../../../shared/shell'
import * as act from '../../actions'
import { api } from '../../bridge'
import { Choice } from '../../canvas/controls'
import { Copy, IconButton, Revoke } from '../../icons'
import { jump } from '../../places/places'
import { pickPath, shell } from '../../shell'
import type { Store } from '../../store'
import { toast } from '../../toast'
import { Chip, Stat, Unavailable } from '../../ui/labels'
import { copyLink } from '../ExportCard'
import { Switch } from '../../ui/inputs'
import { Foot, Group, PortInput, Row, timeLeft } from './primitives'
import { dateTime } from '../../labels'

type Security = Shell['security']

const ROLE_OPTIONS = [
  { value: 'editor', label: '可编辑' },
  { value: 'viewer', label: '仅查看' },
]

const EXPIRIES = [
  { value: '1', label: '1 天' },
  { value: '7', label: '7 天' },
  { value: '30', label: '30 天' },
  { value: 'never', label: '永久' },
]

export const SCOPE_LABELS: Record<Scope, string> = {
  view: '查看',
  edit: '修改',
  run: '生成',
  own: '个人',
  admin: '管理',
  sites: '模型网站',
}

const same = (a: readonly Scope[], b: readonly Scope[]) => a.length === b.length && a.every((s) => b.includes(s))

/** What a device may do, by its role's name when its scopes are one's. */
function roleOf({ scopes }: Principal): string {
  if (same(scopes, ROLES.editor)) return '可编辑'
  if (same(scopes, ROLES.viewer)) return '仅查看'
  if (same(scopes, ROLES.owner)) return '全部权限'
  return scopes.map((s) => SCOPE_LABELS[s]).join('、')
}

/** When a device or token was last used and until when it holds, each under its name. */
export function When({
  principal: { lastUsedAt, expiresAt },
  now,
}: {
  principal: Pick<Principal, 'lastUsedAt' | 'expiresAt'>
  now: number
}) {
  return (
    <span className="library-facts">
      <Stat label="上次使用">{lastUsedAt === undefined ? '尚未使用' : dateTime(lastUsedAt)}</Stat>
      <Stat label="有效期至">{expiresAt === null ? '永久有效' : expiresAt <= now ? '已过期' : dateTime(expiresAt)}</Stat>
    </span>
  )
}

/** Whose access it is: the person's own other devices, on their account and keys; a team has a server of its own. */
const OWN_DEVICES = '你自己的其他设备打开访问地址、输入配对码即可进入这个画布，用的是你的账号和密钥。'

export function Remote({ store }: { store: Store }) {
  return shell ? <RemoteSettings store={store} security={shell.security} /> : <InTheDesktopApp />
}

/**
 * In a browser, the switch and pairing where the desktop app has them, greyed with 需桌面版: only the shell asks
 * natively before either, which a page and a plugin's code cannot answer for the person.
 */
function InTheDesktopApp() {
  return (
    <>
      <Group title="远程访问">
        <Row label="允许其他设备访问" note={`开启后，${OWN_DEVICES}`}>
          <Unavailable look="ui-switch" label="允许其他设备访问" why="在桌面应用里开启">
            <span className="ui-switch-thumb" />
          </Unavailable>
        </Row>
      </Group>
      <Group title="连接新设备">
        <Row label="配对码" note="5 分钟内有效，仅限一次。">
          <Unavailable look="link" why="在桌面应用里配对">
            生成配对码
          </Unavailable>
        </Row>
      </Group>
    </>
  )
}

function RemoteSettings({ store, security }: { store: Store; security: Security }) {
  const [state, setState] = useState<RemoteState | null>(null)
  // Counts the answers, so the port field shows the served port again after a refused or cancelled change.
  const [answers, setAnswers] = useState(0)
  const [devices, setDevices] = useState<Principal[]>([])
  const [revoking, setRevoking] = useState<string | null>(null)
  const answered = useCallback((next: RemoteState) => {
    setState(next)
    setAnswers((n) => n + 1)
  }, [])
  // Agents' tokens are the 外部 Agent section's.
  const refresh = useCallback(() => void api.devices().then((all) => setDevices(all.filter((d) => d.kind !== 'agent')), act.failed), [])
  useEffect(() => {
    void security.remote().then(answered, act.failed)
    refresh()
  }, [security, answered, refresh])
  if (!state) return null

  const change = (patch: Partial<RemoteSettings>) =>
    void security.setRemote(patch).then(answered, (error: unknown) => {
      act.failed(error)
      void security.remote().then(answered, act.failed)
    })
  const pickTls = async () => {
    const cert = await pickPath('file', '选择证书文件（PEM）', ['pem', 'crt', 'cer'])
    if (!cert) return
    const key = await pickPath('file', '选择私钥文件（PEM）', ['pem', 'key'])
    // The certificate alone was chosen in the first dialog, so leaving the second must not look as if it took.
    if (!key) {
      toast('没有选择私钥，证书未更改')
      return
    }
    change({ tls: { cert, key } })
  }

  return (
    <>
      <Group title="远程访问">
        <Row label="允许其他设备访问" note={`开启后，${OWN_DEVICES}开启前会再次确认。`}>
          <Switch checked={state.enabled} label="允许其他设备访问" onChange={(enabled) => change({ enabled })} />
        </Row>
        <Row label="和同事一起用" note="同事各用自己的账号和密钥，在「服务器」里开放。">
          <button className="link" onClick={() => jump(store, { place: 'servers' })}>
            打开服务器
          </button>
        </Row>
        <Row label="端口" note="1024–65535">
          <PortInput key={answers} value={state.port} label="端口" onChange={(port) => change({ port })} />
        </Row>
        <Row
          label="证书"
          note="选择证书与私钥（PEM）后改用 HTTPS，续期后自动生效。"
          detail={
            state.tls && (
              <>
                <span className="path">{state.tls.cert}</span>
                <span className="path">{state.tls.key}</span>
              </>
            )
          }
        >
          <span className="links">
            <button className="link" onClick={() => void pickTls().catch(act.failed)}>
              {state.tls ? '更换…' : '选择…'}
            </button>
            {state.tls && (
              <button className="link quiet-link" onClick={() => change({ tls: null })}>
                移除
              </button>
            )}
          </span>
        </Row>
        {state.urls.length > 0 && (
          <Row
            label="访问地址"
            detail={state.urls.map((url) => (
              <span key={url} className="path-row">
                <span className="path">{url}</span>
                <button className="link" onClick={() => void copyLink(url)}>
                  复制
                </button>
              </span>
            ))}
          />
        )}
      </Group>
      {state.enabled && <Pairing security={security} devices={devices} refresh={refresh} />}
      <Group title="已连接的设备">
        {devices.length === 0 ? (
          <Row label="尚无设备" note="配对后的设备列在这里，可以随时撤销。" />
        ) : (
          <ul className="library">
            {devices.map((d) => (
              <li key={d.id} className="library-item">
                <div className="library-text">
                  <span className="library-name">
                    {d.name}
                    <Chip>{roleOf(d)}</Chip>
                  </span>
                  <When principal={d} now={Date.now()} />
                </div>
                {revoking === d.id ? (
                  <span className="links">
                    <button
                      className="link bad"
                      onClick={() => {
                        setRevoking(null)
                        void api.revokeDevice(d.id).catch(act.failed).then(refresh)
                      }}
                    >
                      确认撤销
                    </button>
                    <button className="link quiet-link" onClick={() => setRevoking(null)}>
                      取消
                    </button>
                  </span>
                ) : (
                  <IconButton label="撤销" small onClick={() => setRevoking(d.id)}>
                    <Revoke />
                  </IconButton>
                )}
              </li>
            ))}
          </ul>
        )}
      </Group>
      <Foot text="撤销后，该设备立即断开，需要重新配对才能再次进入。">{null}</Foot>
    </>
  )
}

/** How often, in ms, the device list is read while a code waits: no event says a code was redeemed. */
const LOOK_MS = 2000

/**
 * A pairing code while it waits to be typed: `start` makes one with `make` (null when the user declined) and keeps it;
 * `clock` is the time it has left in words (4 分 59 秒), null once it expired; `joined` is the device that redeemed it,
 * found by `refresh` reading `devices` again while the code waits.
 */
export function usePairingCode(devices: Principal[], refresh: () => void) {
  const [code, setCode] = useState<{ code: string; expiresAt: number; since: number } | null>(null)
  const [now, setNow] = useState(Date.now)
  const left = code ? Math.max(0, code.expiresAt - now) : 0
  const joined = code ? devices.find((d) => d.kind === 'device' && d.createdAt >= code.since) : undefined
  const waiting = left > 0 && !joined
  useEffect(() => {
    if (!waiting) return
    const tick = setInterval(() => setNow(Date.now()), 1000)
    const look = setInterval(refresh, LOOK_MS)
    return () => {
      clearInterval(tick)
      clearInterval(look)
    }
  }, [waiting, refresh])
  const seconds = Math.ceil(left / 1000)
  return {
    code: code?.code,
    clock: left > 0 ? timeLeft(seconds) : null,
    joined,
    async start(make: () => Promise<{ code: string; expiresAt: number } | null>) {
      const since = Date.now()
      const made = await make()
      if (!made) return
      setNow(Date.now())
      setCode({ code: made.code, expiresAt: made.expiresAt, since })
    },
    clear: () => setCode(null),
  }
}

/** A six-digit code, a pairing's or, `label`led, an invite's, in two groups of three to be read across a room. */
export const PairCode = ({ code, label = '配对码' }: { code: string; label?: string }) => (
  <output className="pair-code" aria-label={label}>
    {code.slice(0, 3)} {code.slice(3)}
  </output>
)

function Pairing({ security, devices, refresh }: { security: Security; devices: Principal[]; refresh(): void }) {
  const [role, setRole] = useState<'editor' | 'viewer'>('editor')
  const [days, setDays] = useState('7')
  const { code, clock, joined, start, clear } = usePairingCode(devices, refresh)
  const make = () => security.pair({ role, ttlDays: days === 'never' ? null : Number(days) })
  // A code shown under a role or term it was not made with would say the wrong thing, so a change takes it away.
  const choose =
    <T,>(set: (v: T) => void) =>
    (v: T) => {
      set(v)
      clear()
    }

  return (
    <Group title="连接新设备" note={code && !joined ? '在新设备的浏览器中打开上面的访问地址，输入配对码。' : undefined}>
      <Row label="权限" note="可编辑的设备可以修改画布和生成图片；仅查看的设备只能查看。">
        <Choice value={role} options={ROLE_OPTIONS} onChange={choose((v: string) => setRole(v as 'editor' | 'viewer'))} />
      </Row>
      <Row label="有效期" note="到期后，设备需要重新配对。">
        <Choice value={days} options={EXPIRIES} onChange={choose(setDays)} />
      </Row>
      {!code ? (
        <Row label="配对码" note="5 分钟内有效，仅限一次。">
          <button className="link" onClick={() => void start(make).catch(act.failed)}>
            生成配对码
          </button>
        </Row>
      ) : (
        <Row
          label={joined ? `${joined.name} 已连接` : '配对码'}
          note={joined ? undefined : clock ? `${clock}后失效` : '已过期'}
          detail={!joined && clock && <PairCode code={code} />}
        >
          {joined ? (
            <button className="link" onClick={clear}>
              连接新设备
            </button>
          ) : (
            <span className="links">
              {clock && (
                <IconButton
                  label="复制配对码"
                  small
                  onClick={() => void navigator.clipboard.writeText(code).then(() => toast('已复制配对码'), act.failed)}
                >
                  <Copy />
                </IconButton>
              )}
              {/* The role and term chosen above, so a new code is one press away. */}
              <button className="link" onClick={() => void start(make).catch(act.failed)}>
                重新生成
              </button>
            </span>
          )}
        </Row>
      )}
    </Group>
  )
}
