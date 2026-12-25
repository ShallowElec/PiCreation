/**
 * Calls on the remote machines this kernel runs pictures on through their workers (`machines/`). All of them but the
 * tunnels to servers (`sshTunnel`) are refused while the preference `remoteMachines` is off.
 */
import { z } from 'zod'
import type { Cost } from '@picreation/plugin-api'
import type { GpuState } from '../api'
import { call, type CallTable } from '../rpc'
import type { IdleState, workerCalls } from './worker'

/** A machine's id: `m-` and 10 base32 digits the kernel picks, so renaming a machine changes no place a recipe runs on. */
export const MACHINE_ID = /^m-[a-z2-7]{10}$/
/** The id of 服务器, the one machine of a kernel that runs on a server's worker (`KernelOptions.clientOf`). */
export const SERVER_MACHINE = 'server'
const machineId = z.union([z.string().regex(MACHINE_ID, 'not a machine'), z.literal(SERVER_MACHINE)])

/**
 * How the kernel reaches a machine's worker that a page may add. `direct`: at an address it already answers on from
 * here, such as the local end of a tunnel the person keeps open, with the token in its `worker.json`.
 */
export const transportSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('direct'), url: z.url({ protocol: /^https?$/ }), token: z.string().min(1) }),
])

/** A machine as SSH reaches it. */
export interface SshTarget {
  host: string
  port: number
  user: string
}

/**
 * `ssh`: through a tunnel the kernel keeps open with the system's ssh, to the worker it installed in `dataDir` on the
 * machine (`node` and the bundle's folder `worker` there), and starts when it does not run. Only adding a machine over
 * SSH (`machineInstall`) makes one: its host keys are pinned and the app's key installed first.
 */
export interface SshTransportConfig extends SshTarget {
  kind: 'ssh'
  dataDir: string
  node: string
  worker: string
  /** The machine was opened to several people (`machineServe`): a server's gateway runs its worker from then on. */
  server?: MachineServer
}

/**
 * How people reach a machine opened to several people: at `https://<its host>:<port>` with a self-signed certificate
 * whose fingerprint the invite carries, at `publicUrl` through the platform's own HTTPS proxy, or only through an SSH
 * tunnel each, the gateway then listening on the machine's loopback alone.
 */
export const serverTlsSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('self-signed') }),
  z.strictObject({ mode: z.literal('platform'), publicUrl: z.url({ protocol: /^https$/ }) }),
  z.strictObject({ mode: z.literal('ssh') }),
])
export type ServerTls = z.infer<typeof serverTlsSchema>

/**
 * The server on a machine opened to several people: installed from the server's release in `install`, its gateway's
 * root in `root`, whose `worker` is the machine's worker folder as it was, listening on `port` and named `name`, as
 * people see it.
 */
export interface MachineServer {
  install: string
  root: string
  port: number
  tls: ServerTls
  name: string
}

/**
 * What opening a machine to several people answers: the owner's invite, its link where this computer reaches the gateway,
 * which the desktop app signs in with (`Servers.add`, or with `ssh` `Servers.addSsh`); where members reach it, none when
 * only over SSH; and the certificate's fingerprint they compare, with a self-signed one.
 */
export interface ServerOpened {
  invite: string
  /** The login a tunnel to a server reached only over SSH takes: the machine's own, its host keys pinned under its id. */
  ssh?: { alias: string; host: string; port: number; user: string }
  address?: string
  fingerprint?: string
}

/** A step of opening a machine to several people or of updating its server, as `machineServe` and `machineServerUpdate` go. */
export interface MachineServeStep {
  machine: string
  /** The server's release fetched onto the machine, the gateway started in the worker's place, the server updated. */
  step: 'bundle' | 'start' | 'update'
  state: 'running' | 'done' | 'failed'
  /** Why a step failed, in words for the user, and what the machine said of it. */
  error?: string
  detail?: string
}

export type TransportConfig = z.infer<typeof transportSchema> | SshTransportConfig

