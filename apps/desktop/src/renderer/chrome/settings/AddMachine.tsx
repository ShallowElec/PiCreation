/**
 * Adding a machine over SSH, in 引擎与平台: three screens side by side, each opening once the one before is done.
 * 连接 reads the pasted ssh command as it is typed, shows the machine's host keys to compare, and trusts it with the
 * password once; 检查 shows what the machine has and takes the data folder, the rate and the idle time; 安装 follows the
 * worker's install until the machine is added. Each step's error shows on that step, in the kernel's words.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { HostKeyInfo, MachineInfo, MachineInstallStep, MachineProbe, SshTarget } from '@picreation/kernel/shared/calls/machines'
import { money } from '@picreation/kernel/shared/image'
import * as act from '../../actions'
import { api } from '../../bridge'
import { Choice } from '../../canvas/controls'
import { Check, Engine as EngineIcon, Folder, Globe, Terminal } from '../../icons'
import { useBackTo, useStepIn } from '../../places/stepIn'
import { useStore, type State, type Store } from '../../store'
import { SecretInput, Switch } from '../../ui/inputs'
import { Card, Chip, Stat, Status, StatusDot, type Tone } from '../../ui/labels'
import { Meter, SegmentedProgress } from '../../ui/meters'
import { IdleShutdown } from './MachineBilling'
import { GpuChips, Problem } from './Machines'
import { bytes, timeLeft, typedAmount } from './primitives'

type Step = 'connect' | 'check' | 'install' | 'done'
const ORDER: Step[] = ['connect', 'check', 'install', 'done']

/** How long a typed command waits for the next key before its machine's host keys are read. */
const SCAN_AFTER_MS = 600

/** The install's parts, in the order the kernel goes through them, with their names. */
const PARTS: { step: MachineInstallStep['step']; name: string }[] = [
  { step: 'node', name: '下载 Node' },
  { step: 'bundle', name: '上传远程程序' },
  { step: 'start', name: '启动' },
]

const MiB = 2 ** 20

/** What the person chose in 检查 for `machineInstall`. */
type InstallOptions = Parameters<typeof api.machineInstall>[1]

/** The parts of an install as the kernel last told each. */
type InstallSteps = Partial<Record<MachineInstallStep['step'], MachineInstallStep>>

/**
 * `linked`: opened by a link to the place (`ADD_MACHINE`), not from the cards' tile, which the place scrolls to its top
 * itself; leaving it shows the cards where `onDone` puts the place, as they were never left anywhere to go back to.
 */
