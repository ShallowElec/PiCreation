import { useCallback, useRef } from 'react'
import type { BackendInfo, BackendSummary } from '@picreation/kernel/shared/api'
import type { PendingAsk } from '@picreation/kernel/shared/ask'
import { itemOffered } from '@picreation/kernel/shared/calls/worker'
import { sizeText } from '@picreation/kernel/shared/size'
import { studioAccepts, studioTitle, type StudioMedia } from '@picreation/kernel/shared/studio'
import type { LibraryItem, StudioKind } from '@picreation/plugin-api'
import { AskCard, useClaimAsks } from '../../ask/AskCard'
import { LibraryRow, ModelLicence } from '../../chrome/settings/libraryRow'
import { heldBy, OFFERED, useLocalOffer } from '../../chrome/settings/Models'
import { placeAt, type Where } from '../../places/places'
import { holds, useStore, type Store } from '../../store'
import type { Choice } from './actions'
import './StudioSetup.css'

/** Some engines have no downloadable offer: the model owner must obtain the files and accept the licence. */
const guides: [StudioKind[], string][] = [
  [['ocr'], 'PP-OCRv6 · CPU。在「获取模型」下载检测与识别模型。'],
  [['retype'], 'PixText · NVIDIA CUDA，需支持 BF16，显存至少 6 GB。模型包含复检用的 PP-OCRv6。'],
  [
    ['concept'],
    'EfficientSAM3 EV-M · CPU。仅限非商用科研。先核对 SAM 与 MobileCLIP 许可，再导入 Simon7108528/EfficientSAM3 的 efficientsam3_efficientvit.pt。',
  ],
  [['colorize'], 'Cadmium AnT v2 · CPU。使用自动补线时另需 Cadmium GapCloser。'],
  [
    ['fusion'],
    'stable-diffusion.cpp · 下载 FLUX.2 klein 4B、Qwen3 4B 和 Flux.2 VAE。独显至少 6 GB（四图需 8 GB）或 Apple 芯片统一内存至少 16 GB。',
  ],
  [
    ['retarget'],
    'One-to-All 1.3B-v2 · Windows 或 Linux x64，支持 BF16 的 NVIDIA 显卡，显存至少 12 GiB，系统内存至少 16 GiB（推荐 24 GiB）。模型文件约占 30.16 GB，另需运行环境与缓存空间。',
  ],
  [['spatial'], 'DA3 Small · CPU。下载模型并安装 FFmpeg。'],
  [['model3d'], 'TripoSR · 安装建模和前景分离模型。'],
  [['scene3d'], '本机渲染与姿态识别。输出视频或从视频迁移动作需要 FFmpeg。'],
  [
    ['videoEdit', 'remake'],
    'Tela · Windows 或 Linux x64，NVIDIA RTX 30/40/50 系列，驱动 570 及以上。MiniMax H3 社区许可不覆盖欧盟、英国、韩国和美国。确认符合许可后，导入 H3 或 Viggle INT4 模型文件夹。',
  ],
  [
    ['separate'],
    'audio.cpp · CPU、Vulkan 或 Metal。先取得 SAM 授权，导入 audio-cpp/SAM-Audio-GGUF 的 sam-audio-small-q8_0.gguf；逐帧蒙版需 FFmpeg 6 及以上动态库。',
  ],
  [
    ['lip'],
    'MuseTalk 1.5 · NVIDIA 或 CPU（较慢）。导入 TMElyralab/MuseTalk 的 musetalkV15/unet.pth，下载「MuseTalk 辅助模型」。商用前请向 HDTF 确认授权。',
  ],
]

const pluginAsk = (ask: PendingAsk) => ask.origin.kind === 'plugin'