const machineName = z.string().trim().min(1).max(80)
const money = z.strictObject({ amount: z.number().nonnegative(), currency: z.string().min(1) })

export const newMachineSchema = z.strictObject({
  name: machineName,
  transport: transportSchema,
  /** Paid for by the time it runs, as a rented machine is. */
  billed: z.boolean(),
  /** What an hour of it costs, as the person entered it. */
  rate: money.optional(),
})
export type NewMachine = z.infer<typeof newMachineSchema>

/**
 * Where the kernel is with a machine: reaching it, connected, connection lost and being tried again, disconnected by
 * the person, or failed for a reason trying again would not mend. A lost connection has been tried `retries` times
 * since it went, and is tried next at `retryAt`, in ms since the epoch. One that went after the worker said it was
 * shutting the machine down is `stopped`: the machine is most likely off, so it is tried again only now and then, until
 * the person starts it again.
 */
export type MachineState =
  | { state: 'connecting' | 'connected' | 'disconnected' | 'stopped' }
  | { state: 'lost'; retries: number; retryAt: number }
  | { state: 'failed'; reason: string }

/**
 * The phase of a run on a machine while the connection to it is gone, as pages show it: its job goes on there, or the
 * worker has not answered its submit yet, so there may be no job until the run submits again once the machine is back.
 */
export const AWAY = '远程生成中（已断开）'
export const AWAY_SUBMITTING = '待提交（已断开）'

/**
 * A billed machine's limit, in money or in hours since its session began: once there, it runs no new job, and shuts
 * down after the one running when idle shutdown is on.
 */
export const capSchema = z.union([money, z.strictObject({ hours: z.number().positive() })])
export type MachineCap = z.infer<typeof capSchema>

/** Minutes without a job after which idle shutdown turns a machine off, and how long 「保持开机」 keeps it on. */
const minutes = z
  .int()
  .min(1)
  .max(24 * 60)

/**
 * A machine's billing session, from its worker first being reached after a connect until it is shut down or lost for
 * good: the time its runs held the GPU, the rest (starting, idle, installs, downloads), and what both cost at its rate,
 * none without a rate.
 */
export interface MachineSession {
  startedAt: number
  runSeconds: number
  standingSeconds: number
  cost?: Cost
}

/**
 * What a put, or a model sent or downloaded to a worker, leaves free on the disk, so a run's outputs, the journal and the
 * system still have room.
 */
export const RESERVE = 2 * 1024 ** 3

/** A machine's hardware as its worker last told it, which pages show while it is not connected too. */
export interface MachineHardware {
  gpus?: GpuState['devices']
  /** The disk of the worker's data folder, in bytes, as it was when the machine was last connected. */
  disk?: { free: number; size: number }
}

/** A backend of a machine's worker, by its id here (`<backend>@<machine>`), with its name on the worker. */
export interface MachineEngine {
  id: string
  name: string
  /** Runs pictures now: the machine is connected and the backend ready there. */
  ready: boolean
  /** Why it is not ready on the worker, in words for the user. */
  problem?: string
}

/** A machine as pages see it: its transport without the token. */
export interface MachineInfo extends Omit<NewMachine, 'transport'>, MachineHardware {
  id: string
  transport:
    | { kind: 'direct'; url: string }
    | ({
        kind: 'ssh'
        dataDir: string
        /** Opened to several people: how its gateway is reached, and where people reach it, none when only over SSH. */
        server?: Pick<MachineServer, 'port' | 'tls'> & { address?: string }
      } & SshTarget)
  cap?: MachineCap
  /** Minutes without a job after which the machine is shut down, with `idleShutdown` on. */
  idleMinutes?: number
  /** Its worker shuts it down after `idleMinutes` without a job; off unless the person turned it on. */
  idleShutdown?: boolean
  /** Its billing session while there is one. */
  session?: MachineSession
  /** Its worker's idle time, as last heard while connected. */
  idle?: IdleState
  /** Its rate does not count toward the project budget, being in another currency, which is never converted. */
  budgetCounted?: false
  state: MachineState
  /** Its worker's backends, as last heard. */
  engines: MachineEngine[]
  /** How many models its worker holds, as last heard. */
  models: number
  /**
   * Its worker is not this app's version: the new one waits on the machine for the old one's jobs to end (`waiting`), or
   * is taking its place (`switching`).
   */
  update?: 'waiting' | 'switching'
  /** A cancelled run's engine there has not stopped, so what waits for it cannot start (`machineRestartEngine`). */
  unanswered?: true
}

