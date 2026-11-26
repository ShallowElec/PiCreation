/**
 * What a plugin says it needs beyond running its own code: the manifest's `capabilities`. Each entry carries the reason
 * the user reads before allowing it. The kernel's facade refuses a call that needs one the plugin did not declare; the
 * rest is checked where it is used (see ARCHITECTURE, Plugins). Declaring is not a sandbox: a code plugin runs with
 * the user's rights.
 */
import { z } from 'zod'

/** Shown at consent, so it is in the user's language: Chinese, as all UI text is. */
const reason = z
  .string('every capability needs a reason, which the user reads before allowing it')
  .trim()
  .regex(/\p{Script=Han}/u, 'reason must say in Chinese why the plugin needs this, as the user reads it before allowing it')

const label = '[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?'
const HOSTNAME = new RegExp(`^${label}(\\.${label})*$`)
/**
 * A host a plugin may reach: a host name in lower case such as `api.openai.com`, `*.example.com` for example.com and
 * every subdomain of it (as in Chrome's host permissions), `loopback` for this machine, or `*` for any host, such as
 * a server whose address the user sets.
 */
const hostPattern = z
  .string()
  .refine(
    (h) => h === '*' || h === 'loopback' || HOSTNAME.test(h.startsWith('*.') ? h.slice(2) : h),
    'a host is a host name in lower case such as api.example.com, *.example.com for it and its subdomains, loopback for this machine, or * for any',
  )

export const capabilitiesSchema = z.strictObject({
  /** The hosts its process may connect to. */
  net: z.strictObject({ hosts: z.array(hostPattern).min(1), reason }).optional(),
  /** Programs the kernel runs for it, and the shared runtimes (uv, Python, CUDA) it asks for. */
  process: z.strictObject({ reason }).optional(),
  /** Folders it reads beyond its own folder and data folder. */
  fs: z.strictObject({ read: z.array(z.enum(['models', 'tool-folders'])).min(1), reason }).optional(),
  /** The open project's document: `read`, or `write`, which includes reading. */
  project: z.strictObject({ access: z.enum(['read', 'write']), reason }).optional(),
  /** Runs that cost money. */
  spend: z.strictObject({ reason }).optional(),
  /** Environment variables its process gets besides those every plugin process gets. */
  env: z
    .strictObject({ names: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'an environment variable name')).min(1), reason })
    .optional(),
  /** Page modules, which run in the app's page with all of its rights. */
  ui: z.strictObject({ reason }).optional(),
})

export type Capabilities = z.infer<typeof capabilitiesSchema>
type CapabilityKey = keyof Capabilities

/** One capability as the user reads it at consent: what it allows and why the plugin says it needs it. */
export interface CapabilityLine {
  key: CapabilityKey
  text: string
  reason: string
}

const LOOPBACK = /^(localhost|.+\.localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\]|::1)$/

/**
 * Whether `hosts` allow `wanted`: a host name, or a pattern such as `*.example.com`, which is allowed only when all
 * of the hosts it stands for are.
 */
export function allowsHost(hosts: readonly string[], wanted: string): boolean {
  const name = wanted.startsWith('*.') ? wanted.slice(2) : wanted
  return hosts.some((h) => {
    if (h === '*' || h === wanted) return true
    if (h === 'loopback') return LOOPBACK.test(wanted)
    if (!h.startsWith('*.')) return false
    const domain = h.slice(2)
    return name === domain || name.endsWith(`.${domain}`)
  })
}

const hostText = (h: string) => (h === '*' ? '任意主机' : h === 'loopback' ? '本机' : h.startsWith('*.') ? `${h.slice(2)} 及其子域名` : h)
const FOLDERS = { models: '模型库', 'tool-folders': '其他工具的模型文件夹' } as const

/** The lines the user reads before allowing `c`, in a fixed order. */
export function capabilityLines(c: Capabilities): CapabilityLine[] {
  const lines: CapabilityLine[] = []
  const line = (key: CapabilityKey, text: string, entry: { reason: string }) => lines.push({ key, text, reason: entry.reason })
  if (c.net) line('net', `访问网络：${c.net.hosts.map(hostText).join('、')}`, c.net)
  if (c.process) line('process', '在本机运行程序', c.process)
  if (c.fs) line('fs', `读取${c.fs.read.map((f) => FOLDERS[f]).join('、')}`, c.fs)
  if (c.project) line('project', c.project.access === 'write' ? '读取和修改打开的项目' : '读取打开的项目', c.project)
  if (c.spend) line('spend', '发起需要付费的生成', c.spend)
  if (c.env) line('env', `读取环境变量：${c.env.names.join('、')}`, c.env)
  if (c.ui) line('ui', '在应用页面里运行界面代码，拥有与应用相同的权限', c.ui)
  return lines
}

/**
 * What `next` allows that `old` did not, with `next`'s reasons; empty when nothing grew, so the user is asked again
 * only then. A new key grows, and so do hosts, folders and variable names not allowed before, and read becoming write.
 * A changed reason alone does not.
 */
export function addedCapabilities(old: Capabilities, next: Capabilities): Capabilities {
  const added: Capabilities = {}
  const hosts = next.net?.hosts.filter((h) => !allowsHost(old.net?.hosts ?? [], h)) ?? []
  if (next.net && hosts.length) added.net = { ...next.net, hosts }
  if (next.process && !old.process) added.process = next.process
  const read = next.fs?.read.filter((f) => !old.fs?.read.includes(f)) ?? []
  if (next.fs && read.length) added.fs = { ...next.fs, read }
  if (next.project && (!old.project || (next.project.access === 'write' && old.project.access === 'read'))) added.project = next.project
  if (next.spend && !old.spend) added.spend = next.spend
  const names = next.env?.names.filter((n) => !old.env?.names.some((o) => o.toUpperCase() === n.toUpperCase())) ?? []
  if (next.env && names.length) added.env = { ...next.env, names }
  if (next.ui && !old.ui) added.ui = next.ui
  return added
}
