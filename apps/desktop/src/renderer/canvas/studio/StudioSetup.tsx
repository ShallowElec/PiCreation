import type { BackendInfo } from '@picreation/kernel/shared/api'
import { itemOffered } from '@picreation/kernel/shared/calls/worker'
import { sizeText } from '@picreation/kernel/shared/size'
import { studioAccepts, studioTitle, type StudioMedia } from '@picreation/kernel/shared/studio'
import type { StudioKind } from '@picreation/plugin-api'
import { heldBy, OFFERED } from '../../chrome/settings/Models'
import { placeAt, type Where } from '../../places/places'
import type { Choice } from './actions'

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

export function StudioSetup({
  info,
  media,
  choices,
  split,
  open,
}: {
  info: BackendInfo
  media: StudioMedia
  choices: Choice[]
  split: boolean
  open: ((where: Where) => void) | undefined
}) {
  const offers = open
    ? info.backends.flatMap((engine) =>
        !engine.local || engine.machine || engine.cloud || engine.billed
          ? []
          : (engine.library?.items ?? []).flatMap((item) =>
              item.kind === 'model' &&
              item.state !== 'installed' &&
              item.state !== 'update' &&
              item.capabilities?.some((c) =>
                c === 'studio-audio'
                  ? media.kind !== 'image'
                  : c === 'studio-image'
                    ? media.kind === 'image'
                    : c === 'studio-video' && media.kind !== 'audio' && !split,
              )
                ? [{ engine, item }]
                : [],
            ),
      )
    : []
  const missing = split
    ? []
    : guides.filter(([kinds]) =>
        kinds.some(
          (kind) => studioAccepts({ kind, video: true, audio: true }, media) && !choices.some((c) => c.tool.kind === kind && !c.blocked),
        ),
      )
  const empty = !choices.some((choice) => !choice.blocked)
  return (
    <div className="studio-install">
      {open ? (
        <>
          <button type="button" className="link" onClick={() => open(placeAt('engine'))}>
            引擎与平台
          </button>
          <button type="button" className="link" onClick={() => open(OFFERED)}>
            获取模型
          </button>
          <button type="button" className="link" onClick={() => open(placeAt('models'))}>
            前往模型库
          </button>
        </>
      ) : (
        <span>需要更多工具时，请联系所有者安装本地模型。</span>
      )}
      {!!missing.length && (
        <details className="studio-plan" open={empty}>
          <summary>本机配置与模型许可</summary>
          <p>先在「引擎与平台」安装运行环境。自备模型在「模型库」导入文件或文件夹，不会自动下载或代你接受许可。</p>
          <dl>
            {missing.map(([kinds, help]) => (
              <div key={kinds[0]}>
                <dt>{kinds.map((kind) => studioTitle[kind]).join('、')}</dt>
                <dd>{help}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}
      {open && !!offers.length && (
        <details className="studio-plan" open={empty}>
          <summary>可安装的本地创作模型</summary>
          {offers.map(({ engine, item }) => {
            const unavailable = engine.library?.unsupported || engine.library?.problem
            return (
              <p key={engine.id + ':' + item.id}>
                <button
                  type="button"
                  className="link"
                  onClick={() =>
                    open(
                      unavailable
                        ? placeAt('engine', engine.plugin)
                        : {
                            ...(heldBy(engine, info.models, item) ? placeAt('models') : OFFERED),
                            setting: itemOffered(engine.id, item.id),
                          },
                    )
                  }
                >
                  {item.name}
                </button>
                {' · '}
                {unavailable ||
                  item.problem ||
                  (item.state === 'downloading' ? (item.paused ? '下载已暂停' : '下载中') : item.note || engine.name)}
                {!!item.size && ` · ${sizeText(item.size)}`}
                {item.licence && ` · ${item.licence.name}${item.licence.commercial ? '' : '（非商用）'}`}
              </p>
            )
          })}
        </details>
      )}
    </div>
  )
}