/** The corner is inert behind a native modal. Bring its normal question, including the safe answer, above the toolbox. */
export function StudioAsks({ store }: { store: Store }) {
  useClaimAsks(pluginAsk)
  const dialog = useRef<HTMLDialogElement>(null)
  const asking = useStore(store, (s) => s.asks?.some(pluginAsk))
  const show = useCallback((on: boolean) => {
    if (on) dialog.current?.showModal()
    else dialog.current?.close()
  }, [])
  if (!asking) return null
  return (
    <dialog
      className="studio-permit"
      ref={dialog}
      aria-label="插件确认"
      onCancel={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
    >
      <AskCard store={store} only={pluginAsk} onShown={show} />
    </dialog>
  )
}

const bundled: StudioKind[] = [
  'ink',
  'pins',
  'vector',
  'align',
  'voice',
  'grade',
  'tryon',
  'matte',
  'clean',
  'manga',
  'tween',
  'keyer',
  'model3d',
  'scene3d',
]
const needed = (item: LibraryItem) => item.kind === 'model' && item.state !== 'installed' && item.state !== 'update'
const local = (engine: BackendSummary) => engine.local && !engine.machine && !engine.cloud && !engine.billed

/** The library keeps the plugin's id even after the main file gives the recipe its hash. */
const offered = ({ engine, model }: Choice) =>
  local(engine) && engine.library?.items.find((item) => item.id === (model.offer ?? model.id) && item.kind === 'model')

function destination(info: BackendInfo, engine: BackendSummary, item: LibraryItem): Where {
  if (engine.library?.unsupported || engine.library?.problem) return placeAt('engine', engine.plugin)
  return { ...(heldBy(engine, info.models, item) ? placeAt('models') : OFFERED), setting: itemOffered(engine.id, item.id) }
}

function installRow(row: ReturnType<typeof useLocalOffer>, choice: Choice, item: LibraryItem, open?: () => void) {
  const name = choice.tool.reconstruction ? choice.model.name : studioTitle[choice.tool.kind]
  // LibraryRow uses the tool name for both the heading and the install action.
  const display = choice.tool.reconstruction && item.name === name ? { ...item, name: choice.engine.name } : item
  return (
    <LibraryRow
      key={choice.key}
      {...row(choice.engine, display)}
      recommended={open ? false : item.recommended}
      tool={{ name, ...(open && { open }) }}
    />
  )
}

/** An editor keeps its licence visible even for an imported or already installed model. */
export function StudioInstall({ choice, store, online }: { choice: Choice; store: Store; online: boolean }) {
  const owner = useStore(store, (s) => holds(s, 'admin'))
  const item = offered(choice)
  const install = item && needed(item) && owner && online
  const row = useLocalOffer(store, !!install)
  const licence = (item && item.licence) || choice.model.licence
  if (!item || !install) {
    return (
      <>
        {licence && <ModelLicence licence={licence} />}
        {owner && !item && choice.tool.reconstruction && choice.blocked && (
          <div className="studio-plan">
            <p>{choice.blocked}</p>
          </div>
        )}
        {!owner && choice.blocked && <p>请联系所有者安装本地模型。</p>}
      </>
    )
  }
  return <ul className="library studio-packages">{installRow(row, choice, item)}</ul>
}

export function StudioSetup({
  store,
  online,
  info,
  media,
  choices,
  split,
  open,
}: {
  store: Store
  online: boolean
  info: BackendInfo
  media: StudioMedia | undefined
  choices: Choice[]
  split: boolean
  open: ((where: Where) => void) | undefined
}) {
  const owner = useStore(store, (s) => holds(s, 'admin'))
  const navigate = owner && open
  const packages = choices.flatMap((choice) => {
    const item = offered(choice)
    return item && needed(item) ? [{ choice, item }] : []
  })
  const row = useLocalOffer(store, !!navigate && online && packages.length > 0)
  // Offers without a catalog tool can include auxiliary weights; keep their link, never install them as a whole tool.
  const offers: { engine: BackendSummary; item: LibraryItem }[] = []
  if (navigate && media) {
    const listed = new Set<string>()
    for (const m of info.models) if (m.creative?.studio) listed.add(itemOffered(m.backend, m.offer ?? m.id))
    for (const engine of info.backends) {
      if (!local(engine)) continue
      for (const item of engine.library?.items ?? []) {
        if (!needed(item) || listed.has(itemOffered(engine.id, item.id))) continue
        const related = item.capabilities?.some((c) =>
          c === 'studio-audio'
            ? media.kind !== 'image'
            : c === 'studio-image'
              ? media.kind === 'image'
              : c === 'studio-video' && media.kind !== 'audio' && !split,
        )
        if (related) offers.push({ engine, item })
      }
    }
  }
  const absent =
    split || info.starting
      ? []
      : bundled.filter((kind) => studioAccepts({ kind, video: true, audio: true }, media) && !choices.some((c) => c.tool.kind === kind))
  const missing =
    split || info.starting
      ? []
      : guides.filter(([kinds]) =>
          kinds.some(
            (kind) => studioAccepts({ kind, video: true, audio: true }, media) && !choices.some((c) => c.tool.kind === kind && !c.blocked),
          ),
        )
  const needsComfy = !split && !info.starting && media?.kind === 'image' && !choices.some((choice) => choice.tool.reconstruction)
  const empty = !choices.some((choice) => !choice.blocked)
  return (
    <div className="studio-install">
      {navigate ? (
        <>
          <button type="button" className="link" onClick={() => navigate(placeAt('engine'))}>
            引擎与平台
          </button>
          <button type="button" className="link" onClick={() => navigate(OFFERED)}>
            获取模型
          </button>
          <button type="button" className="link" onClick={() => navigate(placeAt('models'))}>
            前往模型库
          </button>
        </>
      ) : (
        <span>需要更多工具时，请联系所有者安装本地模型。</span>
      )}
      {navigate && online && !!packages.length && (
        <ul className="library studio-packages" aria-label="可安装的本地创作工具">
          {packages.map(({ choice, item }) => installRow(row, choice, item, () => navigate(destination(info, choice.engine, item))))}
        </ul>
      )}
      {!!absent.length && (
        <p>
          未载入：{absent.map((kind) => studioTitle[kind]).join('、')}。
          {navigate && (
            <button type="button" className="link" onClick={() => navigate(placeAt('plugins'))}>
              检查插件
            </button>
          )}
        </p>
      )}
      {(!!missing.length || needsComfy) && (
        <details className="studio-plan" open={empty && !packages.length}>
          <summary>本机配置与模型许可</summary>
          <p>自备模型请先核对许可，在「模型库」导入文件或文件夹。运行环境可在「引擎与平台」管理。</p>
          <dl>
            {needsComfy && (
              <div>
                <dt>TRELLIS.2、Pixal3D</dt>
                <dd>
                  在「引擎与平台」安装 ComfyUI，再回到「图片建模」一键安装权重。已有本机实例时，在同一页的「版本与设置」填写 ComfyUI
                  地址（仅限回环地址），并自行安装权重。
                </dd>
              </div>
            )}
            {missing.map(([kinds, help]) => (
              <div key={kinds[0]}>
                <dt>{kinds.map((kind) => studioTitle[kind]).join('、')}</dt>
                <dd>{help}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}
      {navigate && !!offers.length && (
        <details className="studio-plan" open={empty && !packages.length}>
          <summary>可安装的本地创作模型</summary>
          {offers.map(({ engine, item }) => {
            const unavailable = engine.library?.unsupported || engine.library?.problem
            return (
              <div key={engine.id + ':' + item.id}>
                <button type="button" className="link" onClick={() => navigate(destination(info, engine, item))}>
                  {item.name}
                </button>
                {' · '}
                {unavailable ||
                  item.problem ||
                  (item.state === 'downloading' ? (item.paused ? '下载已暂停' : '下载中') : item.note || engine.name)}
                {!!item.size && ` · ${sizeText(item.size)}`}
                {item.licence &&
                  (item.licence.terms || item.licence.url ? (
                    <ModelLicence licence={item.licence} />
                  ) : (
                    ` · ${item.licence.name}${item.licence.commercial ? '' : '（非商用）'}`
                  ))}
              </div>
            )
          })}
        </details>
      )}
    </div>
  )
}
