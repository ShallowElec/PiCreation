"""Offline EV-M inference using timm's EfficientViT and Transformers' LiteText components.

Adapter for SimonZeng7108/efficientsam3@bd0936c788fed8d51fa799437f05abd97b401b06,
model_builder.py (B1, MobileCLIP-S0, 16 tokens). No repository code, tracker,
pretrained ViT-H or separately downloaded vocabulary is needed at run time.
"""
from hashlib import sha256
from io import BytesIO

import open_clip
import timm
from timm.models.efficientvit_mit import LiteMLA
import torch
from torch import nn
from torch.nn import functional as F
from transformers import Sam3LiteTextConfig, Sam3LiteTextModel
from transformers.modeling_outputs import BaseModelOutput


class Student(nn.Module):
    def __init__(self):
        super().__init__()
        vision = timm.create_model('efficientvit_b1', pretrained=False, num_classes=0)
        self.stem, self.stages = vision.stem, vision.stages
        for block in self.stages.modules():
            if isinstance(block, LiteMLA):
                block.eps = 1e-15  # the B1 used for distillation, not timm's 1e-5
        self.head = nn.Sequential(
            nn.Conv2d(256, 1024, 1, bias=False), nn.BatchNorm2d(1024),
            nn.GELU(), nn.Conv2d(1024, 1024, 3, padding=1),
        )

    def forward(self, pixels, **kwargs):
        grid = (pixels.shape[-2] // 14, pixels.shape[-1] // 14)
        features = self.head(self.stages(self.stem(pixels)))
        features = F.interpolate(features, grid, mode='bilinear', align_corners=False)
        return BaseModelOutput(last_hidden_state=features.flatten(2).transpose(1, 2))


def detector():
    config = Sam3LiteTextConfig(text_config={'num_hidden_layers': 6, 'max_position_embeddings': 16})
    config.vision_config.backbone_config.num_hidden_layers = 0
    model = Sam3LiteTextModel(config)
    model.vision_encoder.backbone = Student()
    return model.eval()


# The official checkpoint stores the detector under the training module names.
# Map only the inference graph. In particular, points_* do not replace boxes_*,
# and neither the SAM2 neck nor tracker parameters belong to this detector.
def parameter_name(name):
    name = name.removeprefix('detector.').replace('student_trunk.', '')
    if name.startswith('backbone.vision_backbone.trunk.model.'):
        name = name.removeprefix('backbone.vision_backbone.trunk.model.').removeprefix('backbone.model.')
        name = name.replace('input_stem.op_list.0.', 'stem.in_conv.').replace('input_stem.op_list.1.', 'stem.res0.')
        return 'vision_encoder.backbone.' + name.replace('.op_list.', '.blocks.')
    if name.startswith('backbone.vision_backbone.convs.'):
        name = name.replace('backbone.vision_backbone.convs.', 'vision_encoder.neck.fpn_layers.')
        name = name.replace('.dconv_2x2_0.', '.scale_layers.0.').replace('.dconv_2x2_1.', '.scale_layers.2.')
        return name.replace('.dconv_2x2.', '.scale_layers.0.').replace('.conv_1x1.', '.proj1.').replace('.conv_3x3.', '.proj2.')
    if name.startswith('backbone.language_backbone.'):
        name = name.removeprefix('backbone.language_backbone.')
        if name.startswith('projector.'):
            return name.replace('projector.', 'text_projection.')
        name = name.removeprefix('encoder.').replace('transformer.', 'layers.')
        for old, new in (
            ('embedding_layer.', 'embeddings.token_embedding.'),
            ('positional_embedding.pos_embed.pos_embed', 'embeddings.position_embedding.position_embedding'),
            ('projection_layer', 'projection.weight'),
            ('.norm.rbr_skip.', '.reference_batchnorm.'),
            ('.mixer.rbr_skip.', '.mixer.batchnorm_skip.'),
            ('.mixer.rbr_conv.0.conv.', '.mixer.conv.'),
            ('.mixer.rbr_conv.0.bn.', '.mixer.batchnorm_conv.'),
            ('.convffn.conv.conv.', '.conv_feed_forward.depthwise_conv.'),
            ('.convffn.conv.bn.', '.conv_feed_forward.depthwise_batchnorm.'),
            ('.convffn.fc', '.conv_feed_forward.mlp.fc'),
            ('.pre_norm_mha.0.', '.layer_norm1.'),
            ('.pre_norm_mha.1.qkv_proj.', '.self_attn.in_proj_'),
            ('.pre_norm_mha.1.out_proj.', '.self_attn.out_proj.'),
            ('.pre_norm_ffn.0.', '.layer_norm2.'),
            ('.pre_norm_ffn.1.', '.mlp.fc1.'),
            ('.pre_norm_ffn.4.', '.mlp.fc2.'),
        ):
            if old in name:
                name = name.replace(old, new)
                break
        return 'text_encoder.' + name

    name = name.replace('.out_proj.', '.o_proj.')
    if name.startswith(('geometry_encoder.', 'transformer.encoder.')):
        name = name.replace('transformer.encoder.', 'detr_encoder.').replace('.encode.', '.layers.')
        name = name.replace('.img_pre_norm.', '.vision_layer_norm.').replace('.norm.', '.prompt_layer_norm.')
        name = name.replace('.encode_norm.', '.output_layer_norm.').replace('.cross_attn_image.', '.cross_attn.')
        name = name.replace('.norm', '.layer_norm')
    elif name.startswith('transformer.decoder.'):
        name = name.replace('transformer.decoder.', 'detr_decoder.')
        name = name.replace('.cross_attn.', '.vision_cross_attn.').replace('.ca_text.', '.text_cross_attn.')
        name = name.replace('.norm1.', '.vision_cross_attn_layer_norm.').replace('.norm2.', '.self_attn_layer_norm.')
        name = name.replace('.catext_norm.', '.text_cross_attn_layer_norm.').replace('.norm3.', '.mlp_layer_norm.')
        name = name.replace('.norm.', '.output_layer_norm.').replace('.bbox_embed.', '.box_head.')
        name = name.replace('.presence_token_head.', '.presence_head.').replace('.presence_token_out_norm.', '.presence_layer_norm.')
        name = name.replace('.boxRPB_embed_', '.box_rpb_embed_')
    elif name.startswith('dot_prod_scoring.'):
        name = name.replace('dot_prod_scoring.', 'dot_product_scoring.')
        name = name.replace('.prompt_mlp.out_norm.', '.text_mlp_out_norm.').replace('.prompt_mlp.', '.text_mlp.')
        name = name.replace('.prompt_proj.', '.text_proj.').replace('.hs_proj.', '.query_proj.')
    elif name.startswith('segmentation_head.'):
        name = name.replace('segmentation_head.', 'mask_decoder.')
        name = name.replace('.instance_seg_head.', '.instance_projection.').replace('.semantic_seg_head.', '.semantic_projection.')
        name = name.replace('.cross_attend_prompt.', '.prompt_cross_attn.').replace('.cross_attn_norm.', '.prompt_cross_attn_norm.')
        return name.replace('.mask_predictor.mask_embed.', '.mask_embedder.')
    else:
        return None
    if not name.startswith(('detr_decoder.layers.', 'detr_encoder.layers.', 'geometry_encoder.layers.')):
        for i in range(3):
            name = name.replace(f'.layers.{i}.', f'.layer{i + 1}.')
    return name.replace('.linear', '.mlp.fc')


def convert(state):
    for key, tensor in state.items():
        mapped = parameter_name(key)
        if mapped is None:
            continue
        if '.in_proj_' in mapped:
            for suffix, part in zip('qkv', tensor.chunk(3, dim=0), strict=True):
                yield mapped.replace('.in_proj_', f'.{suffix}_proj.'), part
        else:
            yield mapped, tensor


def load_model(path, size, digest):
    # Hash and decode the *same* bounded bytes: a library link may change during a run.
    try:
        with open(path, 'rb') as stream:
            raw = stream.read(size + 1)
    except OSError:
        raise SystemExit(4)
    if len(raw) != size or sha256(raw).hexdigest() != digest:
        raise SystemExit(4)
    checkpoint = torch.load(BytesIO(raw), map_location='cpu', weights_only=True)
    del raw
    with torch.device('meta'):
        model = detector()
    wanted = model.state_dict().keys()
    weights = {k: v for k, v in convert(checkpoint.get('model', checkpoint)) if k in wanted}
    model.load_state_dict(weights, strict=True, assign=True)
    return model


def tokenize(query):
    # EV-M was trained with start/end tokens plus 14 BPE slots. Detect overflow
    # with one extra slot instead of silently changing what was requested.
    ids = open_clip.tokenize([query], context_length=17)
    if ids[0, 16] != 0:
        raise SystemExit(5)
    return ids[:, :16]


@torch.inference_mode()
def predict(model, pixels, tokens):
    # MobileCLIP sees the zero-padded sequence. Only DETR masks the padding.
    text = model.get_text_features(input_ids=tokens)
    vision = model.get_vision_features(pixel_values=pixels)
    print('ground')
    # The reference text-only path includes the learned geometry CLS token
    # conditioned on the image even when there are no box or point prompts.
    geometry = model.geometry_encoder(
        box_embeddings=torch.empty(1, 0, 4), box_labels=torch.empty(1, 0, dtype=torch.long),
        box_mask=torch.empty(1, 0, dtype=torch.bool), img_feats=vision.fpn_hidden_states[:-1],
        img_pos_embeds=vision.fpn_position_encoding[:-1],
    )
    text.pooler_output = torch.cat((text.pooler_output, geometry.last_hidden_state), dim=1)
    valid = torch.cat((tokens != 0, geometry.attention_mask), dim=1)
    result = model(vision_embeds=vision, text_embeds=text, attention_mask=valid)
    scores = result.pred_logits.sigmoid() * result.presence_logits.sigmoid()
    return scores[0], result.pred_masks[0]
