/**
 * 允许局域网打开分享链接. A page that reaches the kernel at this machine's own address makes share links no other
 * machine can open. With the setting on, the kernel serves share links, and nothing else of it, on this machine's
 * addresses in the local network (`lanShare` in `shared/admin.ts`), and links are made on one of them. Only the desktop
 * app's shell turns it on, after asking natively; a browser on this machine shows the switch as the desktop app's.
 */
import { useEffect, useState, type ReactNode } from 'react'
import type { LanShareState } from '@picreation/kernel/shared/admin'
import { LOOPBACK_HOSTS } from '../../shared/external'
import * as act from '../actions'
import { Chip, MenuItem } from '../canvas/controls'
import { serverShell, shell } from '../shell'
import { Switch } from '../ui/inputs'
import { Unavailable } from '../ui/labels'

/**
 * Whether `hostname`, the page's by default, is this machine's own, so a link made from it works nowhere else: the page
 * then reached the kernel on this machine only.
 */
export const loopback = (hostname = location.hostname): boolean => LOOPBACK_HOSTS.includes(hostname)

const LABEL = '允许局域网打开分享链接'

/** The network address picked among several, kept while the page is open. */
let picked: string | undefined

export interface LanShare {
  /** Where share links start: the page's own address, or with share links on the network, the address picked there. */
  origin: string
  /** The setting as the kernel serves it; null until read, and where it does not apply. */
  state: LanShareState | null
  address: string | undefined
  pick(address: string): void
  set(enabled: boolean): void
}

/** The setting, read from the shell where the page reaches its own kernel at this machine's address. */
export function useLanShare(): LanShare {
  const [state, setState] = useState<LanShareState | null>(null)
  const [address, setAddress] = useState(picked)
  useEffect(() => {
    if (loopback() && shell) void shell.security.lanShare().then(setState, act.failed)
  }, [])
  const urls = state?.enabled ? state.urls : []
  const chosen = urls.find((url) => url === address) ?? urls[0]
  return {
    origin: chosen ? new URL(chosen).origin : location.origin,
    state,
    address: chosen,
    pick(url) {
      picked = url
      setAddress(url)
    },
    set(enabled) {
      if (!shell) return
      const { security } = shell
      void security.setLanShare(enabled).then(setState, (error: unknown) => {
        act.failed(error)
        void security.lanShare().then(setState, act.failed)
      })
    },
  }
}

/** One option as the place showing it lays it out: its name and control in a line, a sentence under them. */
type Line = (props: { label: string; note?: string; children: ReactNode }) => ReactNode

/**
 * The switch, and with several network addresses the one links are made on, laid out by `Line`; nothing where the
 * page's own address is already one others reach. A desktop window on a server has no switch: the server's share
 * links are its own.
 */
export function LanShareOptions({ lan, Line }: { lan: LanShare; Line: Line }) {
  if (!loopback()) return null
  const here = '链接只能在这台电脑上打开。'
  if (serverShell)
    return (
      <Line label="局域网" note={here}>
        {null}
      </Line>
    )
  const urls = lan.state?.enabled ? lan.state.urls : []
  const note = lan.address
    ? '同一网络中的设备可以打开链接。'
    : lan.state?.enabled
      ? `这台电脑没有局域网地址，${here}`
      : `${here}开启后，同一网络中的设备也能打开。`
  return (
    <>
      <Line label="局域网" note={note}>
        {shell ? (
          <Switch checked={!!lan.state?.enabled} disabled={!lan.state} label={LABEL} onChange={lan.set} />
        ) : (
          <Unavailable look="ui-switch" label={LABEL} why="浏览器不能开放局域网访问">
            <span className="ui-switch-thumb" />
          </Unavailable>
        )}
      </Line>
      {urls.length > 1 && lan.address && (
        <Line label="地址" note="这台电脑在几个网络中，选择对方所在网络的地址。">
          <Chip label={<Address lan={lan} url={lan.address} />} title="链接使用的地址">
            {(close) =>
              urls.map((url) => (
                <MenuItem
                  key={url}
                  picked={url === lan.address}
                  onPick={() => {
                    lan.pick(url)
                    close()
                  }}
                >
                  <Address lan={lan} url={url} />
                </MenuItem>
              ))
            }
          </Chip>
        </Line>
      )}
    </>
  )
}

/**
 * One of the addresses links can be made on: the network it is on, as the kernel names it (Wi-Fi, 以太网, Tailscale…),
 * then the host and port a link starts with.
 */
function Address({ lan, url }: { lan: LanShare; url: string }) {
  const { host } = new URL(url)
  const network = lan.state?.networks[url]
  return (
    <>
      {network ?? host}
      {network && <span className="quiet-inline">{host}</span>}
    </>
  )
}