/**
 * Whether machine `m` is billing now: paid for by the time and in a session, and not stopped, as the session of a
 * machine that shut itself down is counted only up to when its connection went.
 */
export const billingNow = (m: MachineInfo): boolean => m.billed && m.session !== undefined && m.state.state !== 'stopped'

/**
 * Whether machine `m` goes on billing once the app is closed: billing now, and with nothing to shut it down when idle,
 * as its worker then does by itself.
 */
export const staysBilling = (m: MachineInfo): boolean => billingNow(m) && m.idleShutdown !== true

/**
 * Where the app's SSH key and the workers' tokens are kept: the OS keychain the shell offers, or else the kernel's own
 * vault file, which anyone who can run programs as this user can read.
 */
export type KeyProtection = 'keychain' | 'vault'

/** The machines, as `machinesList` answers and the channel `machines` tells after any of them changed. */
export interface MachinesState {
  keyProtection: KeyProtection
  machines: MachineInfo[]
}

/** A step of installing the worker on a machine being added, as `machineInstall` goes through them. */
export interface MachineInstallStep {
  /** The draft being installed. */
  draft: string
  /** Node fetched on the machine, the worker bundle uploaded, the worker started. */
  step: 'node' | 'bundle' | 'start'
  state: 'running' | 'done' | 'failed'
  /** The bundle's size in bytes. */
  size?: number
  /** Of the bundle's upload: the bytes sent so far, and how fast they go, in bytes per second. */
  sent?: number
  bytesPerSecond?: number
  /** The host Node is being fetched from on the machine, or was. */
  source?: string
  /** The system package being installed on the machine, or that was, as Node lacked a library it holds. */
  systemPackage?: string
  /** How long a step that ended took. */
  seconds?: number
  /** Why a step failed, in words for the user, and what the machine said of it. */
  error?: string
  detail?: string
}

/** A machine's host key as the person compares it with what the provider shows. */
export interface HostKeyInfo {
  type: string
  fingerprint: string
}

/** What `machineProbe` found on a machine, and the data folder it suggests. */
export interface MachineProbe {
  /** As `uname -m` says it: `x86_64`, `aarch64`. */
  arch: string
  kernel: string
  glibc: string | null
  gpus: { name: string; memoryMiB: number; driver: string; computeCap: string | null }[]
  /** The highest CUDA the driver runs, from nvidia-smi's banner. */
  cuda: string | null
  /** In bytes; `writable` by the login. */
  disks: { filesystem: string; mount: string; size: number; free: number; writable: boolean }[]
  python: string | null
  torch: { version: string; cuda: string | null } | null
  uv: string | null
  /** The sources the mirror and site plugins name, and whether the machine reaches them. */
  urls: { url: string; reachable: boolean; seconds: number | null }[]
  /** Where the worker would keep everything: a folder on the writable disk with the most free space. */
  dataDir: string | null
}

const draftId = z.string().regex(MACHINE_ID, 'not a machine being added')
const port = z.int().min(1).max(65535)
/** A user name ssh takes, with no option or shell word in it. */
const sshUser = z.string().regex(/^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/, 'not a user name')
/** A host name or an address, with no option or shell word in it; an IPv6 address comes without its brackets. */
const sshHost = z
  .string()
  .regex(/^[A-Za-z0-9.:_-]{1,253}$/, 'not a host')
  .refine((host) => !host.startsWith('-'), 'not a host')
