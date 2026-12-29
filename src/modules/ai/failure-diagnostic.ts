/** Safe failure summaries only. Never persist an upstream response, prompt, URL or stack. */
const KNOWN_MESSAGES: Record<string, string> = {
  IMAGE_SIZE_LIMIT: '图片字节数超过当前处理步骤允许的上限',
  IMAGE_INVALID_CONTENT: '图片结果为空、格式无效或内容不完整',
  IMAGE_RESULT_PERSISTENCE_FAILED: '图片已返回，但结果下载或持久化失败',
  PROVIDER_TIMEOUT: '等待上游响应或读取响应超时',
  NETWORK_ERROR: '访问上游或存储服务时发生网络错误',
  STORAGE_WRITE_FAILED: '本地文件或对象存储写入失败',
  PROVIDER_AUTH_FAILED: '上游鉴权失败，请检查渠道权限和密钥',
  PROVIDER_RATE_LIMITED: '上游限流或额度不足',
  PROVIDER_QUOTA_EXCEEDED: '上游额度不足，请管理员检查该渠道分组及余额',
  PROVIDER_CONTENT_REJECTED: '上游安全策略拒绝了提示词或参考图片',
  PROVIDER_INVALID_REQUEST: '上游拒绝请求参数，请核对模型规格及素材要求',
  PROVIDER_REASONING_EFFORT_REJECTED: '上游拒绝了所选的推理强度，请核对该模型和渠道的档位及接口协议',
  AGENT_INPUT_LIMIT: '本次对话超出模型可用的上下文长度',
  AGENT_OUTPUT_LIMIT: '模型耗尽输出额度，未生成可用答复',
  PROVIDER_PROMPT_TOO_LONG: '\u63d0\u793a\u8bcd\u8d85\u8fc7\u5f53\u524d\u6a21\u578b\u6216\u751f\u56fe\u6e20\u9053\u652f\u6301\u7684\u957f\u5ea6\u4e0a\u9650',
  PROVIDER_IMAGE_URL_BLOCKED: '渠道拒绝参考图片 URL，请配置渠道确认支持的 Data URL 或允许的公开 HTTPS 图片地址',
  PROVIDER_SERVER_ERROR: '上游服务返回错误',
  PROVIDER_HTTP_ERROR: '上游 HTTP 请求失败',
  REQUEST_CANCELLED: '请求已取消',
  REQUEST_STALE: '任务长时间未完成，已自动释放预留积分',
  VIDEO_UPSTREAM_FAILED: '上游视频任务失败，未提供可识别的具体原因',
  VIDEO_REFERENCE_READ_TIMEOUT: '视频渠道读取参考素材超时，请检查素材链接在渠道网络中能否完整下载',
  VIDEO_ASSET_EXPIRED: '上游视频文件已过期，当前下载地址不可用',
  GENERATION_FAILED: '请求执行失败，未记录可安全展示的详细原因',
};
const SAFE_STAGES = new Set(['image_generation', 'text_request', 'video_submit', 'video_task', 'result_persistence', 'request_recovery',
  'canvas_layer_source', 'canvas_layer_submit', 'canvas_layer_result', 'canvas_layer_download', 'canvas_layer_decode']);
const SAFE_CAUSE_CODES = new Set([
  'agent_input_limit', 'agent_output_limit',
  'REASONING_EFFORT_REJECTED',
  'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'ENOSPC', 'EACCES', 'ENOENT',
  'EHOSTUNREACH', 'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
  'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_SSL_WRONG_VERSION_NUMBER',
  'IMAGE_PROVIDER_RESPONSE_TIMEOUT', 'IMAGE_RESULT_PERSISTENCE_FAILED',
]);

const PROVIDER_FAILURE_CODES = new Set([
  'quota_not_enough', 'insufficient_quota', 'insufficient_balance',
  'content_policy_violation', 'content_policy_rejected', 'moderation_blocked', 'safety_system',
]);
const ARK_ERROR_CODES = new Set([
  'InvalidParameter', 'InvalidParameter.UnsupportedParameter', 'InvalidParameter.TosURLInvalid',
  'MissingParameter', 'InvalidImageURL.EmptyURL', 'InvalidImageURL.InvalidFormat',
  'InvalidEndpoint.ClosedEndpoint', 'InvalidEndpointOrModel.NotFound',
  'AuthenticationError', 'AccessDenied', 'OperationDenied.ServiceNotOpen',
  'InputImageRiskDetection', 'OutputImageRiskDetection', 'ContentSecurityDetectionError',
  'SensitiveContentDetected',
]);
const ARK_ERROR_PARAMETERS = new Set([
  'model', 'image', 'prompt', 'size', 'output_format', 'response_format', 'background', 'watermark',
  'layer_decomposition', 'layer_decomposition_options', 'layer_decomposition_options.max_images',
]);

