/**
 * The Comfy Registry packs whose `install.py` PiCreation has read, with what each script does written down as steps the
 * plugin carries out instead, since it never runs a pack's install script. Each entry was written from the script at the
 * version named beside it and holds that script's SHA-256: another version is installed only while its script is the
 * same, so a script that changed is not trusted to do what its steps say.
 */
import type { NodePack } from './nodes.ts'
import type { ModelFile } from './templates.ts'

export interface PackSteps {
  /** The SHA-256 of the `install.py` reviewed. */
  script: string
  /** Index packages the script installs beyond the pack's requirements, into the environment derived for the packs. */
  requirements?: string[]
  /** By the CUDA major version the PyTorch of ComfyUI's environment is built for, a package the script installs; none without CUDA. */
  byCuda?: Record<string, string>
  /**
   * The model files the script downloads, which the library offers once the pack is installed. Each is pinned to its
   * SHA-256, which the queue checks, as some are pickles that run code when loaded.
   */
  files?: ModelFile[]
  /** The folders the script makes, under ComfyUI's base folder. */
  folders?: string[]
}

/** The commit of Bingsu/adetailer the Impact Subpack's detectors are taken from, so the file behind the pinned hash stays. */
const ADETAILER = 'https://huggingface.co/Bingsu/adetailer/resolve/53cc19de382014514d9d4038601d261a7faa9b7b'
const detector = (folder: 'bbox' | 'segm', name: string, sha256: string): ModelFile => ({
  name,
  url: `${ADETAILER}/${name}`,
  directory: `ultralytics/${folder}`,
  sha256,
  loader: 'UltralyticsDetectorProvider',
})

const STEPS = new Map<string, PackSteps>([
  [
    // 9.6.1. The script also writes impact-pack.ini, which the pack writes itself with the same defaults the first time
    // it reads its settings, and removes the subpack folders older releases had inside the pack, which its Registry
    // archive does not hold.
    'comfyui-impact-pack',
    {
      script: 'fd7c624d66b20669aaff7881f3a01b798656997c4cc76ad035e76f5ac914fcf4',
      files: [
        {
          name: 'sam_vit_b_01ec64.pth',
          url: 'https://dl.fbaipublicfiles.com/segment_anything/sam_vit_b_01ec64.pth',
          directory: 'sams',
          sha256: 'ec2df62732614e57411cdcf32a23ffdf28910380d03139ee0f4fcbe91eb8c912',
          loader: 'SAMLoader',
        },
      ],
      folders: ['models/onnx'],
    },
  ],
  [
    // 1.3.6: the face, hand and person detectors FaceDetailer's examples load.
    'comfyui-impact-subpack',
    {
      script: '036d57b1f84dfcdff5508115a5158f4ea1629ca9a66d05a0e948144bf4490312',
      files: [
        detector('bbox', 'face_yolov8m.pt', '717923c19b3f4bbf5250b728f1fa6b2cb72a33aed1d236ea9caf0e21ad943e5f'),
        detector('bbox', 'hand_yolov8s.pt', '70b540063fbc385736d8258970744a4afbc4cbf7932134bae3b24cdadeadec06'),
        detector('segm', 'person_yolov8m-seg.pt', 'c8ab26f517173b1fe8342d336a09f443eb61cb08dcbfc78d53fff4c2547ae81e'),
      ],
      folders: ['models/ultralytics/bbox', 'models/ultralytics/segm'],
    },
  ],
  [
    // 1.0.11. The script installs requirements-no-cupy.txt, then the CuPy of the CUDA that PyTorch's libraries name.
    'comfyui-frame-interpolation',
    {
      script: 'a372fcab00c94b31a3b2988ff98b1c8563b549f211281013ceacb84f59da57f0',
      requirements: ['torch', 'numpy', 'einops', 'opencv-contrib-python', 'kornia', 'scipy', 'Pillow', 'torchvision', 'tqdm'],
      byCuda: { '12': 'cupy-cuda12x', '13': 'cupy-cuda13x' },
    },
  ],
])

/** The reviewed steps of `pack`, which only a Registry pack has, as the list goes by Registry id. */
export const stepsOf = (pack: Pick<NodePack, 'id' | 'source'>): PackSteps | undefined =>
  pack.source === 'registry' ? STEPS.get(pack.id) : undefined
