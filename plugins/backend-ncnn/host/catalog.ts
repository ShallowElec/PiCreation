import type { Pack } from './types.ts'

type ModelFile = { path: string; size: number; sha256: string }

const zimage = { repo: 'nihui-szyl/z-image-ncnn', revision: '05947991d3f4fd219d1e0a4ec2a736de2d7cfdd8' }
const qwenimage = { repo: 'nihui-szyl/qwen-image-ncnn', revision: '86b205ef3d6ecd7387b7796aeceefbffb6bf1883' }
const h3image = { repo: 'nihui-szyl/h3-image-ncnn', revision: '442cf189686d1d78e7d3fa912ea09a17dadd7f24' }
const h3 = { repo: 'nihui-szyl/h3-ncnn', revision: '61c41b418728c618d89d8626f706f0144a2c3c4c' }

// Either audio extension can own the encoder. The modality banks are specific to each transformer.
// prettier-ignore
const audioEncoder = [
  { path: 'h3/audio_vae/encoder.ncnn.param', size: 7256, sha256: 'e452603421051c46e9bc6542d4a9cc2b0700052a8dc06d3768dbbc3a0dd567d5' },
  { path: 'h3/audio_vae/encoder.ncnn.bin', size: 345540956, sha256: 'fdf7f876341d7a41f766ed43eb89f9da5fd121fd9229911d7d34b05a99e33a3a' },
]

