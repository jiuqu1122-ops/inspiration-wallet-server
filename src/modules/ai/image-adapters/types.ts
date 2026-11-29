export const IMAGE_ADAPTER_KEYS = [
  'LEGACY',
  'GPT_IMAGE',
  'NANO_BANANA',
  'GEMINI_NATIVE_IMAGE',
  'SEEDREAM_IMAGES_API',
  'GROK_IMAGES_API',
  'GENERIC_OPENAI_IMAGE',
] as const;

export type ImageAdapterKey = typeof IMAGE_ADAPTER_KEYS[number];

export type ImageRequestParameters = Record<string, string | number | boolean>;

export type ImageAdapterConfig = {
  resolutionParameter?: 'none' | 'size' | 'resolution';
  resolutionValueMode?: 'label' | 'exact';
  aspectRatioParameter?: 'none' | 'aspect_ratio';
  async?: 'inherit' | boolean;
  generationEndpoint?: string;
  editEndpoint?: string;
  exactDimensions?: Record<string, Record<string, string>>;
  referenceSerializer?: 'json_image' | 'json_images' | 'object_image_url' | 'multipart_image_array';
  maxReferenceImages?: number;
  maxPromptCharacters?: number;
  referenceTransport?: 'data_url' | 'public_https';
  referenceRequestCount?: 1;
  referenceResponseFormat?: 'url' | 'b64_json';
  /** Fixed body fields for explicitly configured Generic Images API routes. */
  requestParameters?: ImageRequestParameters;
  idempotencyHeader?: 'Idempotency-Key';
  preserveTaskMetadata?: true;
  enableTaskOperations?: true;
};

export type ImageAdapterInput = {
  requestedCanonicalModel: string;
  resolvedCanonicalModel: string;
  canonicalModelId: string;
  canonicalModelKey: string;
  routeId: string;
  channelId: string;
  upstreamModel: string;
  prompt: string;
  negativePrompt?: string;
  references: string[];
  resolution?: string;
  quality?: string;
  capabilities?: unknown;
  aspectRatio: string;
  count: number;
  outputFormat: 'jpg' | 'jpeg' | 'png' | 'webp' | 'gif';
  background?: 'transparent';
  adapterConfig?: unknown;
};

export type PreparedImageAdapterRequest = {
  adapterKey: ImageAdapterKey;
  execution: 'images-api' | 'gemini-native';
  submittedModel: string;
  endpoint: string;
  method: 'POST';
  contentType: 'application/json' | 'multipart/form-data';
  fileReferences?: string[];
  body: Record<string, unknown>;
  preparedReferences?: string[];
};

export interface ImageModelAdapter {
  readonly key: ImageAdapterKey;
  readonly execution: 'legacy' | 'images-api' | 'gemini-native';
  validateModel?(upstreamModel: string): void;
  buildRequest?(input: ImageAdapterInput): PreparedImageAdapterRequest;
}

export class ImageAdapterError extends Error {
  constructor(
    public readonly code:
      | 'IMAGE_ADAPTER_CONFIG_INVALID'
      | 'IMAGE_ADAPTER_MODEL_MISMATCH'
      | 'IMAGE_MODEL_IDENTITY_MISMATCH'
      | 'PROVIDER_REFERENCE_EDIT_UNSUPPORTED',
    message: string,
    public readonly endpoint?: string,
  ) {
    super(message);
    this.name = 'ImageAdapterError';
  }
}

const protectedRequestParameters = new Set([
  'model', 'prompt', 'image', 'images', 'input', 'input_images', 'mask', 'mask_base64',
  'size', 'resolution', 'aspect_ratio', 'quality', 'background', 'output_format',
  'output_compression', 'stream', 'async', 'prototype',
  ...Object.getOwnPropertyNames(Object.prototype).map(key => key.toLowerCase()),
]);

function imageRequestParameters(value: unknown): ImageRequestParameters {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', 'requestParameters must be a JSON object');
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', 'requestParameters must be a JSON object');
  }
  const entries = Object.entries(value);
  if (entries.length > 20) {
    throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', 'requestParameters supports at most 20 fields');
  }
  const parameters: ImageRequestParameters = {};
  for (const [key, parameter] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) || protectedRequestParameters.has(key.toLowerCase())) {
      throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', `Protected or invalid requestParameters field: ${key}`);
    }
    if (!(typeof parameter === 'string' && parameter.length <= 1000)
      && !(typeof parameter === 'number' && Number.isFinite(parameter))
      && typeof parameter !== 'boolean') {
      throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', `Invalid requestParameters value for ${key}`);
    }
    if (key === 'n' && (typeof parameter !== 'number' || !Number.isInteger(parameter) || parameter < 1 || parameter > 10)) {
      throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', 'requestParameters.n must be an integer from 1 to 10');
    }
    if (key === 'response_format' && parameter !== 'url' && parameter !== 'b64_json') {
      throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', 'Invalid requestParameters.response_format');
    }
    parameters[key] = parameter;
  }
  return parameters;
}