export function AddMachine({ store, onDone, linked = false }: { store: Store; onDone(): void; linked?: boolean }) {
  // Back to the cards where they were left, the tile that opened this page in sight. Opened from 引擎与平台's own state
  // and not by `where`, so the place does not scroll to this page's top unless told.
  const stepped = useStepIn(onDone, { fromTop: !linked })
  const done = linked ? onDone : stepped
  const keyProtection = useStore(store, (s) => s.machines?.keyProtection)
  const [step, setStep] = useState<Step>('connect')
  const { name, command } = useStore(store, (s) => s.machineDraft)
  const keep = (typed: Partial<State['machineDraft']>) => store.set({ machineDraft: { ...store.state.machineDraft, ...typed } })
  const discard = () => store.set({ machineDraft: { name: '', command: '' } })
  const [target, setTarget] = useState<(SshTarget & { note?: string }) | null>(null)
  const [scan, setScan] = useState<{ draft: string; keys: HostKeyInfo[] } | null>(null)
  const [probe, setProbe] = useState<MachineProbe | null>(null)
  const [added, setAdded] = useState<MachineInfo | null>(null)
  const [installing, setInstalling] = useState<InstallOptions | null>(null)
  const [installError, setInstallError] = useState<string | null>(null)
  const [steps, setSteps] = useState<InstallSteps>({})
  const reached = (s: Step) => ORDER.indexOf(step) >= ORDER.indexOf(s)
  // Leaving while the install runs asks first: it goes on in the kernel, but its progress and any failure show only here.
  const [leaving, setLeaving] = useState(false)
  const busy = step === 'install' && installError === null
  const leave = () => (busy ? setLeaving(true) : done())
  useBackTo('add-machine', leave)
  // Heard from the start, as the first part may be told before the install's card is drawn.
  const draft = scan?.draft
  useEffect(
    () =>
      api.on('machineInstall', (part) => {
        if (part.draft === draft) setSteps((before) => ({ ...before, [part.step]: part }))
      }),
    [draft],
  )

  const install = (draft: string, options: InstallOptions) => {
    setInstalling(options)
    setInstallError(null)
    setSteps({})
    setStep('install')
    api.machineInstall(draft, options).then(
      (machine) => {
        // The name typed after the host keys were read is the one the person means.
        const wanted = name.trim()
        if (wanted && wanted !== machine.name) void api.machinesRename(machine.id, wanted).catch(act.failed)
        setAdded({ ...machine, name: wanted || machine.name })
        setStep('done')
        discard()
      },
      (error: unknown) => setInstallError(act.reason(error)),
    )
  }
  return (
    <section className="add-machine" aria-label="添加机器">
      <header className="add-machine-head">
        <h3>添加机器</h3>
      </header>
      {leaving && busy && (
        <div className="machine-remove">
          <p>安装还没完成。离开后它在后台继续，完成后机器出现在远程机器里，但这里不再显示进度和出错原因。</p>
          <button className="pill danger" onClick={done}>
            离开
          </button>
          <button className="pill" onClick={() => setLeaving(false)}>
            留下
          </button>
        </div>
      )}
      <div className="add-machine-steps">
        <Connect
          open={step === 'connect'}
          name={name}
          setName={(name) => keep({ name })}
          command={command}
          setCommand={(command) => keep({ command })}
          target={target}
          setTarget={setTarget}
          scan={scan}
          setScan={(found) => {
            setScan(found)
            // 检查 belongs to the machine whose keys were read; another one's is checked anew.
            setProbe(null)
          }}
          keychain={keyProtection === 'keychain'}
          onCancel={() => {
            discard()
            done()
          }}
          onTrusted={(found) => {
            setProbe(found)
            setStep('check')
          }}
        />
        {/* Kept on going back to 连接, with what was typed in it, until another machine's keys are read. */}
        {scan && probe ? (
          <Survey
            open={step === 'check'}
            draft={scan.draft}
            probe={probe}
            setProbe={setProbe}
            onBack={() => setStep('connect')}
            onInstall={(options) => install(scan.draft, options)}
          />
        ) : (
          <Later n={2} title="检查" text="信任这台机器后，在这里看到它的显卡、磁盘和能连上的下载源，并选择数据文件夹。" />
        )}
        {reached('install') && scan && installing ? (
          <Install
            steps={steps}
            added={added}
            probe={probe}
            error={installError}
            onRetry={() => install(scan.draft, installing)}
            onBack={() => setStep('check')}
            onDone={done}
          />
        ) : (
          <Later n={3} title="安装" text="在这台机器上下载 Node、上传远程程序并启动，之后就能在上面生成图片。" />
        )}
      </div>
    </section>
  )
}

/** A step's card: its number and title, then what it holds. */
function StepCard({ n, title, open, children }: { n: number; title: string; open: boolean; children: ReactNode }) {
  return (
    <Card className={open ? 'add-step open' : 'add-step'}>
      <h4 className="add-step-title">
        <span className="add-step-n">{n}</span>
        {title}
      </h4>
      {children}
    </Card>
  )
}

/** A step not reached yet: what it will do. */
const Later = ({ n, title, text }: { n: number; title: string; text: string }) => (
  <StepCard n={n} title={title} open={false}>
    <p className="quiet">{text}</p>
  </StepCard>
)

/** A value read from what was typed or found, with its label above and a check once it is good. */
const Field = ({ label, children }: { label: string; children: ReactNode }) => (
  <span className="add-field">
    <span className="add-field-label">
      {label}
      <Check />
    </span>
    <span className="ui-mono">{children}</span>
  </span>
)