type ArkFailureDiagnostic = { code?: string; parameter?: string };

function readArkFailure(value: unknown): ArkFailureDiagnostic | undefined {
  if (!value || typeof value !== 'object') return;
  const { code, parameter } = value as Record<string, unknown>;
  const safeCode = typeof code === 'string' && ARK_ERROR_CODES.has(code) ? code : undefined;
  const safeParameter = typeof parameter === 'string' && ARK_ERROR_PARAMETERS.has(parameter) ? parameter : undefined;
  if (safeCode || safeParameter) return { ...(safeCode ? { code: safeCode } : {}), ...(safeParameter ? { parameter: safeParameter } : {}) };
}

function arkFailureFromResponse(value: unknown) {
  if (!value || typeof value !== 'object') return;
  const { error } = value as Record<string, unknown>;
  if (!error || typeof error !== 'object') return;
  const { code, param, message } = error as Record<string, unknown>;
  // Some Ark endpoints name the field only in their error message. The
  // allowlist also applies to fields extracted from that untrusted text.
  const namedParameter = typeof message === 'string'
    ? /\bparameters?\s+([`'"])([a-z_.]+)\1/i.exec(message.slice(0, 800))?.[2] : undefined;
  const parameter = typeof param === 'string' && ARK_ERROR_PARAMETERS.has(param) ? param : namedParameter;
  return readArkFailure({ code, parameter });
}

/** Only recognized public error codes may influence a persisted safe summary. */
export function imageProviderFailureCode(value: unknown): string {
  if (typeof value !== 'string' || value.length > 128) return '';
  const code = value.trim().toLowerCase();
  return PROVIDER_FAILURE_CODES.has(code) ? code : '';
}

export type FailureDiagnostic = {
  version: 1;
  code: string;
  message: string;
  /** A bounded, redacted upstream reason. Never contains prompts, URLs, keys, or response bodies. */
  detail: string | null;
  stage: string;
  httpStatus: number | null;
  causeCode: string | null;
  recordedAt: string;
  resolution: string | null;
  ark?: ArkFailureDiagnostic;
};

const REFERENCES_READY_DETAIL = '渠道记录全部参考素材已就绪，视频任务随后失败，具体原因未确认。';

const SAFE_FAILURE_DETAILS = new Set([
  REFERENCES_READY_DETAIL,
  'The prompt exceeds the upstream image service character limit.',
  'The prompt exceeds the upstream model context limit.',
  'The upstream provider does not recognize the configured model ID.',
  'The upstream provider rejected a model parameter or output setting.',
  'The upstream provider rejected or could not read a reference image.',
  'The upstream provider rejected the request under its content policy.',
]);

/** Read only error fields; never classify prompts, request echoes or result URLs. */
function videoFailureTexts(payload: unknown) {
  const texts: string[] = [];
  const queue = [{ value: payload, depth: 0 }];
  const seen = new Set<object>();
  let remaining = 8_000;
  const add = (value: unknown) => {
    if (typeof value !== 'string' || remaining <= 0) return;
    const text = value.slice(0, Math.min(2_000, remaining));
    texts.push(text);
    remaining -= text.length;
  };
  const codes: Record<string, string> = {
    insufficient_quota: 'insufficient_quota', insufficient_balance: 'insufficient_balance',
    quota_not_enough: 'quota_not_enough', insufficient_credits: 'insufficient_balance',
    content_policy_violation: 'content_policy_violation', content_policy_rejected: 'content_policy_rejected',
    moderation_blocked: 'moderation_blocked', safety_system: 'safety_system',
    invalid_request_error: 'invalid parameter', invalid_parameter: 'invalid parameter',
    invalidparameter: 'invalid parameter', invalid_params: 'invalid parameter',
    model_not_found: 'unsupported model', unsupported_model: 'unsupported model',
    invalid_api_key: 'authentication failed', authentication_error: 'authentication failed',
    permission_denied: 'permission denied', rate_limit_exceeded: 'rate limit exceeded',
  };
  for (let inspected = 0; queue.length && inspected < 24; inspected += 1) {
    const item = queue.shift()!;
    const value = item.value;
    if (!value || typeof value !== 'object' || item.depth > 4 || seen.has(value)) continue;
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        queue.push(...value.slice(0, 6).map((value: unknown) => ({ value, depth: item.depth + 1 })));
        continue;
      }
      const record = value as Record<string, unknown>;
      for (const key of ['code', 'error_code']) {
        const code = record[key];
        if (typeof code === 'string') add(codes[code.toLowerCase()]);
      }
      for (const key of ['error', 'message', 'msg', 'error_message', 'failure_reason', 'fail_reason', 'reason', 'detail']) add(record[key]);
      for (const key of ['error', 'data', 'result', 'details', 'errors']) {
        const child = record[key];
        if (child && typeof child === 'object') queue.push({ value: child, depth: item.depth + 1 });
      }
    } catch { /* Hostile error getters must not prevent releasing the reserve. */ }
  }
  return texts;
}

function safeFailureDetail(text: string, code: string): string | null {
  // Upstream messages may echo prompts, API credentials or signed URLs. Store
  // only curated cause categories, never a raw response substring.
  if (code === 'PROVIDER_PROMPT_TOO_LONG') {
    if (/(?:prompt|input|\u63d0\u793a\u8bcd).{0,80}(?:token|context)|(?:token|context).{0,80}(?:prompt|input|\u63d0\u793a\u8bcd)/i.test(text)) {
      return 'The prompt exceeds the upstream model context limit.';
    }
    return 'The prompt exceeds the upstream image service character limit.';
  }
  if (/(?:prompt|input).{0,80}(?:token|context).{0,50}(?:limit|maximum|exceed)/i.test(text)) return 'The prompt exceeds the upstream model context limit.';
  if (/(?:unknown|unsupported|not supported|invalid).{0,50}(?:model)|(?:model).{0,50}(?:not found|unknown|unsupported)/i.test(text)) return 'The upstream provider does not recognize the configured model ID.';
  if (/(?:unsupported|unknown|invalid|not allowed).{0,60}(?:parameter|field|aspect.ratio|resolution|quality|duration|generate_audio)|(?:parameter|field|aspect.ratio|resolution|quality|duration|generate_audio).{0,60}(?:unsupported|unknown|invalid)/i.test(text)) return 'The upstream provider rejected a model parameter or output setting.';
  if (/(?:reference|input).{0,50}image.{0,50}(?:invalid|unsupported|too large|size|url|fetch|download)|(?:invalid|unsupported|too large).{0,50}(?:reference|input).{0,30}image/i.test(text)) return 'The upstream provider rejected or could not read a reference image.';
  if (/(?:content policy|moderation|safety|blocked|not allowed)/i.test(text)) return 'The upstream provider rejected the request under its content policy.';
  return null;
}

export function buildFailureDiagnostic(
  error: unknown,
  context: { stage: string; resolution?: string | undefined; provider?: 'volcengine-ark' },
  now = new Date(),
): FailureDiagnostic {
  // Error payloads are untrusted. Classification reads bounded text, but never returns it.
  let code = 'GENERATION_FAILED';
  let httpStatus: number | null = null;
  let causeCode: string | null = null;
  let persistence = false;
  let referencesReady = false;
  let ark: ArkFailureDiagnostic | undefined;
  const texts: string[] = [];
  const video = context.stage === 'video_submit' || context.stage === 'video_task';
  const visited = new Set<object>();
  try {
    let current: unknown = error;
    for (let depth = 0; depth < 6 && current; depth += 1) {
      if (typeof current === 'string') { texts.push(current.slice(0, 2_000)); break; }
      if (typeof current !== 'object' || visited.has(current)) break;
      visited.add(current);
      const value = current as Record<string, unknown>;
      if (depth === 0 && context.provider === 'volcengine-ark') ark = arkFailureFromResponse(value.responseValue);
      if (typeof value.message === 'string') texts.push(value.message.slice(0, 2_000));
      if (typeof value.name === 'string') texts.push(value.name.slice(0, 80));
      if (video) {
        texts.push(...videoFailureTexts(value.payload));
        const p = (value.payload as { input_preparation?: Record<string, unknown> } | null)?.input_preparation;
        if (p?.stage === 'submitted' && typeof p.total === 'number' && Number.isSafeInteger(p.total)
          && p.total > 0 && p.ready === p.total && p.failed === 0) referencesReady = true;
      }
      const providerCode = imageProviderFailureCode(value.code);
      if (providerCode) texts.push(providerCode);
      if (typeof value.code === 'string' && SAFE_CAUSE_CODES.has(value.code)) causeCode = value.code;
      if (value.code === 'IMAGE_RESULT_PERSISTENCE_FAILED') persistence = true;
      const status = Number(value.status ?? value.statusCode);
      if (Number.isInteger(status) && status >= 400 && status <= 599) httpStatus = status;
      // Node can aggregate connection errors when trying several addresses.
      current = value.cause ?? (Array.isArray(value.errors) ? value.errors.slice(0, 6).find((candidate: unknown) => (
        candidate !== null && typeof candidate === 'object' && 'code' in candidate
        && typeof candidate.code === 'string' && SAFE_CAUSE_CODES.has(candidate.code)
      )) : undefined);
    }
  } catch { /* A hostile getter must not break the original release/settlement path. */ }
  const text = texts.join('\n');
  if (httpStatus === null) {
    const match = text.match(/(?:\bHTTP\s+|upstream\s+error\s*:\s*)(4\d\d|5\d\d)\b/i);
    if (match) httpStatus = Number(match[1]);
  }
  if (context.stage === 'text_request' && (causeCode === 'agent_input_limit' || causeCode === 'agent_output_limit')) {
    code = causeCode === 'agent_input_limit' ? 'AGENT_INPUT_LIMIT' : 'AGENT_OUTPUT_LIMIT';
  }
  else if (context.stage === 'text_request' && causeCode === 'REASONING_EFFORT_REJECTED') {
    code = 'PROVIDER_REASONING_EFFORT_REJECTED';
  }
  else if (/Image URL is blocked|图片\s*URL\s*不符合安全策略/i.test(text)) {
    code = 'PROVIDER_IMAGE_URL_BLOCKED';
    httpStatus = 400;
  }
  else if (/(?:prompt|\u63d0\u793a\u8bcd).{0,60}(?:too long|exceeds?|is over.{0,20}limit)|(?:prompt|\u63d0\u793a\u8bcd).{0,60}(?:length|characters?|tokens?|size).{0,40}(?:limit|maximum|exceeds?|too long|\u8d85\u51fa|\u4e0a\u9650)|(?:maximum|limit).{0,60}(?:prompt|\u63d0\u793a\u8bcd).{0,60}(?:length|characters?|tokens?|size)|(?:\u63d0\u793a\u8bcd).{0,20}(?:\u8d85\u957f|\u8d85\u51fa.{0,12}\u9650\u5236|\u957f\u5ea6\u4e0a\u9650|\u5b57\u6570\u4e0a\u9650)/i.test(text)) code = 'PROVIDER_PROMPT_TOO_LONG';
  else if (httpStatus === 402 || /\b(?:quota_not_enough|insufficient_quota|insufficient_balance)\b/i.test(text)) code = 'PROVIDER_QUOTA_EXCEEDED';
  else if (/\b(?:content_policy_violation|content_policy_rejected|moderation_blocked|safety_system)\b/i.test(text)
    || (httpStatus === 422 && /\bvideo description contains sensitive content\b/i.test(text))) code = 'PROVIDER_CONTENT_REJECTED';
  else if (video && /(?:insufficient|not enough).{0,30}(?:balance|quota|credits)|(?:余额|额度|配额|积分).{0,12}(?:不足|耗尽)/i.test(text)) code = 'PROVIDER_QUOTA_EXCEEDED';
  else if (video && /content policy|moderation|sensitive content|安全审核|敏感内容|违规内容|审核不通过/i.test(text)) code = 'PROVIDER_CONTENT_REJECTED';
  else if (video && /(?:invalid|unsupported|unknown|missing|not supported).{0,60}(?:parameter|field|model|duration|resolution|ratio)|(?:parameter|field|model|duration|resolution|ratio).{0,60}(?:invalid|unsupported|not supported|not found)|(?:不支持|无效|非法|缺少).{0,20}(?:参数|字段|模型|时长|分辨率)|(?:参数|字段|模型|时长|分辨率).{0,20}(?:不支持|无效|非法)/i.test(text)) code = 'PROVIDER_INVALID_REQUEST';
  else if (video && /authentication failed|invalid api.?key|permission denied|(?:密钥|鉴权|认证|分组).{0,20}(?:错误|无效|无权限)/i.test(text)) code = 'PROVIDER_AUTH_FAILED';
  else if (video && /rate.?limit|too many requests|请求限流/i.test(text)) code = 'PROVIDER_RATE_LIMITED';
  else if (video && /参考(?:素材|图(?:片)?|视频|音频).{0,12}(?:读取|下载|拉取|获取).{0,8}超时|(?:read|fetch|download)\w*.{0,30}reference (?:asset|image|material|media).{0,20}(?:timeout|timed out)|reference (?:asset|image|material|media).{0,24}(?:read|fetch|download)\w*.{0,12}(?:timeout|timed out)/i.test(text)) code = 'VIDEO_REFERENCE_READ_TIMEOUT';
  else if (video && /Video asset expired/i.test(text)) code = 'VIDEO_ASSET_EXPIRED';
  else if (/too large|size is invalid|exceeds? (?:the )?(?:size|byte)|大小超|超出.{0,8}限制/i.test(text)) code = 'IMAGE_SIZE_LIMIT';
  else if (/valid image bytes|empty image bytes|content-length mismatch|no bytes|没有返回图片数据/i.test(text)) code = 'IMAGE_INVALID_CONTENT';
  else if (/cancelled|canceled|已取消/i.test(text)) code = 'REQUEST_CANCELLED';
  else if (/timeout|timed\s*out|exceeded.{0,30}deadline|AbortError|超时/i.test(`${text} ${causeCode || ''}`)) code = 'PROVIDER_TIMEOUT';
  else if (/ENOSPC|EACCES|temporary file|file write|磁盘/i.test(`${text} ${causeCode || ''}`)) code = 'STORAGE_WRITE_FAILED';
  else if (httpStatus === 401 || httpStatus === 403) code = 'PROVIDER_AUTH_FAILED';
  else if (httpStatus === 429) code = 'PROVIDER_RATE_LIMITED';
  else if (httpStatus === 400 || httpStatus === 422) code = 'PROVIDER_INVALID_REQUEST';
  else if (httpStatus !== null && httpStatus >= 500) code = 'PROVIDER_SERVER_ERROR';
  else if (httpStatus !== null) code = 'PROVIDER_HTTP_ERROR';
  else if (/fetch failed|ECONN|EAI_AGAIN|ENOTFOUND|socket|network|网络/i.test(`${text} ${causeCode || ''}`)) code = 'NETWORK_ERROR';
  else if (persistence || /could not be persisted to object storage/i.test(text)) code = 'IMAGE_RESULT_PERSISTENCE_FAILED';
  else if (video && /Video task failed:/i.test(text)) code = 'VIDEO_UPSTREAM_FAILED';
  const resolution = typeof context.resolution === 'string' && /^(?:\d{1,4}[kp]|\d{1,5}x\d{1,5})$/i.test(context.resolution.trim())
    ? context.resolution.trim() : null;
  return {
    version: 1, code, message: KNOWN_MESSAGES[code]!, detail: referencesReady && code === 'VIDEO_UPSTREAM_FAILED' ? REFERENCES_READY_DETAIL : safeFailureDetail(text, code),
    stage: persistence ? 'result_persistence' : SAFE_STAGES.has(context.stage) ? context.stage : 'image_generation',
    httpStatus, causeCode, recordedAt: now.toISOString(), resolution, ...(ark ? { ark } : {}),
  };
}

/** Re-validate stored JSON before returning it to an administrator. */
export function readFailureDiagnostic(value: unknown): FailureDiagnostic | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || typeof record.code !== 'string' || !Object.hasOwn(KNOWN_MESSAGES, record.code)) return null;
  if (typeof record.recordedAt !== 'string' || !Number.isFinite(Date.parse(record.recordedAt))) return null;
  const ark = readArkFailure(record.ark);
  return {
    version: 1, code: record.code, message: KNOWN_MESSAGES[record.code]!,
    detail: typeof record.detail === 'string' && SAFE_FAILURE_DETAILS.has(record.detail) ? record.detail : null,
    stage: typeof record.stage === 'string' && SAFE_STAGES.has(record.stage) ? record.stage : 'image_generation',
    recordedAt: new Date(record.recordedAt).toISOString(),
    httpStatus: typeof record.httpStatus === 'number' && Number.isInteger(record.httpStatus)
      && record.httpStatus >= 400 && record.httpStatus <= 599 ? record.httpStatus : null,
    causeCode: typeof record.causeCode === 'string' && SAFE_CAUSE_CODES.has(record.causeCode) ? record.causeCode : null,
    resolution: typeof record.resolution === 'string' && /^(?:\d{1,4}[kp]|\d{1,5}x\d{1,5})$/i.test(record.resolution)
      ? record.resolution : null,
    ...(ark ? { ark } : {}),
  };
}
