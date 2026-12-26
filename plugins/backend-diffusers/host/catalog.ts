/** File sizes and SHA-256 from the authors' pinned snapshots. Only safetensors weights and the pipeline's data files. */
export interface Snapshot {
  repo: string
  revision: string
  files: readonly (readonly [name: string, size: number, sha256: string])[]
}

export const layered = {
  repo: 'Qwen/Qwen-Image-Layered',
  revision: '8f0ca708dfff6ba1dd5f2d85d78f8c108a040bcf',
  files: [
    ['model_index.json', 515, 'bf93009713ea70899267db47ae7fa06b540236733c82d57908fe7ec47d28507a'],
    ['processor/added_tokens.json', 605, '58b54bbe36fc752f79a24a271ef66a0a0830054b4dfad94bde757d851968060b'],
    ['processor/chat_template.json', 1049, '94174d7176c52a7192f96fc34eb2cf23c7c2059d63cdbfadca1586ba89731fb7'],
    ['processor/merges.txt', 1671853, '8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5'],
    ['processor/preprocessor_config.json', 572, '29d27c703e5186231bc2ca07a876738a9f67ef5cb300ea2f72cf4048170d090d'],
    ['processor/special_tokens_map.json', 613, '76862e765266b85aa9459767e33cbaf13970f327a0e88d1c65846c2ddd3a1ecd'],
    ['processor/tokenizer.json', 11421896, '9c5ae00e602b8860cbd784ba82a8aa14e8feecec692e7076590d014d7b7fdafa'],
    ['processor/tokenizer_config.json', 7297, '25b69e8537bdfad786fe0830bc02d33d9daffdb9186cfb71c86805703abb8465'],
    ['processor/vocab.json', 2776833, 'ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910'],
    ['scheduler/scheduler_config.json', 482, '62feb23bf1a8a59695435a23caed6cd073d6ed5b1175e15d1e937ec8c055ef1a'],
    ['text_encoder/config.json', 1489, 'dd3751d7ec57b72c4ec75a7fdd700da066222904640001954fa1448b4b3271fe'],
    ['text_encoder/generation_config.json', 244, '17cc73e9565fe274e743aab774d5cae090b8a9d2e90079cf1b6cd1c79885baa7'],
    ['text_encoder/model-00001-of-00004.safetensors', 4968243304, 'd725335e4ea2399be706469e4b8807716a8fa64bd03468252e9f7acf2415fee4'],
    ['text_encoder/model-00002-of-00004.safetensors', 4991495816, 'b1830db6908dcc76df3a71492acbcf2b8cac130114cf1f3c2d9edae8de8c6de3'],
    ['text_encoder/model-00003-of-00004.safetensors', 4932751040, '09c1807c6d00d7cab94f7db39d4c02ebb8537225ccde383861ac48db97945aa6'],
    ['text_encoder/model-00004-of-00004.safetensors', 1691924384, '5dd068336d14d45ffb43cef374d286cc6ba9d8741b028f90a7d040d847961f4a'],
    ['text_encoder/model.safetensors.index.json', 57619, '3067e9b0f35596ff3426a0d0ec8c982a51fa1e110c4fc30dcf3be9ea37409df6'],
    ['tokenizer/added_tokens.json', 605, '58b54bbe36fc752f79a24a271ef66a0a0830054b4dfad94bde757d851968060b'],
    ['tokenizer/merges.txt', 1671853, '8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5'],
    ['tokenizer/special_tokens_map.json', 613, '76862e765266b85aa9459767e33cbaf13970f327a0e88d1c65846c2ddd3a1ecd'],
    ['tokenizer/tokenizer_config.json', 7256, '2f58f4bbd7bbce15d683f525954ef3a92cd82f5e06415a9c513859bf8ab72436'],
    ['tokenizer/vocab.json', 3383407, '87a257b04b17642a0688c98cd1df89c398bda4fee532d6f88b38a659ecb4ac8d'],
    ['transformer/config.json', 424, '74f0a7be28597c3331c7fd1198a6094f64470281d380d7b7d66e14582a1ef3e2'],
    [
      'transformer/diffusion_pytorch_model-00001-of-00005.safetensors',
      9973590992,
      '87ae7a48b40c19a5892561a7a85db6b0ecdd7511d7f22c5e3858e9b3d989f0b7',
    ],
    [
      'transformer/diffusion_pytorch_model-00002-of-00005.safetensors',
      9987326072,
      'e6c0ceb312b751cdbe223df67c1418d9034842498366259839c0be9d3823e785',
    ],
    [
      'transformer/diffusion_pytorch_model-00003-of-00005.safetensors',
      9987307440,
      '06209de9a20b09e8614cea33f977d5f1b11971d830bffaf62d699a72910d434f',
    ],
    [
      'transformer/diffusion_pytorch_model-00004-of-00005.safetensors',
      9930685712,
      '24170259dd8c0f6720cae06a545108125f4fa41079f12f49ac3ce05d16806f85',
    ],
    [
      'transformer/diffusion_pytorch_model-00005-of-00005.safetensors',
      982130472,
      '54095afda4f5b117d66bb6db14123b069678aeff7c665f485524c4fea5e8c1ce',
    ],
    [
      'transformer/diffusion_pytorch_model.safetensors.index.json',
      198992,
      '5f9621e56b8b12188786a787cbb1420c5b5aaf6096ff80031fad6d68681b7107',
    ],
    ['vae/config.json', 753, '438ecd28c4c248b83d1d3adfbf8e6c9405ec3c4e0a20539cd43e28a830430a2b'],
    ['vae/diffusion_pytorch_model.safetensors', 253817336, '06520463778e64dca1039c7447890065ee220bc408d15412182e5c3e06f304f1'],
  ],
} as const satisfies Snapshot