function Connect({
  open,
  name,
  setName,
  command,
  setCommand,
  target,
  setTarget,
  scan,
  setScan,
  keychain,
  onCancel,
  onTrusted,
}: {
  open: boolean
  name: string
  setName(name: string): void
  command: string
  setCommand(command: string): void
  target: (SshTarget & { note?: string }) | null
  setTarget(target: (SshTarget & { note?: string }) | null): void
  scan: { draft: string; keys: HostKeyInfo[] } | null
  setScan(scan: { draft: string; keys: HostKeyInfo[] } | null): void
  keychain: boolean
  onCancel(): void
  onTrusted(probe: MachineProbe): void
}) {
  const [parseError, setParseError] = useState<string | null>(null)
  const [scanError, setScanError] = useState<string | null>(null)
  const [password, setPassword] = useState('')
  const [same, setSame] = useState(false)
  const [trusting, setTrusting] = useState(false)
  const [trustError, setTrustError] = useState<string | null>(null)
  // Only the answer to the latest command counts: an earlier one may come back after it.
  const typed = useRef(0)
  // The machine whose host keys are shown or being read, so an edit that reaches the same one keeps them; and the latest
  // reading, as only its answer counts.
  const scanned = useRef<string | null>(null)
  const scanning = useRef(0)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])

  const scanKeys = (found: SshTarget) => {
    const at = ++scanning.current
    setScanError(null)
    api.machineScan({ name: name.trim() || found.host, host: found.host, port: found.port, user: found.user }).then(
      (keys) => at === scanning.current && setScan(keys),
      (error: unknown) => at === scanning.current && setScanError(act.reason(error)),
    )
  }

  /** Reads the host keys of the machine `found` names once typing has paused on it, unless they are those of the last one. */
  const reach = (found: SshTarget | null) => {
    const machine = found && `${found.user}@${found.host}:${found.port}`
    if (machine !== null && machine === scanned.current) return
    scanned.current = machine
    scanning.current++
    clearTimeout(timer.current)
    setScan(null)
    setSame(false)
    setScanError(null)
    if (found) timer.current = setTimeout(() => scanKeys(found), SCAN_AFTER_MS)
  }

  const read = (text: string) => {
    setCommand(text)
    const at = ++typed.current
    if (!text.trim()) {
      setTarget(null)
      setParseError(null)
      reach(null)
      return
    }
    api.machineParse(text).then(
      (found) => {
        if (at !== typed.current) return
        setTarget(found)
        setParseError(null)
        reach(found)
      },
      (error: unknown) => {
        if (at !== typed.current) return
        setTarget(null)
        setParseError(act.reason(error))
        reach(null)
      },
    )
  }

  // A command kept from an earlier visit is read again, the machine's keys with it: they are not kept.
  useEffect(() => {
    if (command.trim()) read(command)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the command found on arrival, once
  }, [])

  const trust = () => {
    if (!scan) return
    setTrusting(true)
    setTrustError(null)
    api
      .machineTrust(scan.draft, password || undefined)
      .then(() => {
        // Used once, as the key logs in from now on.
        setPassword('')
        return api.machineProbe(scan.draft)
      })
      .then(onTrusted, (error: unknown) => setTrustError(act.reason(error)))
      .finally(() => setTrusting(false))
  }

  return (
    <StepCard n={1} title="连接" open={open}>
      <label className="add-input">
        <span className="add-field-label">机器名称</span>
        <input
          value={name}
          placeholder={target?.host ?? '例如：A6000 租用'}
          maxLength={80}
          disabled={!open}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <label className="add-input">
        <span className="add-field-label">粘贴连接命令</span>
        <span className="add-input-box">
          <Terminal />
          <input
            className="ui-mono"
            value={command}
            placeholder="ssh -p 10309 root@主机"
            spellCheck={false}
            autoComplete="off"
            disabled={!open || trusting}
            onChange={(e) => read(e.target.value)}
          />
        </span>
      </label>
      <Problem text={parseError} />
      {target && (
        <span className="add-fields">
          <Field label="主机">{target.host}</Field>
          <Field label="端口">{target.port}</Field>
          <Field label="用户">{target.user}</Field>
        </span>
      )}
      {target?.note && <p className="quiet">{target.note}</p>}
      {target && (
        <label className="add-input">
          <span className="add-field-label">密码</span>
          <span className="add-input-box">
            <SecretInput value={password} placeholder="登录密码，不会保存" disabled={!open} onChange={(e) => setPassword(e.target.value)} />
            <Chip>只用一次</Chip>
          </span>
        </label>
      )}
      {target && (
        <div className="add-keys">
          <span className="add-field-label">主机指纹</span>
          {scan ? (
            <span className="engine-chips">
              {scan.keys.map((k) => (
                <Chip key={k.fingerprint}>
                  <span>{k.type}</span>
                  <span className="ui-mono">{k.fingerprint}</span>
                </Chip>
              ))}
            </span>
          ) : scanError ? (
            <div className="add-scan-failed">
              <Problem text={scanError} />
              <button className="link" disabled={!open} onClick={() => scanKeys(target)}>
                重试
              </button>
            </div>
          ) : (
            <p className="quiet">正在读取主机指纹…</p>
          )}
        </div>
      )}
      <div className="add-keys">
        <span className="add-field-label">后续登录</span>
        <span className="engine-chips">
          <Chip>ed25519 密钥</Chip>
          {keychain ? <Chip tone="ok">已入钥匙串</Chip> : <Chip tone="warn">未入钥匙串</Chip>}
        </span>
      </div>
      {open && (
        <>
          {/* Nothing to compare until the fingerprint has been read. */}
          {scan && (
            <label className="add-confirm">
              <Switch checked={same} label="指纹和服务商页面上的一致" onChange={setSame} />
              指纹和服务商页面上的一致
            </label>
          )}
          <Problem text={trustError} />
          <div className="add-actions">
            <button className="pill primary" disabled={!scan || !same || trusting} onClick={trust}>
              {trusting ? '正在连接…' : '信任并连接'}
            </button>
            <button className="pill" onClick={onCancel}>
              取消
            </button>
          </div>
        </>
      )}
    </StepCard>
  )
}

