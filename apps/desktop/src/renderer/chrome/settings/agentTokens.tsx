/**
 * The tokens agents hold, as every page that names one has them: what they are called for what they reach, where they are
 * kept, and what the app says when it cannot set an agent up.
 */
import { ROLES, type Principal, type Scope } from '@picreation/kernel/shared/auth'
import type { AgentTokenInfo, MemberInfo } from '@picreation/kernel/shared/gateway'
import { money } from '@picreation/kernel/shared/image'
import type { AgentConflict } from '../../../shared/shell'
import { api } from '../../bridge'
import { gateway } from '../../gateway'
import { Chip } from '../../ui/labels'

/** How far a token reaches, each a set of scopes; what it does there it is held to by its mode. */
export const TIERS = [
  { value: 'view', label: '仅查看', scopes: ['view'], note: '只能查看画布和图片。' },
  { value: 'edit', label: '可编辑', scopes: ['view', 'edit'], note: '可以查看和修改画布。' },
  { value: 'run', label: '可生成', scopes: ['view', 'edit', 'run'], note: '还可以生成图片和运行编辑步骤，可能产生费用。' },
  { value: 'all', label: '全部', scopes: ROLES.owner, note: '还可以改设置，管理插件、引擎、模型和机器。' },
] as const satisfies readonly { value: string; label: string; scopes: readonly Scope[]; note: string }[]

export type Tier = (typeof TIERS)[number]

/** A token as the list shows it: the kernel's own (`Principal`) or, on a server, one the gateway keeps (`AgentTokenInfo`). */
export type ListedToken = Pick<Principal, 'id' | 'name' | 'scopes' | 'limits' | 'mode' | 'lastUsedAt' | 'expiresAt'> &
  Pick<AgentTokenInfo, 'onPage'>

/** A server's agent token as the list shows it. */
export const listedToken = ({ lastSeen, ...token }: AgentTokenInfo): ListedToken => ({
  ...token,
  ...(lastSeen !== undefined && { lastUsedAt: lastSeen }),
})

/** What a token may do, a chip each: its tier and its allowance. */
export function Grant({ token: { scopes, limits }, role }: { token: Pick<ListedToken, 'scopes' | 'limits'>; role: MemberInfo['role'] }) {
  return (
    <>
      <Chip>{agentAccessLabel(scopes, role)}</Chip>
      {limits?.allowance && <Chip>每个项目额度 {money(limits.allowance)}</Chip>}
    </>
  )
}

/** Where the section's tokens are kept: by this machine's kernel, or on a server by its gateway. */
export const KEPT = {
  local: {
    list: () => api.devices().then((all): ListedToken[] => all.filter((p) => p.kind === 'agent')),
    revoke: (id: string) => api.revokeDevice(id),
  },
  server: {
    list: () => gateway['agentTokens.list'](null).then((tokens) => tokens.map(listedToken)),
    revoke: (id: string) => gateway['agentTokens.revoke'](id),
  },
}

/** The current-account Agent principals the settings page lists. MCP has no online session state. */
export const listAgentTokens = (onServer: boolean): Promise<ListedToken[]> => KEPT[onServer ? 'server' : 'local'].list()

/** A member never needs admin. The gateway may store it after a raise, but enforces the person's current role. */
export const hasFullAccess = (scopes: readonly Scope[], role: MemberInfo['role']): boolean =>
  ROLES[role].every((scope) => scopes.includes(scope))

/** The short permission name used in both settings and creative-project summaries. */
export const agentAccessLabel = (scopes: readonly Scope[], role: MemberInfo['role']): string => {
  if (hasFullAccess(scopes, role)) return TIERS[3].label
  const tier = TIERS.find((item) => item.scopes.length === scopes.length && item.scopes.every((scope) => scopes.includes(scope)))
  return tier?.label ?? '自定义权限'
}

/** What stopped a change to an agent's configuration or skills, and how to proceed. */
export const STOPPED: Record<AgentConflict, (path: string, agent?: string) => string> = {
  taken: (path) => `${path} 里已有名为 picreation 的连接，未改动。删除它后重试`,
  manual: (path) => `无法在 ${path} 里自动添加连接，未改动。新建访问令牌后手动添加`,
  // By hand it may be anything of the person's, such as the folder of their projects, which is not to be moved.
  occupied: (path, agent) => `${path} 已存在，但不是 Skill，未改动。${agent ? '移走它后重试' : '换个位置保存'}`,
  unreadable: (path) => `无法解析 ${path}，未改动。修正格式后重试`,
  link: (path) => `${path} 是失效的链接，未改动。修复链接后重试`,
  busy: (path, agent = 'Agent') => `${path} 一直在变化，未改动。退出 ${agent} 后重试`,
  denied: (path) => `无法写入 ${path}，未改动。检查路径和权限后重试`,
  unconfirmed: (path) => `无法复查 ${path}。连接可能已移除，但令牌可能仍在。请重试移除或断开，也可在「已发出的令牌」中撤销。`,
}

/** Not that the person changed them: they may have put an older version there by hand. */
export const keptSkills = (kept: string[], action: '安装' | '保存') =>
  `Skill「${kept.join('」「')}」与应用版本不同，已保留。删除后重新${action}可更新`
