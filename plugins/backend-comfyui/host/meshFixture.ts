/** Native ComfyUI 0.49.3 /object_info ports used in the two single-view graphs, without labels and other editor metadata. */
import type { NodeInfo, ObjectInfo } from './editor.ts'

type Inputs = Record<string, string | unknown[]>
function inputs(ports: Inputs) {
  return Object.fromEntries(Object.entries(ports).map(([key, type]) => [key, typeof type === 'string' ? [type] : type]))
}
const node =
  (module: string) =>
  (required: Inputs, output: string[], optional?: Inputs): NodeInfo => ({
    python_module: module === 'nodes' ? module : `comfy_extras.nodes_${module}`,
    input: { required: inputs(required), ...(optional ? { optional: inputs(optional) } : {}) },
    output,
  })
const combo = (...options: string[]) => ['COMBO', { options }]
const mode = (key: string, fields: Inputs) => ['COMFY_DYNAMICCOMBO_V3', { options: [{ key, inputs: { required: inputs(fields) } }] }]

export function meshInfo(installed = true): ObjectInfo {
  const weights = (...names: string[]) => (installed ? names.map((name) => `${name}.safetensors`) : [])
  const core = node('nodes')
  const stages = node('trellis2')
  const mesh = node('mesh_postprocess')
  const geometry = node('moge')
  const pair = { positive: 'CONDITIONING', negative: 'CONDITIONING' }
  const latent = ['CONDITIONING', 'CONDITIONING', 'LATENT']
  const condition = { clip_vision_model: 'CLIP_VISION', image: 'IMAGE' }
  const decode = { samples: 'LATENT', vae: 'VAE' }
  const bake = { low_poly: 'MESH', high_poly: 'MESH', resolution: 'INT' }
  return {
    LoadImage: core({ image: [[]] }, ['IMAGE', 'MASK']),
    PreviewImage: { ...core({ images: 'IMAGE' }, ['IMAGE']), output_node: true },
    UNETLoader: core({ unet_name: [weights('trellis_2_int8_convrot', 'pixal3d_int8_convrot')], weight_dtype: [['default']] }, ['MODEL']),
    VAELoader: core({ vae_name: [weights('trellis_2_shape_vae_bf16', 'trellis_2_texture_vae_bf16')] }, ['VAE']),
    CLIPVisionLoader: core({ clip_name: [weights('dino_v3_L_naf_fp32')] }, ['CLIP_VISION']),
    KSampler: core(
      {
        model: 'MODEL',
        seed: 'INT',
        steps: 'INT',
        cfg: 'FLOAT',
        sampler_name: [['euler']],
        scheduler: [['normal', 'simple']],
        ...pair,
        latent_image: 'LATENT',
        denoise: 'FLOAT',
      },
      ['LATENT'],
    ),
    LoadBackgroundRemovalModel: node('bg_removal')({ bg_removal_name: combo(...weights('birefnet')) }, ['BACKGROUND_REMOVAL']),
    RemoveBackground: node('bg_removal')({ bg_removal_model: 'BACKGROUND_REMOVAL', image: 'IMAGE' }, ['MASK'], { resolution: 'INT' }),
    ImageCropToMask: node('images')(
      { images: 'IMAGE', masks: 'MASK', width: 'INT', height: 'INT', pad_factor: 'FLOAT', grow_mask: 'INT', background: 'COLOR' },
      ['IMAGE'],
    ),
    LoadMoGeModel: geometry({ model_name: combo(...weights('moge_2_vitl_normal_fp16')) }, ['MOGE_MODEL']),
    MoGeInference: geometry(
      {
        moge_model: 'MOGE_MODEL',
        image: 'IMAGE',
        resolution_level: 'INT',
        fov_x_degrees: 'FLOAT',
        batch_size: 'INT',
        force_projection: 'BOOLEAN',
        apply_mask: 'BOOLEAN',
        refine_steps: 'INT',
      },
      ['MOGE_GEOMETRY'],
    ),
    MoGeGeometryToFOV: geometry({ moge_geometry: 'MOGE_GEOMETRY', axis: combo('horizontal'), unit: combo('degrees') }, ['FLOAT', 'FLOAT']),
    CFGOverride: node('custom_sampler')({ model: 'MODEL', cfg: 'FLOAT', start_percent: 'FLOAT', end_percent: 'FLOAT' }, ['MODEL']),
    RescaleCFG: node('model_advanced')({ model: 'MODEL', multiplier: 'FLOAT' }, ['MODEL']),
    ModelSamplingSD3: node('model_advanced')({ model: 'MODEL', shift: 'FLOAT' }, ['MODEL']),
    Trellis2Conditioning: stages(condition, ['CONDITIONING', 'CONDITIONING']),
    Pixal3DConditioning: stages({ ...condition, camera_angle_x: 'FLOAT' }, ['CONDITIONING', 'CONDITIONING']),
    EmptyTrellis2LatentStructure: stages({ batch_size: 'INT' }, ['LATENT']),
    VaeDecodeStructureTrellis2: stages({ ...decode, resolution: combo('32') }, ['VOXEL']),
    Trellis2ShapeStage: stages({ ...pair, voxel: 'VOXEL' }, latent),
    Trellis2UpsampleStage: stages({ ...pair, shape_latent: 'LATENT', vae: 'VAE', target_resolution: 'INT' }, latent),
    Trellis2TextureStage: stages({ ...pair, shape_latent: 'LATENT' }, latent),
    VaeDecodeShapeTrellis: stages(decode, ['MESH', 'SHAPE_SUBDIVIDES']),
    VaeDecodeTextureTrellis: stages({ ...decode, shape_subdivides: 'SHAPE_SUBDIVIDES' }, ['VOXEL']),
    RemeshMesh: mesh(
      {
        mesh: 'MESH',
        resolution: 'INT',
        sign_mode: mode('solid', { fill: 'FLOAT', qef: 'BOOLEAN' }),
        band: 'FLOAT',
        project_back: 'FLOAT',
        fix_poles: 'BOOLEAN',
        smooth_iters: 'INT',
        drop_small_components: 'FLOAT',
        precluster_max_verts: 'INT',
      },
      ['MESH'],
    ),
    DecimateMesh: mesh({ mesh: 'MESH', target_face_count: 'INT', placement_mode: mode('midpoint', {}) }, ['MESH']),
    MeshSmoothNormals: mesh({ mesh: 'MESH', crease_angle: 'FLOAT' }, ['MESH']),
    UnwrapMesh: mesh({ mesh: 'MESH', segmenter: combo('pec'), resolution: 'INT', padding: 'INT', weld_distance: 'FLOAT' }, ['MESH']),
    BakeTextureFromVoxel: mesh({ mesh: 'MESH', voxel_colors: 'VOXEL', texture_size: 'INT' }, ['IMAGE', 'IMAGE', 'IMAGE'], {
      reference_mesh: 'MESH',
    }),
    BakeNormalMapFromMesh: mesh({ ...bake, cage_distance: 'FLOAT', ignore_backfaces: 'BOOLEAN' }, ['IMAGE']),
    BakeAmbientOcclusion: mesh({ ...bake, samples: 'INT', max_distance: 'FLOAT', strength: 'FLOAT', bias: 'FLOAT' }, ['IMAGE']),
    ApplyTextureToMesh: mesh({ mesh: 'MESH', base_color: 'IMAGE' }, ['MESH'], {
      metallic: 'IMAGE',
      roughness: 'IMAGE',
      occlusion: 'IMAGE',
      normal_map: 'IMAGE',
    }),
    RenderMesh: mesh({ mesh: 'MESH', mode: combo('auto', 'solid'), width: 'INT', height: 'INT', background: 'COLOR' }, ['IMAGE', 'MASK']),
    MeshToFile3D: node('save_3d')({ mesh: 'MESH' }, ['FILE_3D_GLB']),
    Save3DAdvanced: {
      ...node('save_3d')(
        { model_3d: 'FILE_3D_GLB,FILE_3D_GLTF,FILE_3D', filename_prefix: 'STRING', viewport_state: 'LOAD_3D', width: 'INT', height: 'INT' },
        ['FILE_3D', 'LOAD_3D_MODEL_INFO', 'LOAD_3D_CAMERA', 'INT', 'INT'],
      ),
      output_node: true,
    },
  }
}