/** A disk's mount, with the room it has left: the data folder goes on a writable one. */
function Disk({ disk, chosen, onChoose }: { disk: MachineProbe['disks'][number]; chosen: boolean; onChoose(): void }) {
  return (
    <button className={chosen ? 'add-disk chosen' : 'add-disk'} disabled={!disk.writable} aria-pressed={chosen} onClick={onChoose}>
      <span className="ui-mono">{disk.mount}</span>
      <Meter
        max={disk.size}
        label={disk.writable ? '剩余' : '只读'}
        valueText={`${bytes(disk.free)} / ${bytes(disk.size)}`}
        segments={[{ value: disk.free, tone: disk.free < disk.size / 10 ? 'warn' : 'ok' }]}
      />
    </button>
  )
}

/** Where a probe's source is, as its chip names it. */
const hostName = (url: string) => {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/**
 * The probe's sources by host, in the order first tested: the mirror and site rules name several addresses on one host
 * (a GitHub release and its archive, a mirror's paths for PyPI and for Hugging Face), which are one chip.
 */
function hosts<T extends { url: string }>(urls: T[]): { host: string; urls: T[] }[] {
  const by = new Map<string, T[]>()
  for (const u of urls) by.set(hostName(u.url), [...(by.get(hostName(u.url)) ?? []), u])
  return [...by].map(([host, urls]) => ({ host, urls }))
}

/** The folder the worker keeps everything in, on a disk: the one the kernel suggests or the person picked. */
const folderOn = (mount: string) => `${mount.replace(/\/$/, '')}/picreation`

/**
 * What 检查's fields ask `machineInstall` for, or why not while one of them cannot be taken: a folder that is not
 * absolute, or an amount that is not a positive number. An empty amount is none; a cap belongs to a billed machine, so
 * it needs a rate and is not weighed without one.
 */
export function installOptions(form: {
  dataDir: string
  rate: string
  cap: string
  currency: string
  idleMinutes: number
  idleShutdown: boolean
}): InstallOptions | string {
  const rate = typedAmount(form.rate)
  const cap = typedAmount(form.cap)
  if (!form.dataDir.startsWith('/')) return '数据文件夹要写完整路径，以 / 开头。'
  if (rate === undefined) return '每小时费用要填正数，不计费就留空。'
  const { dataDir, idleMinutes, idleShutdown, currency } = form
  if (rate === null) return { dataDir, idleMinutes, idleShutdown }
  if (cap === undefined) return '花费上限要填正数，不限就留空。'
  return { dataDir, idleMinutes, idleShutdown, rate: { amount: rate, currency }, ...(cap !== null && { cap: { amount: cap, currency } }) }
}

/** 检查: what the machine has, and where and at what rate its worker is installed. */
function Survey({
  open,
  draft,
  probe,
  setProbe,
  onBack,
  onInstall,
}: {
  open: boolean
  draft: string
  probe: MachineProbe
  setProbe(probe: MachineProbe): void
  onBack(): void
  onInstall(options: InstallOptions): void
}) {
  const [dataDir, setDataDir] = useState(probe.dataDir ?? '')
  const [rate, setRate] = useState('')
  const [currency, setCurrency] = useState('CNY')
  const [cap, setCap] = useState('')
  const [idle, setIdle] = useState(15)
  // On unless turned off: a rented machine added and then forgotten would otherwise go on billing.
  const [idleShutdown, setIdleShutdown] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)
  const amount = typedAmount(rate)
  const options = installOptions({ dataDir, rate, cap, currency, idleMinutes: idle, idleShutdown })

  const again = () => {
    setChecking(true)
    setError(null)
    api
      .machineProbe(draft)
      .then(setProbe, (e: unknown) => setError(act.reason(e)))
      .finally(() => setChecking(false))
  }

  return (
    <StepCard n={2} title="检查" open={open}>
      <span className="add-fields">
        <Field label="架构">{probe.arch}</Field>
        <Field label="glibc">{probe.glibc ?? '未知'}</Field>
        <Field label="系统内核">{probe.kernel}</Field>
      </span>
      {probe.gpus.length ? (
        <span className="engine-chips">
          <GpuChips gpus={probe.gpus.map((g) => ({ name: g.name, bytes: g.memoryMiB * MiB }))} cuda={probe.cuda} />
        </span>
      ) : (
        <Chip tone="warn">无 NVIDIA 显卡</Chip>
      )}
      <div className="add-keys">
        <span className="add-field-label">磁盘</span>
        {probe.disks.map((d) => (
          <Disk
            key={d.mount}
            disk={d}
            chosen={dataDir.startsWith(folderOn(d.mount))}
            onChoose={() => open && setDataDir(folderOn(d.mount))}
          />
        ))}
      </div>
      <div className="add-keys">
        <span className="add-field-label">运行环境</span>
        <span className="engine-chips">
          <Chip icon={<StatusDot tone={probe.python ? 'ok' : 'neutral'} />}>Python {probe.python ?? '未安装'}</Chip>
          <Chip icon={<StatusDot tone={probe.uv ? 'ok' : 'neutral'} />}>uv {probe.uv ?? '未安装'}</Chip>
          <Chip icon={<StatusDot tone={probe.torch ? 'ok' : 'neutral'} />}>torch {probe.torch?.version ?? '未安装'}</Chip>
        </span>
      </div>
      {probe.urls.length > 0 && (
        <div className="add-keys">
          <span className="add-field-label">下载源</span>
          <span className="engine-chips">
            {hosts(probe.urls).map(({ host, urls }) => {
              const reached = urls.filter((u) => u.reachable).length
              return (
                <span key={host} className="add-source" data-tip={urls.map((u) => (u.reachable ? u.url : `${u.url}  无法连接`)).join('\n')}>
                  <Chip icon={<StatusDot tone={reached === urls.length ? 'ok' : reached ? 'warn' : 'danger'} />}>
                    {host}
                    {reached < urls.length && <span>{reached ? '部分无法连接' : '无法连接'}</span>}
                  </Chip>
                </span>
              )
            })}
          </span>
        </div>
      )}
      <label className="add-input">
        <span className="add-field-label">数据文件夹</span>
        <span className="add-input-box">
          <Folder />
          <input className="ui-mono" value={dataDir} spellCheck={false} disabled={!open} onChange={(e) => setDataDir(e.target.value)} />
        </span>
      </label>
      <div className="add-row">
        <label className="add-input">
          <span className="add-field-label">每小时费用</span>
          <span className="add-input-box">
            <input value={rate} inputMode="decimal" placeholder="不计费" disabled={!open} onChange={(e) => setRate(e.target.value)} />
            <span className="quiet">/时</span>
          </span>
        </label>
        <Choice value={currency} options={['CNY', 'USD'].map((c) => ({ value: c, label: c }))} onChange={setCurrency} />
      </div>
      {amount != null && (
        <label className="add-input">
          <span className="add-field-label">花费上限</span>
          <input value={cap} inputMode="decimal" placeholder="不限" disabled={!open} onChange={(e) => setCap(e.target.value)} />
        </label>
      )}
      <IdleShutdown on={idleShutdown} minutes={idle} disabled={!open} onSwitch={setIdleShutdown} onMinutes={setIdle} />
      <Problem text={error} />
      {open && (
        <div className="add-actions">
          <button
            className="pill primary"
            disabled={typeof options === 'string'}
            onClick={() => typeof options !== 'string' && onInstall(options)}
          >
            安装
          </button>
          <button className="pill" disabled={checking} onClick={again}>
            重新检查
          </button>
          <button className="pill" onClick={onBack}>
            返回
          </button>
        </div>
      )}
      {open && typeof options === 'string' && <p className="quiet">{options}</p>}
    </StepCard>
  )
}

