/** Performance belongs to a particular model, task and device, not to an engine in the abstract. */
import { useState } from 'react'
import type { BackendInfo, BackendSummary, GpuState } from '@picreation/kernel/shared/api'
import { gb } from '@picreation/kernel/shared/gpu'
import { roleName, type Role } from '@picreation/kernel/shared/image'
import { refHash } from '@picreation/kernel/shared/models'
import { benchmarkPeers, sameDevice, type RunSample, type Workload } from '@picreation/kernel/shared/performance'
import type { EngineBenchmark, EngineVariant } from '@picreation/plugin-api'
import { dateTime, tierName } from '../../labels'
import { useStore, type Store } from '../../store'
import { Chip, CountBadge, Stat } from '../../ui/labels'
import { bytes, Group, Row } from './primitives'

type Devices = GpuState['devices']
const PHASE: Record<EngineBenchmark['phase'], string> = {
  total: '总用时',
  cold: '冷启动用时',
  warm: '热启动用时',
  load: '模型加载',
  step: '单步用时',
  dit: '仅 DiT 推理',
}
const OUTPUT = { image: '图片', video: '视频', audio: '音频' }

export const sampleTime = (seconds: number) => (seconds < 0.01 ? '<0.01 秒' : `${Number(seconds.toFixed(2))} 秒`)

/** Never reduce unrelated workloads or stages to a single speed on the card. */
export function performanceSummary(b: BackendSummary, devices: Devices) {
  if (devices.length !== 1) return '未确定运行显卡'
  const runs = b.history?.reduce((n, sample) => n + Number(sameDevice(sample, devices)), 0)
  if (runs) return `本机实测 ${runs} 次`
  let tests = 0
  for (const v of b.variants ?? []) {
    for (const test of v.benchmarks ?? []) if (sameDevice(test, devices)) tests++
  }
  return tests ? `同款显卡测试 ${tests} 条` : '当前显卡暂无实测'
}

export function Source({ test }: { test: EngineBenchmark }) {
  return (
    <a className="link" href={test.url} target="_blank" rel="noreferrer">
      {test.source === 'standard' ? 'PiCreation 标准测试' : '上游测试'}
    </a>
  )
}

export function Variant({ variant }: { variant: EngineVariant }) {
  return (
    <>
      <Chip>{variant.precision}</Chip>
      <Chip>{variant.format}</Chip>
    </>
  )
}

/** A missing condition is not zero. In particular a source that omits its inputs did not necessarily time text-to-image. */
export function TaskFacts({ work }: { work: EngineBenchmark | Workload }) {
  const { width, height, frames, fps, steps, tier, inputs } = work
  const requested = 'mode' in work
  return (
    <>
      <Stat label="任务">{OUTPUT[work.output]}</Stat>
      {width && height ? (
        <Stat label={requested ? '目标分辨率' : '分辨率'} mono>{`${width} × ${height}`}</Stat>
      ) : (
        <>
          {width && <Stat label="宽">{width}</Stat>}
          {height && <Stat label="高">{height}</Stat>}
        </>
      )}
      {steps && <Stat label={requested ? '配方步数' : '步数'}>{steps}</Stat>}
      {tier && <Stat label={requested ? '配方质量' : '质量'}>{tierName(tier)}</Stat>}
      {frames && <Stat label={requested ? '目标帧数' : '帧数'}>{frames}</Stat>}
      {fps && <Stat label={requested ? '目标帧率' : '帧率'}>{fps} fps</Stat>}
      {inputs !== undefined && (
        <Stat label="输入">
          {!inputs
            ? '纯文本'
            : requested
              ? `${inputs} 张（${work.mode
                  .split(',')
                  .map((r) => roleName[r as Role])
                  .join('、')}）`
              : `${inputs} 张参考图`}
        </Stat>
      )}
    </>
  )
}

type Reading = { sample: RunSample } | { variant: EngineVariant; test: EngineBenchmark }