/** A folder on the machine, absolute; a line break would split the worker's arguments as the scripts read them back. */
const remoteFolder = z
  .string()
  .max(500)
  .regex(/^\/[^\0\n\r]*$/, 'not an absolute folder')

/**
 * The calls of the server's worker its owner makes from 成员 (`serverWorker`): the queue, usage, the GPU rate, the
 * downloads and workflows people asked for, and who downloads, and whose workflows run, without asking. `downloadsApprove` asks the owner's page first about a
 * file that may run code (`ServerAdmin.approve`).
 */
export const SERVER_WORKER_CALLS = [
  'workerHello',
  'jobsList',
  'jobsCancel',
  'jobsRestartEngine',
  'queuePause',
  'queueResume',
  'usage',
  'setGpuRate',
  'downloadsRequested',
  'downloadsApprove',
  'downloadsDecline',
  'downloadsAnyone',
  'carriedAnyone',
] as const satisfies readonly (keyof typeof workerCalls)[]

/**
 * A server the desktop app reaches over SSH: its gateway listens on port `remote` of the server's own loopback, and its
 * host keys are pinned under `alias`, the id of the draft that trusted it (`machineTrust`), as a machine's are.
 */
const sshServer = z.strictObject({ alias: draftId, host: sshHost, port, user: sshUser, remote: port })
export type SshServer = z.infer<typeof sshServer>

const localAdmin = { scope: 'admin', serverBlock: 'machines' } as const