export const sd15 = {
  repo: 'stable-diffusion-v1-5/stable-diffusion-v1-5',
  revision: '451f4fe16113bff5a5d2269ed5ad43b0592e9a14',
  files: [
    ['feature_extractor/preprocessor_config.json', 342, '2a1da83b5e1032aaeef397552ddb408dca0d8cd1dc58f61bf6abf38d6f33a0a2'],
    ['model_index.json', 541, 'e2f6f22e274374010aec30c79eb2d6e53fff4a36ac0225523a92cb2d41a83347'],
    ['safety_checker/config.json', 4723, '5dd77a06cbd9b155060bd58deb81ffd1aafc1c6d7970acac674c1128bd4edfe2'],
    ['safety_checker/model.fp16.safetensors', 608018440, '08902f19b1cfebd7c989f152fc0507bef6898c706a91d666509383122324b511'],
    ['scheduler/scheduler_config.json', 308, '699cce92eb7c122e2eb7dfdea78e6187fda76a5ed4a8e42319b85610e620e091'],
    ['text_encoder/config.json', 617, '845df614cb9327ae7bbea027316246fae917827407da6df13572e41b5f93b4cc'],
    ['text_encoder/model.fp16.safetensors', 246144864, '77795e2023adcf39bc29a884661950380bd093cf0750a966d473d1718dc9ef4e'],
    ['tokenizer/merges.txt', 524619, '9fd691f7c8039210e0fced15865466c65820d09b63988b0174bfe25de299051a'],
    ['tokenizer/special_tokens_map.json', 472, 'c4864a9376a8401918425bed71fc14fc0e81f9b59ec45c1cf96cccb2df508eac'],
    ['tokenizer/tokenizer_config.json', 806, '00439066fcba73de57644cf41e4e3b9f2dbb09d7f3fc2005898ba52399045882'],
    ['tokenizer/vocab.json', 1059962, 'e089ad92ba36837a0d31433e555c8f45fe601ab5c221d4f607ded32d9f7a4349'],
    ['unet/config.json', 743, '78f474de6bab3d893868f37be97b636ae65c0df3073ed3256ca458ff599b5f96'],
    ['unet/diffusion_pytorch_model.fp16.safetensors', 1719125304, 'c83908253f9a64d08c25fc90874c9c8aef9a329ce1ca5fb909d73b0c83d1ea21'],
    ['vae/config.json', 547, '786a7d21647ddea6a04b9675c03d3cb45e90a2f3c6da5fbda2c54ade040036de'],
    ['vae/diffusion_pytorch_model.fp16.safetensors', 167335342, '4fbcf0ebe55a0984f5a5e00d8c4521d52359af7229bb4d81890039d2aa16dd7c'],
  ],
} as const satisfies Snapshot

export const light = {
  repo: 'lllyasviel/ic-light',
  revision: '9cad1878695f546a7fb9eaca14e2a89131ba5ffe',
  files: [
    ['iclight_sd15_fbc.safetensors', 1719171352, 'bb8ccedaa4944b16cfa8356afcbc2c2174cc4c4af57de19124ae0cddd0d96947'],
    ['iclight_sd15_fc.safetensors', 1719148312, 'a033fbaaa2f3f7859fa6a4477ee63ebbf9c116bf3569d5811856d2807f3468cd'],
  ],
} as const satisfies Snapshot