export function imageAdapterConfig(value: unknown): ImageAdapterConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const source = value as Record<string, unknown>;
  const config: ImageAdapterConfig = {};
  const allowed = new Set([
    'resolutionParameter',
    'resolutionValueMode',
    'aspectRatioParameter',
    'async',
    'generationEndpoint',
    'editEndpoint',
    'exactDimensions',
    'referenceSerializer',
    'maxReferenceImages',
    'maxPromptCharacters',
    'referenceTransport',
    'referenceRequestCount',
    'referenceResponseFormat',
    'requestParameters',
    'idempotencyHeader',
    'preserveTaskMetadata',
    'enableTaskOperations',
  ]);
  const unknown = Object.keys(source).find(key => !allowed.has(key));
  if (unknown) {
    throw new ImageAdapterError(
      'IMAGE_ADAPTER_CONFIG_INVALID',
      `Unsupported image adapter configuration field: ${unknown}`,
    );
  }
  if (source.resolutionParameter !== undefined) {
    if (source.resolutionParameter === 'none'
      || source.resolutionParameter === 'size'
      || source.resolutionParameter === 'resolution') {
      config.resolutionParameter = source.resolutionParameter;
    } else throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', 'Invalid resolutionParameter');
  }
  if (source.resolutionValueMode !== undefined) {
    if (source.resolutionValueMode === 'label' || source.resolutionValueMode === 'exact') {
      config.resolutionValueMode = source.resolutionValueMode;
    } else throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', 'Invalid resolutionValueMode');
  }
  if (source.aspectRatioParameter !== undefined) {
    if (source.aspectRatioParameter === 'none' || source.aspectRatioParameter === 'aspect_ratio') {
      config.aspectRatioParameter = source.aspectRatioParameter;
    } else throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', 'Invalid aspectRatioParameter');
  }
  if (source.async !== undefined) {
    if (source.async === true || source.async === false || source.async === 'inherit') {
      config.async = source.async;
    } else throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', 'Invalid async adapter setting');
  }
  for (const key of ['generationEndpoint', 'editEndpoint'] as const) {
    const endpoint = source[key];
    if (endpoint === undefined) continue;
    if (typeof endpoint !== 'string') {
      throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', `Invalid ${key}`);
    }
    config[key] = endpoint;
  }
  if (source.exactDimensions !== undefined) {
    if (!source.exactDimensions || typeof source.exactDimensions !== 'object' || Array.isArray(source.exactDimensions)) {
      throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', 'Invalid exactDimensions');
    }
    const exactDimensions: Record<string, Record<string, string>> = {};
    for (const [resolution, rawMapping] of Object.entries(source.exactDimensions)) {
      if (!rawMapping || typeof rawMapping !== 'object' || Array.isArray(rawMapping)) {
        throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', `Invalid exactDimensions mapping for ${resolution}`);
      }
      exactDimensions[resolution] = {};
      for (const [aspectRatio, dimension] of Object.entries(rawMapping as Record<string, unknown>)) {
        if (typeof dimension !== 'string' || !/^\d+x\d+$/i.test(dimension.trim())) {
          throw new ImageAdapterError(
            'IMAGE_ADAPTER_CONFIG_INVALID',
            `Invalid exact dimension for ${resolution} ${aspectRatio}`,
          );
        }
        exactDimensions[resolution][aspectRatio] = dimension.trim();
      }
    }
    config.exactDimensions = exactDimensions;
  }
  if (source.referenceSerializer !== undefined) {
    if (source.referenceSerializer === 'json_image' || source.referenceSerializer === 'json_images'
      || source.referenceSerializer === 'object_image_url' || source.referenceSerializer === 'multipart_image_array') {
      config.referenceSerializer = source.referenceSerializer;
    } else throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', 'Invalid referenceSerializer');
  }
  for (const [key, maximum] of [['maxReferenceImages', 10], ['maxPromptCharacters', 32000]] as const) {
    const value = source[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > maximum) {
      throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', `Invalid ${key}: expected 1-${maximum}`);
    }
    config[key] = value;
  }
  if (config.maxReferenceImages === 10 && config.referenceSerializer !== 'multipart_image_array') {
    throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', '10 references require explicit multipart_image_array serialization');
  }
  if (source.referenceTransport !== undefined) {
    if (source.referenceTransport === 'data_url' || source.referenceTransport === 'public_https') {
      config.referenceTransport = source.referenceTransport;
    } else throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', 'Invalid referenceTransport');
  }
  if (source.referenceRequestCount !== undefined) {
    if (source.referenceRequestCount !== 1) {
      throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', 'Invalid referenceRequestCount: only 1 is supported');
    }
    config.referenceRequestCount = 1;
  }
  if (source.referenceResponseFormat !== undefined) {
    if (source.referenceResponseFormat !== 'url' && source.referenceResponseFormat !== 'b64_json') {
      throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', 'Invalid referenceResponseFormat');
    }
    config.referenceResponseFormat = source.referenceResponseFormat;
  }
  if (source.requestParameters !== undefined) {
    const parameters = imageRequestParameters(source.requestParameters);
    if (Object.keys(parameters).length) config.requestParameters = parameters;
    if (parameters.n !== undefined && config.referenceRequestCount !== undefined
      && parameters.n !== config.referenceRequestCount) {
      throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', 'requestParameters.n conflicts with referenceRequestCount');
    }
    if (parameters.response_format !== undefined && config.referenceResponseFormat !== undefined
      && parameters.response_format !== config.referenceResponseFormat) {
      throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', 'requestParameters.response_format conflicts with referenceResponseFormat');
    }
  }
  if (source.idempotencyHeader !== undefined) {
    if (source.idempotencyHeader !== 'Idempotency-Key') {
      throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', 'Invalid idempotencyHeader');
    }
    config.idempotencyHeader = source.idempotencyHeader;
  }
  if (source.preserveTaskMetadata !== undefined) {
    if (source.preserveTaskMetadata !== true) {
      throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID', 'preserveTaskMetadata must be true when configured');
    }
    config.preserveTaskMetadata = true;
  }
  if (source.enableTaskOperations !== undefined) {
    if (source.enableTaskOperations !== true || config.preserveTaskMetadata !== true
      || config.idempotencyHeader !== 'Idempotency-Key'
      || config.requestParameters?.operation !== 'imagine' || config.requestParameters.n !== 1
      || !['fast', 'relax', 'turbo'].includes(String(config.requestParameters.speed))) {
      throw new ImageAdapterError('IMAGE_ADAPTER_CONFIG_INVALID',
        'Task operations require metadata, Idempotency-Key and fixed imagine/speed/n=1 parameters');
    }
    config.enableTaskOperations = true;
  }
  return config;
}