export const machinesCalls = {
  machinesList: call('admin').returns<MachinesState>(),
  /** Adds a machine and connects to it. The first one added keeps where each model runs now, as if chosen. */
  machinesAdd: call(localAdmin, newMachineSchema).returns<MachineInfo>(),
  /** Disconnects from a machine and forgets it; the models chosen to run there run where the app finds them again. */
  machinesRemove: call(localAdmin, machineId).returns(),
  machinesRename: call(localAdmin, machineId, machineName).returns(),
  /** Connects to a machine. */
  machinesConnect: call('admin', machineId).returns(),
  /** Stops talking to a machine; what runs there goes on, and its results are fetched once it is connected again. */
  machinesDisconnect: call('admin', machineId).returns(),
  /**
   * Adding a machine over SSH, in the order of its screens. `machineParse` reads a pasted command such as
   * `ssh -p 10309 root@host`, `ssh root@host -p 10309` or `ssh://root@host:10309`.
   */
  machineParse: call(localAdmin, z.string().max(2000)).returns<SshTarget & { note?: string }>(),
  /** Reads the machine's host keys, for the person to compare, and starts a draft that lasts 30 minutes. */
  machineScan: call(localAdmin, z.strictObject({ name: machineName, host: sshHost, port, user: sshUser })).returns<{
    draft: string
    keys: HostKeyInfo[]
  }>(),
  /**
   * Pins the host keys scanned and installs the app's key on the machine, logging in once with `password`, which is
   * neither kept nor logged; then proves that the key alone logs in. A machine that already takes the key needs none.
   */
  machineTrust: call(localAdmin, draftId, z.string().max(1024).optional()).returns(),
  /** What the machine has, with the sources it reaches, and the data folder suggested. */
  machineProbe: call(localAdmin, draftId).returns<MachineProbe>(),
  /**
   * Installs the worker in `dataDir` (Node, the bundle, a start), telling each step on the channel `machineInstall`,
   * and adds the machine; with `rate` it is billed.
   */
  machineInstall: call(
    localAdmin,
    draftId,
    z.strictObject({
      dataDir: remoteFolder,
      rate: money.optional(),
      cap: capSchema.optional(),
      idleMinutes: minutes,
      idleShutdown: z.boolean().optional(),
    }),
  ).returns<MachineInfo>(),
  /**
   * Changes how machine `machine` is billed and shut down; null takes a rate or a cap away. A machine with a rate is
   * billed by the time.
   */
  machineSettings: call(
    localAdmin,
    machineId,
    z.strictObject({
      rate: money.nullable().optional(),
      cap: capSchema.nullable().optional(),
      idleMinutes: minutes.optional(),
      idleShutdown: z.boolean().optional(),
    }),
  ).returns(),
  /** Keeps machine `machine` on `minutes` longer than idle shutdown would: the billing pill's 「保持开机 +15 分钟」. */
  machineKeep: call(localAdmin, machineId, minutes).returns(),
  /**
   * Shuts machine `machine` down as soon as no job runs or waits there, whether or not idle shutdown is on: what the
   * person chooses on quitting the app while the machine would go on billing (`staysBilling`).
   */
  machineShutdown: call(localAdmin, machineId).returns(),
  /** How many jobs run and wait on machine `machine`'s worker, everyone's: what shutting it down would cut short. */
  machineJobs: call(localAdmin, machineId).returns<{ running: number; queued: number }>(),
  /**
   * Restarts the engines on machine `machine` that did not answer that a run was cancelled (`MachineInfo.unanswered`),
   * which ends whatever else runs on them, everyone's.
   */
  machineRestartEngine: call(localAdmin, machineId).returns(),
  /**
   * Opens machine `machine`, added over SSH, to several people (开放给多人使用): fetches the server's release of this
   * app's version onto it, stops its worker and starts the server's gateway in its place on the same folder, which then
   * runs the worker, telling each step on the channel `machineServe`. A billed machine's gateway shuts it down at its
   * cost cap and when idle, as its billing says, while this computer is off too. Refused while jobs run or wait there.
   * Answers the owner's invite, which only this computer reads.
   */
  machineServe: call(localAdmin, machineId, z.strictObject({ port, tls: serverTlsSchema })).returns<ServerOpened>(),
  /**
   * The owner's invite of the server on machine `machine`, as `machineServe` answered it, again, until it was used: for
   * signing this computer in as the owner after that failed (用所有者邀请登录).
   */
  machineOwnerInvite: call(localAdmin, machineId).returns<ServerOpened>(),
  /** Updates the server on machine `machine` to this app's version (更新服务器), telling each step on the channel `machineServe`. */
  machineServerUpdate: call(localAdmin, machineId).returns(),
  /**
   * Has machine `machine` download model `model` of the library from where it came from, as this machine would, through
   * its own queue and mirror rules; its site's login goes along only once the person agreed for that machine and site.
   * Answers the download's id, or null when the machine has the model already. Refused when it would not fit.
   */
  machineDownload: call('admin', machineId, z.string().min(1)).returns<string | null>(),
  /**
   * Starts sending model `model`, a file of this machine's with no source to download from, to machine `machine`'s
   * library, once the person agreed to its size and expected time, and answers the id the downloads list shows it by;
   * null when the machine holds it already. Refused when it would not fit.
   */
  machineUpload: call('admin', machineId, z.string().min(1)).returns<string | null>(),
  /**
   * Makes call `name` of the worker of the server the kernel runs on, with `args`, as the worker's admin: what an
   * owner's page administers of it beyond the kernel's own calls (`serverAdmin.ts`), made by the server's gateway for
   * the owner's request. Unavailable to a kernel that is not on a server.
   */
  serverWorker: call('admin', z.enum(SERVER_WORKER_CALLS), z.array(z.json()).max(4)).returns<unknown>(),
  /**
   * Opens a tunnel to server `server`'s gateway, or answers the one open, and keeps it open, opening it again after a
   * drop, until `sshTunnelClose`; answers the port of this computer's 127.0.0.1 it listens on: `local` when that is free.
   */
  sshTunnel: call('admin', sshServer, port.optional()).returns<number>(),
  /** Closes the tunnel to the server whose keys are pinned under `alias`. */
  sshTunnelClose: call('admin', draftId).returns(),
  /**
   * Answers nothing while the tunnel to the server whose keys are pinned under `alias` stands, up or being opened
   * again; refuses with why it closed for good, as `sshTunnel` would, or as `unavailable` when none is open.
   */
  sshTunnelCheck: call('admin', draftId).returns(),
} satisfies CallTable
