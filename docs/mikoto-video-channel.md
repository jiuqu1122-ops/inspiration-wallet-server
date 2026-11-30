# Mikoto 视频分组渠道

此适配器对应 Mikoto 的三步协议：提交生成、按本站任务号查询、从结果直链下载。
已有的 Mikoto Kling 和旧版 Seedance 适配保持原来的路由选择；不要仅凭模型名切换协议。

## 渠道与模型

- 渠道 Base URL：`https://api.mikoto.vip`，不要额外添加 `/v1`。
- 渠道密钥：具有「视频」分组权限的 Mikoto 本站密钥，保存在服务器渠道的加密凭据中。
- 多分组密钥：在渠道自定义 Header 中设置 `X-Group-ID`，模型同步、提交和查询沿用同一配置。
- 模型同步：`GET /v1/models`。Route 的上游模型 ID 必须使用实际返回的完整 `data[].id`，例如 `seedance-2.0-933`。
- Route 适配器：`MIKOTO_VIDEO`。能力和价格继续由模型中心配置，不根据适配器名推断价格或支持的时长。

首次配置或从 Generic Async Video 切换时，通过管理员接口更新 Route：

```http
PATCH /v1/admin/ai-models/routes/<routeId>
Content-Type: application/json
```

```json
{
  "adapterKey": "MIKOTO_VIDEO",
  "adapterConfig": {}
}
```

`adapterConfig: {}` 会应用 Mikoto 的完整默认配置，避免沿用旧 Route 的 `id`、`status`、
`video_available` 和 `/content` 设置。如果当前工作台下拉框尚未提供 `MIKOTO_VIDEO`，
可使用上述现有管理员接口配置；本仓库仅包含后端，不包含工作台界面代码。

## 预设映射

| 配置 | 默认值 |
| --- | --- |
| Submit Endpoint | `/v1/videos/generations` |
| Status Endpoint Template | `/v1/videos/{taskId}` |
| Task ID Path | `task_id` |
| Status Path | `data.status` |
| 视频结果 URL 路径 `contentUrlPath` | `data.result.video_url` |
| Model / Prompt Parameter | `model` / `prompt` |
| Duration / Resolution Parameter | `duration` / `resolution` |
| Aspect Ratio Parameter | `ratio` |
| Reference Images / Videos / Audios Parameter | `images` / `videos` / `audios` |
| Reference Serialization | `array` |
| Generate Audio Parameter | `generate_audio` |
| 等待 Video Available | 关闭 |
| 排队 / 处理中 | `queued` / `in_progress` |
| 完成 / 失败 | `completed` / `failed` |

无需视频 Content Endpoint。适配器从查询响应的 `data.result.video_url` 取完整直链，
保留签名参数，下载时不携带渠道密钥或 `X-Group-ID`。仍使用既有 Generic Async Video
的渠道不受影响，继续通过其配置的 Content Endpoint 下载。

Mikoto 默认每 5 秒查询一次同一任务；上游返回 `Retry-After` 或 `poll_after_ms` 时遵从其等待时间。
HTTP 200 和 `code: 200` 不代表生成完成，以 `data.status` 为准。

## 声音与参考素材

钱包接口 `POST /v1/ai/videos` 新增可选布尔值 `generateAudio`，映射到 Mikoto 的
`generate_audio`。省略时保持上游默认行为；显式 `false` 会原样传递，参考音频 `inputAudios`
与此开关独立。如希望此 Route 默认生成声音，可将配置设为
`{"defaultGenerateAudio": true}`，单次请求仍可用 `generateAudio: false` 覆盖。
旧版协议和未配置音频生成参数映射的 Generic Route 不会接受该开关，避免静默忽略。

参考素材使用既有上传票据、对象存储和所有权校验流程。上传后的对象在 worker 中解析为直链，
再以字符串数组提交；不向 Mikoto 发送本地路径、Base64 或 `blob:` 地址。

根据所提供的 Mikoto 文档，在模型能力或 Route 覆盖能力中分别设置：

| 上游模型 | 最多参考图 | 最多参考视频 | 最多参考音频 |
| --- | ---: | ---: | ---: |
| `seedance-2.0-903` | 9 | 0 | 3 |
| `seedance-2.0-933` | 9 | 3 | 3 |
| `seedance-2.5` | 30 | 10 | 10 |

0 表示不支持该素材类型。实际时长、分辨率、比例和可见模型仍以当前分组能力为准。
传输层允许 32 张图片、10 个视频和 10 个音频；实际请求继续由模型能力校验限制。

## 下载恢复与结算

下载遇到 401、403、404 或伪装成视频的 HTML / JSON 内容时，worker 保留原任务号和预扣额度，
稍后再次查询原任务取得新地址，不重新 POST 生成。只有视频实际校验并存入对象存储后才完成结算。
签名直链和渠道密钥不返回给客户端。提交超时或网关响应不确定时沿用既有的待确认流程，
不盲目重新提交；本文档未声明支持按幂等键找回任务，因此此预设不配置提交找回接口。

## 生成失败的诊断

HTTP 200、`data.status: "failed"` 表示查询成功、生成任务失败。适配器会读取上游的
`error`、`message`、`failure_reason` 等错误字段，保存允许展示的原因分类及请求清晰度，
不会保存或透出原始提示词、签名链接、密钥及整个错误响应。

如果上游只返回 `data.id` 与 `data.status`，钱包会明确返回 `VIDEO_UPSTREAM_FAILED`，
说明上游任务失败且没有可识别原因；不能据此推断是参数、余额还是内容审核问题。
这时应把服务器任务记录中的 `upstreamTaskId`（Mikoto 的 `vid_...` 编号）、提交时间和
上游模型 ID 提供给 Mikoto 查询。钱包 `cmx...` 任务号或画布 `clientRequestId` 无法替代该编号。
错误记录改进对之后处理的任务生效，历史记录已经丢失的上游细节不会自动补回。
