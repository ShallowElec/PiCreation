import { newScene } from '@picreation/kernel/shared/scene3d'
import { studioMedia } from '@picreation/kernel/shared/studio'
import { useState } from 'react'
import { Choice, Field, Slider } from '../controls'
import { MediaPicker, type EditorProps } from './fields'
import { Preview } from './Preview'
import { SceneViewport } from './SceneViewport'
import './pictureSurface.css'
import './motionTools.css'
import './scene3d.css'

type Props = EditorProps<'model3d'>
const backgrounds = [
  { value: 'remove', label: '自动抠图' },
  { value: 'alpha', label: '使用透明度' },
  { value: 'keep', label: '保留背景' },
]
const backgroundHint = {
  remove: '有透明背景时直接使用，否则先在本机抠出主体。',
  alpha: '原图需要同时包含可见主体和透明区域。',
  keep: '按整张图缩放，不抠图。适合背景干净、颜色均匀的原图。',
}
const resolutions = [96, 128, 192, 256].map((size) => ({ value: String(size), label: String(size) }))
const pbrTextures = [1024, 2048].map((size) => ({ value: String(size), label: String(size) }))
const textures = [{ value: '0', label: '顶点色' }, { value: '512', label: '512' }, ...pbrTextures]

export function Model3dEditor({ store, tool, spec, media, set, result }: Props) {
  const { reconstruction } = tool
  const source = media[0]!
  const original = result?.made?.recipe.creation?.studio
  const previous = result?.mesh && original?.spec.kind === 'model3d' && original.media[0]?.asset === source.asset ? result : undefined
  const [scene] = useState(newScene)
  const [inspect, show] = useState(false)
  const fillLabel = spec.background === 'keep' ? '原图占比' : '主体占比'
  return (
    <div className="studio-picture studio-motion studio-scene scene-model">
      <div className="scene-stage">
        {previous && (
          <Choice
            label="建模对照"
            value={inspect ? 'model' : 'source'}
            options={[
              { value: 'source', label: '建模原图' },
              { value: 'model', label: '上次模型' },
            ]}
            onChange={(value) => show(value === 'model')}
          />
        )}
        {previous && inspect ? (
          <>
            <SceneViewport spec={scene} media={[studioMedia(previous)]} />
            <small>查看的是上次生成的模型，未应用本次修改。</small>
          </>
        ) : (
          <Preview media={source} key={source.asset} label="建模原图" />
        )}
        <div className="studio-picture-row">
          <MediaPicker
            store={store}
            kinds={['image']}
            label="更换建模原图"
            onPick={(image) => {
              show(false)
              set(spec, [image])
            }}
          />
          <small>单个主体 · 宽高各 32–8192 像素，总像素不超过 4096 × 4096</small>
        </div>
      </div>
      <aside>
        <section>
          {reconstruction ? (
            <>
              <strong>自动抠图 · 主体裁剪</strong>
              <small>按主体范围裁剪。占比越小，四周留白越多。</small>
            </>
          ) : (
            <>
              <strong>背景处理</strong>
              <Choice
                label="背景处理"
                value={spec.background}
                options={backgrounds}
                onChange={(background) => set({ ...spec, background: background as Props['spec']['background'] })}
              />
              <small>{backgroundHint[spec.background]}</small>
            </>
          )}
          <Field label={fillLabel}>
            <Slider
              name={fillLabel}
              min={0.5}
              max={1}
              step={0.001}
              value={spec.fill}
              format={(v) => `${+(v * 100).toFixed(1)}%`}
              scale={100}
              onCommit={(fill) => set({ ...spec, fill })}
            />
          </Field>
        </section>
        <section>
          {reconstruction ? (
            <strong>
              {reconstruction === 'trellis2' ? '高质量建模' : '还原优先'} · 分辨率 {spec.resolution}
            </strong>
          ) : (
            <>
              <strong>网格精度</strong>
              <Choice
                label="网格精度"
                value={String(spec.resolution)}
                options={resolutions}
                onChange={(size) => set({ ...spec, resolution: Number(size) as Props['spec']['resolution'] })}
              />
              <small>精度越高，提取网格需要的时间和内存越多。</small>
            </>
          )}
          <strong>贴图尺寸</strong>
          <Choice
            label="贴图尺寸"
            value={String(spec.texture)}
            options={reconstruction ? pbrTextures : textures}
            onChange={(size) => set({ ...spec, texture: Number(size) as Props['spec']['texture'] })}
          />
          <small>
            {reconstruction
              ? `保留 ${spec.texture} × ${spec.texture} 的 PBR 贴图，包含底色、粗糙度和金属度。`
              : spec.texture
                ? `将颜色烘焙为 ${spec.texture} × ${spec.texture} 的 UV 贴图。`
                : '颜色存入网格顶点，不生成贴图。'}
          </small>
        </section>
        <section>
          <strong>GLB 模型 · 768 × 768 预览图</strong>
          <small>生成后从结果卡打开「三维场景」，可继续调整材质、绑定和机位。</small>
        </section>
      </aside>
    </div>
  )
}