export function adapterEndpoint(value: unknown, fallback: string) {
  const endpoint = typeof value === 'string' && value.trim() ? value.trim() : fallback;
  if (!endpoint.startsWith('/') || endpoint.startsWith('//')) {
    throw new ImageAdapterError(
      'IMAGE_ADAPTER_CONFIG_INVALID',
      `Image adapter endpoint must be an absolute provider path: ${endpoint}`,
    );
  }
  return endpoint;
}

export function assertPreparedImageIdentity(
  input: Pick<ImageAdapterInput, 'requestedCanonicalModel' | 'resolvedCanonicalModel' | 'upstreamModel'>,
  prepared: PreparedImageAdapterRequest,
) {
  if (input.requestedCanonicalModel.trim().toLowerCase()
    !== input.resolvedCanonicalModel.trim().toLowerCase()) {
    throw new ImageAdapterError(
      'IMAGE_MODEL_IDENTITY_MISMATCH',
      `Requested canonical model ${input.requestedCanonicalModel} resolved as ${input.resolvedCanonicalModel}`,
    );
  }
  if (prepared.submittedModel !== input.upstreamModel) {
    throw new ImageAdapterError(
      'IMAGE_MODEL_IDENTITY_MISMATCH',
      `Prepared upstream model ${prepared.submittedModel} does not match route model ${input.upstreamModel}`,
      prepared.endpoint,
    );
  }
  if (prepared.execution === 'images-api' && prepared.body.model !== input.upstreamModel) {
    throw new ImageAdapterError(
      'IMAGE_MODEL_IDENTITY_MISMATCH',
      `Prepared Images API request model does not match route model ${input.upstreamModel}`,
      prepared.endpoint,
    );
  }
  const expectedGeminiEndpoint = `/v1beta/models/${encodeURIComponent(input.upstreamModel)}:generateContent`;
  if (prepared.execution === 'gemini-native' && prepared.endpoint !== expectedGeminiEndpoint) {
    throw new ImageAdapterError(
      'IMAGE_MODEL_IDENTITY_MISMATCH',
      `Prepared Gemini endpoint ${prepared.endpoint} does not match route model ${input.upstreamModel}`,
      prepared.endpoint,
    );
  }
}

export function assertAdapterModelFamily(
  adapterKey: ImageAdapterKey,
  upstreamModel: string,
  expected: RegExp,
) {
  const model = upstreamModel.trim();
  if (expected.test(model)) return;
  throw new ImageAdapterError(
    'IMAGE_ADAPTER_MODEL_MISMATCH',
    `${adapterKey} conflicts with route upstream model ${upstreamModel}`,
  );
}