// SHA-256 covers the bytes returned by /resolve, not the Git blob or LFS pointer.
// prettier-ignore
export const catalog: Record<Pack, { repo: string; revision: string; files: ModelFile[] }> = {
  'z-image-turbo': {
    ...zimage,
    files: [
      { path: 'z-image-turbo/merges.txt', size: 1671839, sha256: '599bab54075088774b1733fde865d5bd747cbcc7a547c5bc12610e874e26f5e3' },
      { path: 'z-image-turbo/vocab.txt', size: 1521126, sha256: '479c920073825cc49357a884b9b26adcfd96155beb2ea068666c6d991065859f' },
      { path: 'z-image-turbo/z_image_turbo_text_encoder.ncnn.param', size: 103740, sha256: 'c04e1391762ea54ddb9afefef96726bb7005f2820ad3c6863712281fa30ec8de' },
      { path: 'z-image-turbo/z_image_turbo_text_encoder.ncnn.bin', size: 7843446744, sha256: 'd05f6442e019311e5742c3d0a00e48d4f27bedfe5e32d82483536c427b1169a3' },
      { path: 'z-image-turbo/z_image_turbo_transformer_all_final_layer.ncnn.param', size: 612, sha256: '4488e4e204071325755b8b4667e377e7fdbd33575f77d5335edcb8583d4434c3' },
      { path: 'z-image-turbo/z_image_turbo_transformer_all_final_layer.ncnn.bin', size: 2465424, sha256: '812a0b0d09e9e5df0e536fa3de35387a2e6eac862a34242e73f97a3c1612a904' },
      { path: 'z-image-turbo/z_image_turbo_transformer_all_x_embedder.ncnn.param', size: 174, sha256: 'c443890d2e2e500f2e00a7d224637ffd5de687349f31df1f77d3e15667ad9d65' },
      { path: 'z-image-turbo/z_image_turbo_transformer_all_x_embedder.ncnn.bin', size: 499208, sha256: 'b0847e5dcf43493c7297c17a252ee0d0754c82eebf24ad8771a21c18e978eeb8' },
      { path: 'z-image-turbo/z_image_turbo_transformer_cap_embedder.ncnn.param', size: 260, sha256: 'de682637f82faa64ff06d519e204d20638e2b54b74e5a4b511b646aa2d0de7b6' },
      { path: 'z-image-turbo/z_image_turbo_transformer_cap_embedder.ncnn.bin', size: 19678728, sha256: 'f2698b2f2d3e27c243e7ab4aea907e67bf3a67c456d1df4bd7d4538d2db7eb0c' },
      { path: 'z-image-turbo/z_image_turbo_transformer_context_refiner.ncnn.param', size: 5371, sha256: '733a6699fb71bfacfcf95067c51898c2bdee3432dcfe15315300f08374c4358f' },
      { path: 'z-image-turbo/z_image_turbo_transformer_context_refiner.ncnn.bin', size: 707913784, sha256: '282e4f405fcef10d68a8dbb2f98acb7e9df3ebbb753680c810afb971449babc6' },
      { path: 'z-image-turbo/z_image_turbo_transformer_noise_refiner.ncnn.param', size: 7002, sha256: 'edf024b5db5f7d2ddf070730e38206c5dc8d59a81738d7b302655a65eb64c771' },
      { path: 'z-image-turbo/z_image_turbo_transformer_noise_refiner.ncnn.bin', size: 723703880, sha256: 'a7551d2a111629d9acbc700a2e227fc149756bcb78876bfc20ec91f0a71d448c' },
      { path: 'z-image-turbo/z_image_turbo_transformer_t_embedder.ncnn.param', size: 714, sha256: 'c8f95f56f405d887bcf32a84a6a31849226431ae8c836ee2a1d357457f8bb3d3' },
      { path: 'z-image-turbo/z_image_turbo_transformer_t_embedder.ncnn.bin', size: 1051664, sha256: '767dd2f15c30b338d7b4c11d60cccbfa168d289342d9e59cec23acd8d33167d9' },
      { path: 'z-image-turbo/z_image_turbo_transformer_unified.ncnn.param', size: 103314, sha256: '7bbfee1ebf4ee67b10cafbf9a9d5cf3d0d2e7ef5785c8b6983ecf02ab15cd875' },
      { path: 'z-image-turbo/z_image_turbo_transformer_unified.ncnn.bin', size: 10855558200, sha256: '2679209399fd9e9347d28ac0111b5364d2f90cf4920d53193f38f8d12259ef8e' },
      { path: 'z-image-turbo/z_image_turbo_vae.ncnn.param', size: 11193, sha256: '1fe834872e7fd4ab537d2e3cdd8451f974ab3d0fb25e22bf1f406c2ea62eb74a' },
      { path: 'z-image-turbo/z_image_turbo_vae.ncnn.bin', size: 99166632, sha256: 'c2e75324fc9912f0c8b2d88c18e97f9a165e15d33a2d1d551a8e20db8c9e893e' },
      { path: 'z-image-turbo/z_image_turbo_vae_encoder.ncnn.param', size: 8260, sha256: 'ed737b498fd31293938cb1d6d4daa30ca107f36abfb91ed3ee6cd3040b294d89' },
      { path: 'z-image-turbo/z_image_turbo_vae_encoder.ncnn.bin', size: 68604924, sha256: '640cf77631b6347cbf375df9343d70446e41283cc3b2e86e1e49c2bad94f66c8' },
    ],
  },
  'z-image': {
    ...zimage,
    files: [
      { path: 'z-image/z_image_transformer_all_final_layer.ncnn.param', size: 612, sha256: '4488e4e204071325755b8b4667e377e7fdbd33575f77d5335edcb8583d4434c3' },
      { path: 'z-image/z_image_transformer_all_final_layer.ncnn.bin', size: 2465424, sha256: 'd9b9bbabf020d62eaca586ef95b494458551871422a9853d5de6bc4ed1592094' },
      { path: 'z-image/z_image_transformer_all_x_embedder.ncnn.param', size: 174, sha256: 'c443890d2e2e500f2e00a7d224637ffd5de687349f31df1f77d3e15667ad9d65' },
      { path: 'z-image/z_image_transformer_all_x_embedder.ncnn.bin', size: 499208, sha256: 'd1a7bf5104fec324958ba055ecd951f3f9673997c6ea6675416243fe6902fad6' },
      { path: 'z-image/z_image_transformer_cap_embedder.ncnn.param', size: 260, sha256: 'de682637f82faa64ff06d519e204d20638e2b54b74e5a4b511b646aa2d0de7b6' },
      { path: 'z-image/z_image_transformer_cap_embedder.ncnn.bin', size: 19678728, sha256: 'a912170dd71e1ecacb07e0c878dcfc97dcd2fdd3499562f75dfa89e86ad175ae' },
      { path: 'z-image/z_image_transformer_context_refiner.ncnn.param', size: 5371, sha256: '733a6699fb71bfacfcf95067c51898c2bdee3432dcfe15315300f08374c4358f' },
      { path: 'z-image/z_image_transformer_context_refiner.ncnn.bin', size: 707913784, sha256: '8d29ecce6de9a03080022cfcbee0de622ec6f2409f65b0ac30674117494c5780' },
      { path: 'z-image/z_image_transformer_noise_refiner.ncnn.param', size: 7002, sha256: '4d53c6823adff59896fd53060a573555e4c2e388fa6c96f421f0908be860d42f' },
      { path: 'z-image/z_image_transformer_noise_refiner.ncnn.bin', size: 723703880, sha256: '1fa119b1787c75bafa53a0a8a4bf1d8cb076559bcc0bd36dc1713338fad4e561' },
      { path: 'z-image/z_image_transformer_t_embedder.ncnn.param', size: 714, sha256: 'c8f95f56f405d887bcf32a84a6a31849226431ae8c836ee2a1d357457f8bb3d3' },
      { path: 'z-image/z_image_transformer_t_embedder.ncnn.bin', size: 1051664, sha256: '5ae1dc11ec3cc1786bd396ea31a51df967c5bac0af57d1e3f87165a397eff61f' },
      { path: 'z-image/z_image_transformer_unified.ncnn.param', size: 103314, sha256: '5af002dcaca4ee8b68d80307d095ee35693150325971e495be8bc5ba8374d56e' },
      { path: 'z-image/z_image_transformer_unified.ncnn.bin', size: 10855558200, sha256: '90d5fbac7cca145d0cd8352b19e78a14cfbe58858639e895585aa1adaeb099c0' },
    ],
  },
  'z-image-control': {
    ...zimage,
    files: [
      { path: 'z-image-control/z_image_control_refiner.ncnn.param', size: 7776, sha256: 'a4ef970d1a680913d881d9a52f508774c35bd92778cc437b06ca5fecd7978812' },
      { path: 'z-image-control/z_image_control_refiner.ncnn.bin', size: 813221992, sha256: 'd26bc0da76c766efb1f7ceb01f39ccdc70d43b3be1c90c68043bfc3edb7b70ea' },
      { path: 'z-image-control/z_image_control_unified.ncnn.param', size: 11108, sha256: 'dc717c65ce92feb45a09f9ce581429e1fd491e62df6925ecd0481bde29e06b14' },
      { path: 'z-image-control/z_image_control_unified.ncnn.bin', size: 1203551372, sha256: '0d5f3a347221070991ea9e7bc4a7a728ec770a697c07f30b36b6cca86bcee54e' },
    ],
  },
  'z-image-control-tile': {
    ...zimage,
    files: [
      { path: 'z-image-control-tile/z_image_control_refiner.ncnn.param', size: 7776, sha256: 'a4ef970d1a680913d881d9a52f508774c35bd92778cc437b06ca5fecd7978812' },
      { path: 'z-image-control-tile/z_image_control_refiner.ncnn.bin', size: 813221992, sha256: '0da7f8e1572d60b615a44f7fc7929b20e5e99c350aa7e17608ff7a6bbe47b783' },
      { path: 'z-image-control-tile/z_image_control_unified.ncnn.param', size: 11108, sha256: 'dc717c65ce92feb45a09f9ce581429e1fd491e62df6925ecd0481bde29e06b14' },
      { path: 'z-image-control-tile/z_image_control_unified.ncnn.bin', size: 1203551372, sha256: '4757c0415b31def138c8efb58e06027313fe6ffa651397fcd7f28ff5bf3bfb4a' },
    ],
  },
  qwenimage21: {
    ...qwenimage,
    files: [
      { path: 'qwenimage21/processor/merges.txt', size: 1671853, sha256: '8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5' },
      { path: 'qwenimage21/processor/vocab.txt', size: 1521126, sha256: '479c920073825cc49357a884b9b26adcfd96155beb2ea068666c6d991065859f' },
      { path: 'qwenimage21/text_encoder/text_encoder.ncnn.param', size: 99131, sha256: '9d390ea22cb6b3b022a332cb370a8c388dbc217f603de1f4a6a3932a831da9e9' },
      { path: 'qwenimage21/text_encoder/text_encoder.ncnn.bin', size: 15137412084, sha256: '19c7bc6511ace26bfb6012347a497ae8b8d97ffbea8d888a87cecbba7324c46d' },
      { path: 'qwenimage21/transformer/blocks.ncnn.param', size: 108829, sha256: '4a7524e1a4f9b6d607143ba2834c61992684153335ea03b31b8d1e9821ec4b66' },
      { path: 'qwenimage21/transformer/blocks.ncnn.bin', size: 13958677376, sha256: '52f4b35dad9fbfce180b5adf301b1a656db252f2e7bdef0806393591a85cbbe3' },
      { path: 'qwenimage21/transformer/input.ncnn.param', size: 1878, sha256: '6765c2d7a6ee07b9f2b9aa1cddc108346c49bc06d380082cf30b048807c8001c' },
      { path: 'qwenimage21/transformer/input.ncnn.bin', size: 237519384, sha256: 'c36f22f4b0038cc89bb2d677d1e296f998ff718f5d8e07ac0a1531d0681fe934' },
      { path: 'qwenimage21/transformer/output.ncnn.param', size: 596, sha256: '4ad7100439fea909437bf7b47da314057bac8ef09a04e3aa9b7f3fa42babb2b8' },
      { path: 'qwenimage21/transformer/output.ncnn.bin', size: 34078728, sha256: '319b75bc130216ac863794651d152c89bfa42d9c9a143a110d79cbae2ba66b68' },
      { path: 'qwenimage21/vae/decoder.ncnn.param', size: 15848, sha256: '531ec851e0a74afe0dfa98ce3e69db65c6f4a58f1c2247e2fd35c0c6792f6027' },
      { path: 'qwenimage21/vae/decoder.ncnn.bin', size: 506263832, sha256: '3e8a4a3e1779baea3ca2a54773749cd26ea4ce63134724f31a4e89dae0bb9c06' },
      { path: 'qwenimage21/vae/encoder.ncnn.param', size: 6923, sha256: '81d89596b3078494652ac3ec889aa49ee9df468118bf62e654daa686f8338e75' },
      { path: 'qwenimage21/vae/encoder.ncnn.bin', size: 155895416, sha256: 'e78396730feef0de57beddc31701176e8fa3e75f0190e314afb1222ae8a7e8ea' },
      { path: 'qwenimage21/vision/vision_encoder.ncnn.param', size: 59289, sha256: '1ff1956abad6348f75e524b4c8037314a68b649f30dfb39f34efc3cfba9a3319' },
      { path: 'qwenimage21/vision/vision_encoder.ncnn.bin', size: 1147777928, sha256: '0b913627e74cc7cbef7760af01a105d6c6cf6e1726469fb150415a4c78093cba' },
      { path: 'qwenimage21/vision/vision_pos_embed.f32', size: 10616832, sha256: '50558c7b01a2349b5840754dd0c9bf3deeac21600e9b26a458b1aaa4879a6c5a' },
    ],
  },
  'qwenimage21-turbo': {
    ...qwenimage,
    files: [
      { path: 'qwenimage21-turbo/transformer/blocks.ncnn.param', size: 108829, sha256: '4a7524e1a4f9b6d607143ba2834c61992684153335ea03b31b8d1e9821ec4b66' },
      { path: 'qwenimage21-turbo/transformer/blocks.ncnn.bin', size: 13958677376, sha256: '2af914fe0088a78fc290e4b56082857a6764002801dc5c03d9641c894ef06628' },
      { path: 'qwenimage21-turbo/transformer/input.ncnn.param', size: 1878, sha256: '6765c2d7a6ee07b9f2b9aa1cddc108346c49bc06d380082cf30b048807c8001c' },
      { path: 'qwenimage21-turbo/transformer/input.ncnn.bin', size: 237519384, sha256: '11db1d481a7093385eb9fe8702c8fdbf4feea997217244bf8c084751c900aeca' },
      { path: 'qwenimage21-turbo/transformer/output.ncnn.param', size: 596, sha256: '4ad7100439fea909437bf7b47da314057bac8ef09a04e3aa9b7f3fa42babb2b8' },
      { path: 'qwenimage21-turbo/transformer/output.ncnn.bin', size: 34078728, sha256: '1ca6f8a49f118dbf35a6fddfc25304997087e5f6cd8f7501cb61998063ddbbd3' },
    ],
  },
  'qwen-control': {
    ...qwenimage,
    files: [
      { path: 'qwenimage21/controlnet/controlnet.ncnn.param', size: 41794, sha256: '69cb7feec8882148864e995ea3f90960e3e3d4d56425f7d6444ee9d71e8eec04' },
      { path: 'qwenimage21/controlnet/controlnet.ncnn.bin', size: 7550968400, sha256: 'bb2cceda8073cdaa51534e37ba328a21e1a5cdca9d8b1e20c9572d8efebf2cb4' },
    ],
  },
  h3image: {
    ...h3image,
    files: [
      { path: 'h3image/processor/added_tokens.txt', size: 366, sha256: '82090cfc78050235bdcd1f08074f575a4ea3fe859828fad4a471d7cbca29e9ee' },
      { path: 'h3image/processor/merges.txt', size: 1671839, sha256: '599bab54075088774b1733fde865d5bd747cbcc7a547c5bc12610e874e26f5e3' },
      { path: 'h3image/processor/vocab.txt', size: 1521492, sha256: '033a08072c87a3cc7eab955411c6089dd6b78554f245bc04671023f1eac772db' },
      { path: 'h3image/text_encoder/embedding.bin', size: 1555824644, sha256: 'f91b189e100f815a03bc206c823d48c4d969e77097f8b917a7f1d21a665fa801' },
      { path: 'h3image/text_encoder/text_encoder.ncnn.param', size: 87392, sha256: '646b4ca74bd0962b7afe9e8f08872f03a5b00fc40ed0245dcfeceff5426d8d3d' },
      { path: 'h3image/text_encoder/text_encoder.ncnn.bin', size: 48760884200, sha256: '1940aeadeae10bde05673611ceb822c40868bc0035f4eaf67ffd7f8c0644cdbd' },
      { path: 'h3image/vision/vision_encoder.ncnn.param', size: 39716, sha256: '03b4e8f3b117a4ebeec6937175b0206f47a11545017779ee550a4b5ec309b99c' },
      { path: 'h3image/vision/vision_encoder.ncnn.bin', size: 1185534856, sha256: 'a8e6308248851e190006e961be65ee4d2ab11f77125f4d815c9dda80cc40da31' },
      { path: 'h3image/vision/vision_pos_embed.f32', size: 10616832, sha256: '3f63963f17a489aae08aa8a66a217e317737c5041300d4e3378b558b4f613b7a' },
      { path: 'h3image/transformer/transformer-core.ncnn.param', size: 161487, sha256: 'eac4ef52e54c22662fb57fb3e32f09a9f3fb2bd876e80899b5c22ca6be646bb2' },
      { path: 'h3image/transformer/transformer-core.ncnn.bin', size: 40141314048, sha256: '8da11133c5f305e7405c33be68e44ecec2e6daeaa5e536cbb6b3f9a79ac77a1b' },
      { path: 'h3image/transformer/transformer-core.ncnn.bin.sha256', size: 65, sha256: 'bd68d077e24ae2a539d9aa3592bd72802fd9b72b4ffd074408330a1d01981dc1' },
      { path: 'h3image/transformer/fixed-modulations-bf16.bin', size: 349151618, sha256: 'f773866f245984b93868bc0a822c9f8822217926f7c2480e7605c10ddb8459a4' },
      { path: 'h3image/vae/decoder.ncnn.param', size: 46704, sha256: '9f92529fbbd37b5d990eeb6d3db0a5c5d7d0789bfa2ac2efeb166683c260a45c' },
      { path: 'h3image/vae/decoder.ncnn.bin', size: 807798260, sha256: 'b2a25077d4c980ac30cfae01dd35806eda4ed20b72f93cf1ac82021dd9ee1b4a' },
      { path: 'h3image/vae/encoder.ncnn.param', size: 7528, sha256: 'aee84bea3ff2ad64b9cae5c5e31cd8af0b0197453079a2e0b52f0f434a054c8a' },
      { path: 'h3image/vae/encoder.ncnn.bin', size: 121264904, sha256: '66cd691c211fcbc779f0dbc6c4429201153fb5380f8efc68d63c4640d6003337' },
    ],
  },
  h3: {
    ...h3,
    files: [
      { path: 'h3/LICENSE', size: 17604, sha256: '59b99642b95ea21630e311198ddbfffbfe05aadba0c2f5d884cbdf4efcc90f44' },
      { path: 'h3/NOTICE', size: 412, sha256: '76b021203f0bd929c12930f461d20f9e53e7b490b962e0327d4a8393137c02e1' },
      { path: 'h3/processor/added_tokens.txt', size: 366, sha256: '82090cfc78050235bdcd1f08074f575a4ea3fe859828fad4a471d7cbca29e9ee' },
      { path: 'h3/processor/merges.txt', size: 1671839, sha256: '599bab54075088774b1733fde865d5bd747cbcc7a547c5bc12610e874e26f5e3' },
      { path: 'h3/processor/vocab.txt', size: 1521492, sha256: '033a08072c87a3cc7eab955411c6089dd6b78554f245bc04671023f1eac772db' },
      { path: 'h3/text_encoder/embedding.bin', size: 1555824644, sha256: 'f91b189e100f815a03bc206c823d48c4d969e77097f8b917a7f1d21a665fa801' },
      { path: 'h3/text_encoder/text_encoder.ncnn.param', size: 87392, sha256: '646b4ca74bd0962b7afe9e8f08872f03a5b00fc40ed0245dcfeceff5426d8d3d' },
      { path: 'h3/text_encoder/text_encoder.ncnn.bin', size: 48760884200, sha256: '1940aeadeae10bde05673611ceb822c40868bc0035f4eaf67ffd7f8c0644cdbd' },
      { path: 'h3/vision/vision_encoder.ncnn.param', size: 39716, sha256: '03b4e8f3b117a4ebeec6937175b0206f47a11545017779ee550a4b5ec309b99c' },
      { path: 'h3/vision/vision_encoder.ncnn.bin', size: 1185534856, sha256: 'a8e6308248851e190006e961be65ee4d2ab11f77125f4d815c9dda80cc40da31' },
      { path: 'h3/vision/vision_pos_embed.f32', size: 10616832, sha256: '3f63963f17a489aae08aa8a66a217e317737c5041300d4e3378b558b4f613b7a' },
      { path: 'h3/audio_vae/decoder.ncnn.param', size: 70145, sha256: '6bad3ea1c4a6f4618ecb34ba082717fe408370e1297e400902ed91a9fd551739' },
      { path: 'h3/audio_vae/decoder.ncnn.bin', size: 261417816, sha256: 'daeb9fe5af37aaae5a060758ebb3825ab7df7f718b56b23d2f2c7f21fe3d6f94' },
      { path: 'h3/vae/decoder.ncnn.param', size: 83992, sha256: '5bc044c8816bce12936b368588f53c5b96c3a8f13cbe861d189345b99a11d848' },
      { path: 'h3/vae/decoder.ncnn.bin', size: 9694134328, sha256: 'a007a9bf0163a5c4e56df45045e8bf691fa5f3cfc669a0905588c6abf30a91bd' },
      { path: 'h3/vae/encoder_spatial.ncnn.param', size: 13005, sha256: '2411d8cc3b7a431d1b6406fad17f0c329b129b4d33a495c028b713ede5bbf2b5' },
      { path: 'h3/vae/encoder_spatial.ncnn.bin', size: 242386952, sha256: 'f77cc1af62e236645c341d28ac464d9d1c0ffa9078cd78779b9a9f50d8ff30a1' },
      { path: 'h3/transformer/fl2va/transformer-core.ncnn.param', size: 140279, sha256: 'a083cb04983f0e54b9dd53d541cd9ae3bcb1d4bef3481a0e014b49db44f3ec07' },
      { path: 'h3/transformer/fl2va/transformer-core.ncnn.bin', size: 40139518216, sha256: '5a799cccff0922834bbdb8672f3fcd02c849a46f592aa4a4459aeb6709acc726' },
      { path: 'h3/transformer/fl2va/fixed-build/modulations.ncnn.param', size: 6061, sha256: '7f5dee88da14d3a03bf5c3191c4913c151a45c0442caed59070d72518fd10d64' },
      { path: 'h3/transformer/fl2va/fixed-build/modulations.ncnn.bin', size: 26142079912, sha256: '25f7078807288bb99a27c43fe0ff8b5466ea56eca452cf87427eb66e5da659bb' },
      { path: 'h3/transformer/fl2va/fixed-modulations-bf16-steps50-video.bin', size: 1415953179, sha256: 'f91967170773b7abe0eab7b8740986262012db6e758a837c7fc258774a0d7432' },
      { path: 'h3/transformer/fl2va/fixed-modulations-bf16-steps50-none.bin', size: 940736283, sha256: 'f80acc8f94ff2297cb692d14a8301f3f30d674bf14e479a726e6fd704f8dbdcf' },
    ],
  },
  'h3-ref': {
    ...h3,
    files: [
      { path: 'h3/transformer/ref2va/transformer-core.ncnn.param', size: 140279, sha256: 'a083cb04983f0e54b9dd53d541cd9ae3bcb1d4bef3481a0e014b49db44f3ec07' },
      { path: 'h3/transformer/ref2va/transformer-core.ncnn.bin', size: 40139518216, sha256: '391de66a1cb0d84c6a9dd219451260b6189cc4044137fe0c90d2a3b412bad521' },
      { path: 'h3/transformer/ref2va/fixed-build/modulations.ncnn.param', size: 6061, sha256: '7f5dee88da14d3a03bf5c3191c4913c151a45c0442caed59070d72518fd10d64' },
      { path: 'h3/transformer/ref2va/fixed-build/modulations.ncnn.bin', size: 26142079912, sha256: 'f50ee8867105fce0804c7e39a9790ddad155eb3beff74565863587227893f9c8' },
      { path: 'h3/transformer/ref2va/fixed-modulations-bf16-steps50-video.bin', size: 1415953179, sha256: '634f28550c8b4d2cc278c7fe17d8aca24b2a574a059a6fc6927284bb95209741' },
    ],
  },
  'h3-direct-audio': {
    ...h3,
    files: [
      ...audioEncoder,
      { path: 'h3/transformer/fl2va/fixed-modulations-bf16-steps50-both.bin', size: 1891170075, sha256: '42d01764915413abed040aaa6618a7d1bcf49769900531b97688e974730a82ad' },
    ],
  },
  'h3-ref-audio': {
    ...h3,
    files: [
      ...audioEncoder,
      { path: 'h3/transformer/ref2va/fixed-modulations-bf16-steps50-both.bin', size: 1891170075, sha256: '9237fb20c2f511e1dcbfd38d0df4eb4e005e9f1a4f3f85a05a3c6f161bb7d4f5' },
      { path: 'h3/transformer/ref2va/fixed-modulations-bf16-steps50-audio.bin', size: 1415953179, sha256: '98f4d3a9a56e718466ad62d1c22dde64046c908ae6eddc4b10abe2934de5097b' },
    ],
  },
  'h3-ref-video': {
    ...h3,
    files: [
      { path: 'h3/vae/encoder_temporal.ncnn.param', size: 19144, sha256: '345d7879c5885346ee8910f4a0752539fb4cefd7bc7d72dc939f8120bbc636f9' },
      { path: 'h3/vae/encoder_temporal.ncnn.bin', size: 721351688, sha256: 'ec56cb25c77bf4b1ba933ab63fe0890e678a574f7bd91aa0f35e9c4620d21870' },
    ],
  },
}
