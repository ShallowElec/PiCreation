# 火山方舟 (Volcengine Ark)

A backend for Volcengine Ark in the cn-beijing region: Seedream 5.0 Flash and Seedream 5.5 make and edit pictures from up to ten reference pictures, Seedance 2.0 and Seedance 2.0 mini make videos from a description, a first frame, or a first and last frame. The definition is `provider.json`.

- Pictures: `POST https://ark.cn-beijing.volces.com/api/v3/images/generations`, input pictures as data URLs in `image`, answered at once with the picture as base64.
- Videos: `POST /api/v3/contents/generations/tasks` with the description and frames in `content` and `resolution`, `ratio`, `duration` and `seed` as fields, then `GET /api/v3/contents/generations/tasks/<id>` until `succeeded`, and the video downloaded from `content.video_url`. Cancelling calls `DELETE` on the task, which Ark honours only while it is queued.

Signed with `Authorization: Bearer <API key>`. A video's cost is its `usage.completion_tokens` at the model's price per million tokens (¥46 for Seedance 2.0, ¥23 for 2.0 mini, at 480p and 720p); a picture's is its listed price: for Seedream 5.5 by the pixels it makes (¥0.13 to 2.61 million, ¥0.23 to 4.63 million, ¥0.52 above), and ¥0.05 for each input picture, read on 2027-01-01. Seedream 5.0 Flash takes input pictures for free, and the price page lists no charge for a video's frames. Ark's balance needs AK/SK-signed calls to Volcengine's billing API, not the Ark key, so the backend offers no balance; a key is checked with `GET /models`, which spends nothing.

Read on 2026-11-24:

- 图片生成 API: https://docs.volcengine.com/docs/ark/image-generation-api?lang=zh
- 创建视频生成任务: https://docs.volcengine.com/docs/ark/create-video-generation-task-api?lang=zh; 查询: https://www.volcengine.com/docs/82379/1521309; 取消或删除: https://www.volcengine.com/docs/82379/1521720
- 错误码: https://www.volcengine.com/docs/82379/1299023
- 模型价格: https://www.volcengine.com/docs/82379/1544106; 模型列表: https://www.volcengine.com/docs/82379/1330310
- 下线公告: https://ark.volcengine.com/region:cn-beijing/docs/model-deprecation-notice (Seedream 4.0 250828, 4.5, 5.0 260128 and Seedance 1.0 went out of service on 2026-11-24)

What becomes of a task that is cancelled or lost, read on 2026-12-23 in https://ark.volcengine.com/region:cn-beijing/docs/cancel-or-delete-video-generation-tasks-api, https://docs.volcengine.com/docs/ark/get-video-generation-task-api?lang=zh and https://ark.volcengine.com/region:cn-beijing/docs/model-pricing: `DELETE` cancels only a `queued` task, is not supported for a `running` one, and deletes the record of a finished one, so the backend asks where a task stands before it cancels. Only a video that was made is charged. A cancelled task shows as `cancelled` for 24 hours. Submitting takes no idempotency key, and the docs name no page that lists tasks, so there is no `jobsUrl`.

Not settled by the docs:

- The pixel size of a 720p video at each ratio; the sizes offered are 1280×720 and 720×1280, from the token formula's example, and Ark's own `ratio` decides.
- Whether a 429 carries `Retry-After`; Ark asks for exponential backoff, so the backend waits 1, 2 and 4 seconds.
- Seedance 2.0 makes sound by default (`generate_audio`); the token price does not depend on it, and the backend leaves it on.