/** 安装: each part as the kernel tells it, then the machine added; a failure offers to try again or go back to 检查. */
function Install({
  steps,
  added,
  probe,
  error,
  onRetry,
  onBack,
  onDone,
}: {
  steps: InstallSteps
  added: MachineInfo | null
  probe: MachineProbe | null
  error: string | null
  onRetry(): void
  onBack(): void
  onDone(): void
}) {
  const failed = error !== null || PARTS.some((p) => steps[p.step]?.state === 'failed')
  const tone = (s: MachineInstallStep | undefined): Tone => (s?.state === 'failed' ? 'danger' : s?.state === 'done' ? 'ok' : 'info')
  // The kernel tells how far the bundle's upload is; of another part only when it begins and ends, so it shows half done.
  const progress = (s: MachineInstallStep | undefined) =>
    s === undefined ? 0 : s.state !== 'running' ? 1 : s.size && s.sent !== undefined ? Math.min(1, s.sent / s.size) : 0.5
  const parts = PARTS.map((p) => ({ key: p.step, size: 1, progress: progress(steps[p.step]), legend: p.name, tone: tone(steps[p.step]) }))
  if (added)
    return (
      <StepCard n={3} title="安装" open>
        <Card className="add-done">
          <header className="engine-card-head">
            <h4>
              <Check />
              {added.name}
            </h4>
            <Status tone="ok">完成</Status>
          </header>
          <span className="engine-stats">
            {PARTS.map((p) => (
              <Stat key={p.step} label={p.name} mono>
                {seconds(steps[p.step]?.seconds)}
              </Stat>
            ))}
          </span>
          <span className="engine-chips">
            {probe?.gpus[0] && <Chip icon={<EngineIcon />}>{probe.gpus[0].name}</Chip>}
            {added.rate && <Chip tone="warn">{money(added.rate)}/时</Chip>}
            {added.idleShutdown ? <Chip>空闲 {added.idleMinutes} 分钟关机</Chip> : <Chip>空闲不关机</Chip>}
          </span>
          <p className="quiet">引擎在第一次用到时安装。</p>
          <div className="add-actions">
            <button className="pill primary" onClick={onDone}>
              完成
            </button>
          </div>
        </Card>
      </StepCard>
    )
  return (
    <StepCard n={3} title="安装" open>
      <Status tone={failed ? 'danger' : 'info'}>{failed ? '安装失败' : '安装中'}</Status>
      <SegmentedProgress parts={parts} label="安装进度" />
      {PARTS.map((p) => {
        const s = steps[p.step]
        return (
          <div key={p.step} className="add-install-part">
            <span className="add-field-label">
              {s?.state === 'done' ? <Check /> : <StatusDot tone={s ? tone(s) : 'neutral'} />}
              {p.name}
            </span>
            <span className="engine-stats">
              {s?.size !== undefined && (
                <Stat label="大小" mono>
                  {bytes(s.size)}
                </Stat>
              )}
              {s?.state === 'running' && <Moving s={s} />}
              {s?.source !== undefined && (
                <Stat label="来源">
                  <Chip icon={<Globe />}>{s.source}</Chip>
                </Stat>
              )}
              {s?.systemPackage !== undefined && (
                <Stat label="安装系统包">
                  <Chip>{s.systemPackage}</Chip>
                </Stat>
              )}
              {s?.seconds !== undefined && (
                <Stat label="用时" mono>
                  {seconds(s.seconds)}
                </Stat>
              )}
            </span>
          </div>
        )
      })}
      <Problem text={error} />
      {error && (
        <div className="add-actions">
          <button className="pill primary" onClick={onRetry}>
            重试
          </button>
          <button className="pill" onClick={onBack}>
            返回
          </button>
        </div>
      )}
    </StepCard>
  )
}

/** How far a part under way is: what was sent, how fast, and how long the rest takes at that speed. */
function Moving({ s }: { s: MachineInstallStep }) {
  const { sent, size, bytesPerSecond: speed } = s
  return (
    <>
      {sent !== undefined && (
        <Stat label="已上传" mono>
          {bytes(sent)}
        </Stat>
      )}
      {speed !== undefined && (
        <Stat label="速度" mono>
          {bytes(speed)}/s
        </Stat>
      )}
      {speed && size !== undefined && sent !== undefined && (
        <Stat label="剩余" mono>
          约 {timeLeft((size - sent) / speed)}
        </Stat>
      )}
    </>
  )
}

const seconds = (n: number | undefined) => (n === undefined ? '—' : `${Math.max(1, Math.round(n))} 秒`)