function Measurement({ reading, info, b }: { reading: Reading; info: BackendInfo; b: BackendSummary }) {
  const local = 'sample' in reading
  const record = local ? reading.sample : reading.test
  const work = local ? reading.sample.work : reading.test
  const peers = local ? [] : benchmarkPeers(info, b.id, reading.variant, reading.test)
  const hash = local && refHash(reading.sample.model)
  const variant = local
    ? b.variants?.find((v) => (v.sha256 && hash ? hash === v.sha256 : reading.sample.model === v.model))
    : reading.variant
  return (
    <li className="library-item">
      <div className="library-text">
        <span className="engine-chips">
          <span>{local ? reading.sample.name : reading.variant.name}</span>
          {variant && <Variant variant={variant} />}
          {local ? <Chip tone="accent">本机实测</Chip> : <Source test={reading.test} />}
        </span>
        <span className="library-facts">
          <Stat label={local ? '总用时' : PHASE[reading.test.phase]} mono>
            {local ? sampleTime(record.seconds) : `${record.seconds} 秒`}
          </Stat>
          {record.peakBytes && (
            <Stat label={local ? '采样峰值显存' : '峰值显存'} mono>
              {gb(record.peakBytes)}
            </Stat>
          )}
          {!local && reading.test.ramBytes && (
            <Stat label="峰值内存" mono>
              {gb(reading.test.ramBytes)}
            </Stat>
          )}
          <TaskFacts work={work} />
        </span>
        <span className="library-facts">
          <Stat label="显卡">{record.gpu ?? '未注明'}</Stat>
          {local ? (
            <>
              <Stat label="显存容量">{gb(reading.sample.totalBytes)}</Stat>
              {/* A server's endpoint fingerprint distinguishes measurements; it is not a software version. */}
              <Stat label="运行版本">{reading.sample.build.replace(/(?:^| · )[a-f0-9]{64}$/i, '') || '未注明'}</Stat>
              <Stat label="生成时间">{dateTime(reading.sample.at)}</Stat>
            </>
          ) : (
            <>
              {reading.test.vramGiB && <Stat label="显存容量">{reading.test.vramGiB} GB</Stat>}
              {reading.test.ramGiB && <Stat label="内存容量">{reading.test.ramGiB} GB</Stat>}
              {reading.test.os && <Stat label="系统">{reading.test.os}</Stat>}
              {reading.test.version && <Stat label="引擎版本">{reading.test.version}</Stat>}
              {reading.test.date && <Stat label="测试日期">{reading.test.date}</Stat>}
            </>
          )}
        </span>
        {!local && reading.test.note && <small>{reading.test.note}</small>}
        {peers.map(({ backend, benchmark }) => (
          <span key={backend.id} className="library-facts">
            <Stat label="同组测试">{backend.name}</Stat>
            <Stat label={PHASE[benchmark.phase]} mono>
              {benchmark.seconds} 秒
            </Stat>
            {benchmark.peakBytes && (
              <Stat label="峰值显存" mono>
                {gb(benchmark.peakBytes)}
              </Stat>
            )}
            {benchmark.version && <Stat label="引擎版本">{benchmark.version}</Stat>}
            {benchmark.note && <small>{benchmark.note}</small>}
          </span>
        ))}
      </div>
    </li>
  )
}

/** Keep each sample intact, including old builds and cards no longer present. The kernel supplies newest first. */
export function PerformanceDetails({ store, b, devices }: { store: Store; b: BackendSummary; devices: Devices }) {
  const info = useStore(store, (s) => s.backend)
  const [others, setOthers] = useState(false)
  const [all, setAll] = useState(false)
  const local: Reading[] = []
  const tests: Reading[] = []
  const other: Reading[] = []
  for (const sample of b.history ?? []) (sameDevice(sample, devices) ? local : other).push({ sample })
  for (const variant of b.variants ?? []) {
    for (const test of variant.benchmarks ?? []) (sameDevice(test, devices) ? tests : other).push({ variant, test })
  }
  const readings = (rows: Reading[], label: string) => (
    <ul className="library" aria-label={label}>
      {rows.map((reading, i) => (
        <Measurement key={i} reading={reading} info={info} b={b} />
      ))}
    </ul>
  )
  return (
    <div className="engine-details">
      <Group title="性能记录" note={devices.length === 1 ? devices[0]?.name : '未确定运行显卡，测试记录仅供参考。'}>
        {!local.length && !tests.length && devices.length === 1 && <Row label="当前显卡暂无实测" />}
        {local.length > 0 && readings(all ? local : local.slice(0, 3), '本机实测')}
        {local.length > 3 && (
          <button className="library-more link" aria-expanded={all} onClick={() => setAll(!all)}>
            {all ? '收起历史记录' : `查看全部 ${local.length} 次本机实测`}
          </button>
        )}
        {tests.length > 0 && readings(tests, '同款显卡测试')}
        {other.length > 0 && (
          <button className="library-more link" aria-expanded={others} onClick={() => setOthers(!others)}>
            {others ? '收起其他硬件记录' : '其他硬件记录'}
            <CountBadge count={other.length} />
          </button>
        )}
        {others && other.length > 0 && readings(other, '其他硬件记录')}
      </Group>
      {!!b.variants?.length && (
        <Group title="模型与硬件要求" note={b.library?.unsupported}>
          <ul className="library">
            {b.variants.map((variant, i) => {
              const item = b.library?.items.find((item) => item.id === variant.offer)
              return (
                <li key={i} className="library-item">
                  <div className="library-text">
                    <span className="engine-chips">
                      {variant.name}
                      <Variant variant={variant} />
                      {item?.state === 'available' && item.size !== undefined && <Chip>需下载 {bytes(item.size)}</Chip>}
                    </span>
                    {variant.note && <small>{variant.note}</small>}
                  </div>
                </li>
              )
            })}
          </ul>
        </Group>
      )}
    </div>
  )
}
