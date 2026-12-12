import sharp, { type Sharp } from 'sharp';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { readFile } from 'node:fs/promises';
import { getImageResult, isStoredImageResultUrl } from './image-result-store.js';
import { jsonRecord, layerCreditsSchema, type LayerMode, type LayerRoute } from './layer-canvas-config.js';
import { prepareGenericImageDataUrlReference } from './seedream-references.js';
import { GEMINI_LAYER_INLINE_MAX_BYTES, GEMINI_LAYER_RASTER_MAX_BYTES } from './gemini-native-limits.js';

const unit = z.number().min(0).max(1);
export const selectionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('point'), x: unit, y: unit }),
  z.strictObject({ kind: z.literal('rect'), x: unit, y: unit, width: unit.positive(), height: unit.positive() })
    .refine(s => s.x + s.width <= 1.00000001 && s.y + s.height <= 1.00000001),
]);
type Selection = z.infer<typeof selectionSchema>;
export const canvasLayerInput = z.strictObject({
  operation: z.enum(['split', 'edit']),
  // Older clients can still send a canonical model. New clients use server routing.
  model: z.string().trim().min(1).max(128).optional(),
  expectedCredits: z.string().trim().regex(/^\d{1,10}(?:\.\d{1,6})?$/).optional(),
  expectedCreditsPerOutputImage: layerCreditsSchema.optional(),
  image: z.union([
    z.string().max(28_000_080).regex(/^data:image\/(png|jpeg|webp);base64,[a-zA-Z0-9+/]+=*$/),
    z.string().max(256).startsWith('reference-images/'),
  ]),
  selection: selectionSchema.optional(),
  prompt: z.string().trim().max(4000).default(''),
  clientRequestId: z.string().regex(/^[a-zA-Z0-9_.:-]{8,128}$/),
}).refine(value => value.operation === 'edit' ? value.prompt.length > 0 : value.selection === undefined);
export type CanvasLayerInput = z.infer<typeof canvasLayerInput>;
const dimension = z.number().int().min(1).max(8192);
const placement = z.number().int().min(-8192).max(8192);
const opacity = z.number().min(0).max(1).default(1);
const name = z.string().trim().min(1).max(160);
const raster = z.union([
  z.string().min(1),
  z.object({ b64_json: z.string().min(1) }),
  z.object({ url: z.string().min(1) }),
  z.object({ signed_url: z.string().min(1) }).transform(({ signed_url }) => ({ url: signed_url })),
  z.object({ download_url: z.string().min(1) }).transform(({ download_url }) => ({ url: download_url })),
]);
type Raster = z.infer<typeof raster>;
const maximumRasterBytes = 20 * 1024 ** 2;
const maximumRasterBase64Length = 4 * Math.ceil(maximumRasterBytes / 3);
const arkInlineJpegTargetBytes = 512 * 1024;

type SourceImage = { width: number; height: number; alpha: boolean | undefined };
type RasterSize = Pick<SourceImage, 'width' | 'height'>;
type DecodedLayer = RasterSize & {
  name: string;
  image: Raster;
  x: number;
  y: number;
  opacity: number;
  rasterSize?: RasterSize;
};
type DecodedResult = { operation: 'edit'; output: Raster }
  | (RasterSize & { operation: 'split'; base: Raster; layers: DecodedLayer[] });

async function arkSplitReference(image: string) {
  if (!image.startsWith('data:image/webp;')) return image;
  return 'data:image/png;base64,' + (await canvasRaster(dataBytes(image)).png().toBuffer()).toString('base64');
}

export async function prepareArkInlineJpeg(image: string) {
  const bytes = dataBytes(image);
  if (bytes.length <= arkInlineJpegTargetBytes) return image;
  const raster = canvasRaster(bytes).timeout({ seconds: 10 });
  const { orientation } = await raster.metadata();
  // Keep the placement of every pixel and respect orientation in older inputs.
  if (orientation && orientation !== 1) return image;
  const compact = await raster.jpeg({ quality: 85, mozjpeg: true }).toBuffer();
  return compact.length < bytes.length ? 'data:image/jpeg;base64,' + compact.toString('base64') : image;
}

const arkCoordinate = (value: number) => Math.min(999, Math.max(0, Math.round(value * 1000)));

function arkEditPrompt(prompt: string, selection?: Selection) {
  if (!selection) return prompt;
  if (selection.kind === 'point') {
    return `${prompt}\n目标位置：图1<point>${arkCoordinate(selection.x)} ${arkCoordinate(selection.y)}</point>。`;
  }
  // Even a very small selection must enclose at least one coordinate unit.
  const left = Math.min(998, arkCoordinate(selection.x));
  const top = Math.min(998, arkCoordinate(selection.y));
  const right = Math.max(left + 1, arkCoordinate(selection.x + selection.width));
  const bottom = Math.max(top + 1, arkCoordinate(selection.y + selection.height));
  return `${prompt}\n目标区域：图1<bbox>${left} ${top} ${right} ${bottom}</bbox>。`;
}

function isArkSeedream55(upstreamModel: string, canonicalModelKey: string) {
  const officialModel = /^doubao-seedream-5-5(?:-\d{6})?$/i;
  if (/^doubao-seedream-/i.test(upstreamModel)) return officialModel.test(upstreamModel);
  return officialModel.test(canonicalModelKey) || /^seedream-5[.-]5$/i.test(canonicalModelKey);
}

export async function layerUpstreamBody(
  adapter: LayerRoute['adapter'], input: CanvasLayerInput, model: string, source: SourceImage,
  { maxLayers, canonicalModelKey, arkReferenceUrl, imageSize }:
  { maxLayers: number; canonicalModelKey: string; arkReferenceUrl?: string | undefined; imageSize?: '1K' | '2K' | '4K' | '8K' | undefined },
) {
  const { operation, image, prompt, selection } = input;
  const { width, height } = source;
  if (adapter === 'canvas-json') return { operation, model, image, prompt, selection };
  if (adapter === 'gemini-native') {
    const bytes = dataBytes(image);
    const mimeType = /^data:([^;]+);/.exec(image)?.[1];
    const parts: Record<string, unknown>[] = [{ text: operation === 'split'
      ? `将原图拆成独立完整画布图层。第一张仅为底层背景，随后最多${maxLayers}张分别为前景物体、文字等图层；前景必须真实透明，保持原图构图、位置和尺寸。按背景到前景顺序输出每张独立图片，不要拼图、不要重复完整原图。${prompt ? `\n用户要求：${prompt}` : ''}`
      : arkEditPrompt(prompt, selection) },
    { inlineData: { mimeType, data: bytes.toString('base64') }, imageMetadata: { referenceType: 'BASE_IMAGE' } }];
    if (operation === 'edit' && selection?.kind === 'rect') {
      const left = Math.min(width - 1, Math.floor(selection.x * width)), top = Math.min(height - 1, Math.floor(selection.y * height));
      const rectangleWidth = Math.max(1, Math.min(width, Math.ceil((selection.x + selection.width) * width)) - left);
      const rectangleHeight = Math.max(1, Math.min(height, Math.ceil((selection.y + selection.height) * height)) - top);
      const white = await sharp({ create: { width: rectangleWidth, height: rectangleHeight, channels: 3, background: '#fff' } }).png().toBuffer();
      const mask = await sharp({ create: { width, height, channels: 3, background: '#000' } })
        .composite([{ input: white, left, top }]).png().toBuffer();
      parts.push({ inlineData: { mimeType: 'image/png', data: mask.toString('base64') }, imageMetadata: { referenceType: 'MASK' } });
    }
    const transparent = operation === 'edit' && source.alpha && !(await canvasRaster(bytes).stats()).isOpaque;
    return { contents: [{ role: 'user', parts }], generationConfig: { responseModalities: ['TEXT', 'IMAGE'],
      imageConfig: { imageSize: imageSize ?? '2K', background: transparent ? 'TRANSPARENT' : 'AUTO' } } };
  }
  if (adapter === 'volcengine-ark') {
    const fields = { model, output_format: 'png', watermark: false };
    if (operation === 'split') return { ...fields, response_format: 'url',
      layer_decomposition: true, size: 'auto',
      image: arkReferenceUrl ?? await arkSplitReference(image), ...(prompt ? { prompt } : {}),
      ...(isArkSeedream55(model, canonicalModelKey) ? { layer_decomposition_options: { max_images: maxLayers + 1 } } : {}) };
    const exactSizeSupported = width * height >= 921_600 && width * height <= 4_624_220
      && width / height >= 1 / 16 && width / height <= 16;
    const transparent = source.alpha && !(await sharp(dataBytes(image), { limitInputPixels: 64_000_000 }).stats()).isOpaque;
    return { ...fields, response_format: 'url', image: arkReferenceUrl ?? image, prompt: arkEditPrompt(prompt, selection),
      ...(exactSizeSupported ? { size: `${width}x${height}` } : {}),
      ...(transparent ? { background: 'transparent' } : {}) };
  }
  const pixels = (s: Selection) => s.kind === 'point'
    ? [Math.min(width - 1, Math.floor(s.x * width)), Math.min(height - 1, Math.floor(s.y * height))]
    : [Math.floor(s.x * width), Math.floor(s.y * height),
      Math.min(width, Math.ceil((s.x + s.width) * width)), Math.min(height, Math.ceil((s.y + s.height) * height))];
  if (adapter === 'pixel-json') return { action: operation === 'split' ? 'decompose' : 'retouch',
    model_id: model, input_image: image, instructions: prompt,
    ...(selection ? { region_pixels: pixels(selection), region_kind: selection.kind } : {}) };
  const region = selection ? (selection.kind === 'point' ? 'Point' : 'Rectangle [left, top, right, bottom]') + ' at ' + pixels(selection).join(', ') : '';
  return { model, image, prompt: region ? `${prompt}\nSelection guidance on the ${width}×${height} input: ${region}.` : prompt,
    n: 1, response_format: 'b64_json' };
}

function arkOutputSize(size: string) {
  const match = /^(\d+)x(\d+)$/.exec(size);
  return { width: dimension.parse(Number(match?.[1])), height: dimension.parse(Number(match?.[2])) };
}

function decodeArkSplit(data: unknown, maxLayers: number) {
  const item = z.object({
    size: z.string(), z_index: z.number().int().nonnegative(), name: z.string().optional(),
    url: z.string().optional(), b64_json: z.string().optional(),
    bounding_box: z.object({ absolute: z.tuple([placement, placement, placement, placement]) }).optional(),
  });
  const outputs = z.array(item).min(2).max(maxLayers + 1).parse(data)
    .sort((a, b) => a.z_index - b.z_index);
  const [base, ...layers] = outputs;
  if (base?.z_index !== 0 || new Set(outputs.map(entry => entry.z_index)).size !== outputs.length) {
    throw new Error('Invalid Ark layer order');
  }
  return { operation: 'split' as const, ...arkOutputSize(base.size), base: raster.parse(base),
    layers: layers.map(entry => {
      if (!entry.bounding_box) throw new Error('Ark layer is missing its position');
      const [x, y, right, bottom] = entry.bounding_box.absolute;
      return { name: entry.name?.trim().slice(0, 160) || `图层 ${entry.z_index}`, image: raster.parse(entry), x, y,
        width: dimension.parse(right - x), height: dimension.parse(bottom - y),
        rasterSize: arkOutputSize(entry.size), opacity: 1 };
    }),
  };
}

export function canvasLayerEditOutput(adapter: LayerRoute['adapter'], raw: unknown): Raster | undefined {
  if (adapter === 'gemini-native') return geminiLayerImages(raw)[0];
  const root = jsonRecord(raw);
  const preferred = adapter === 'pixel-json' ? jsonRecord(root.result).output : jsonRecord(root.data).image;
  const imageList: unknown = Array.isArray(root.data) && root.data.length === 1 ? root.data[0] : undefined;
  const decoded = raster.safeParse(preferred ?? imageList);
  return decoded.success ? decoded.data : undefined;
}

const layerErrors = {
  incomplete: '渠道未完整返回本次拆层结果。',
  missing: '未读到完整的底图和前景图层，请检查渠道的 Gemini 图片返回格式。',
  task_incomplete: '渠道已受理图片任务，但未能取回完整的图片清单。',
  task_mismatch: '渠道返回的任务标识或查询地址与本次图片任务不符。',
  invalid_file: '渠道返回的图层文件地址或图片格式无效。',
  count: '返回的图片张数超过图层上限（底图另计）。',
  duplicate: '渠道返回了重复的图层图片。',
  pixels: '底图和全部图层的总像素超过任务配置上限。',
  dimensions: '前景图层与底图的像素尺寸不一致。',
  opaque: '前景图层没有透明区域，无法叠加。',
  empty: '前景图层完全透明，没有可见内容。',
} as const;

// Only fixed messages can reach the client. Never forward signed URLs or the provider response.
type LayerFailureDetail = 'task_status' | 'asset_status' | 'declared_count' | 'changed_count' | 'manifest_count' | 'finish_reason';
export class LayerResultError extends Error {
  constructor(readonly reason: keyof typeof layerErrors, readonly detail?: LayerFailureDetail) { super(layerErrors[reason]); }
}

type GeminiImage = { b64_json: string } | { url: string };
export function geminiLayerImages(raw: unknown, maxImages = 65): GeminiImage[] {
  const candidates = jsonRecord(raw).candidates;
  if (!Array.isArray(candidates)) return [];
  // Alternative candidates are separate answers, not layers of one answer.
  const candidate = jsonRecord(candidates[0]);
  const finish = candidate.finishReason ?? candidate.finish_reason;
  if (finish && finish !== 'STOP') throw new LayerResultError('incomplete', 'finish_reason');
  const parts = jsonRecord(candidate.content).parts;
  if (!Array.isArray(parts)) return [];
  let totalBytes = 0;
  const images: GeminiImage[] = [];
  for (const entry of parts) {
    const part = jsonRecord(entry);
    if (part.thought === true) continue;
    const inlinePart = part.inlineData ?? part.inline_data;
    const filePart = part.fileData ?? part.file_data;
    if (inlinePart === undefined && filePart === undefined) continue;
    if (images.length >= maxImages) throw new LayerResultError('count');
    const inline = jsonRecord(inlinePart);
    const file = jsonRecord(filePart);
    const data = typeof inline.data === 'string' ? inline.data : '';
    const descriptor = data ? inline : file;
    const mime = descriptor.mimeType ?? descriptor.mime_type;
    if (mime !== undefined && (typeof mime !== 'string' || !/^image\/(?:png|jpe?g|webp)$/i.test(mime))) {
      throw new LayerResultError('invalid_file');
    }
    if (!data) {
      // Only read structured Gemini file fields. Do not follow URLs in prose.
      const uri = file.fileUri ?? file.file_uri;
      if (typeof uri !== 'string' || uri.length > 8192 || !/^https:\/\//i.test(uri) || isStoredImageResultUrl(uri)) {
        throw new LayerResultError('invalid_file');
      }
      images.push({ url: uri });
      continue;
    }
    if (/^https?:/i.test(data)) throw new LayerResultError('invalid_file');
    const bytes = Buffer.byteLength(data, 'base64');
    totalBytes += bytes;
    if (bytes > GEMINI_LAYER_RASTER_MAX_BYTES || totalBytes > GEMINI_LAYER_INLINE_MAX_BYTES) {
      throw new Error('Gemini inline images exceed the byte limit');
    }
    // Retain the parsed base64 reference; do not copy every image into a data URI.
    images.push({ b64_json: data });
  }
  return images;
}

function decodeResponse(adapter: LayerRoute['adapter'], operation: LayerMode, raw: unknown, maxLayers: number): DecodedResult {
  const root = jsonRecord(raw);
  if (operation === 'edit') {
    const output = canvasLayerEditOutput(adapter, raw);
    if (!output) throw new Error('No image was found in the canvas edit response');
    return { operation, output };
  }
  if (adapter === 'volcengine-ark') return decodeArkSplit(root.data, maxLayers);
  if (adapter === 'pixel-json') {
    const result = z.object({ width: dimension, height: dimension, background: raster,
      layers: z.array(z.object({ title: name, file: raster, bounds: z.tuple([placement, placement, dimension, dimension]), opacity })).min(1).max(maxLayers),
    }).parse(root.result);
    return { operation, width: result.width, height: result.height, base: result.background,
      layers: result.layers.map(({ title, file, bounds: [x, y, width, height], opacity }) =>
        ({ name: title, image: file, x, y, width, height, opacity })) };
  }
  const result = z.object({ canvas: z.object({ width: dimension, height: dimension, base: raster }),
    layers: z.array(z.object({ name, image: raster, x: placement, y: placement, width: dimension, height: dimension, opacity,
      z: z.number().int().optional() })).min(1).max(maxLayers),
  }).parse(root.data);
  return { operation, ...result.canvas, layers: result.layers.slice().sort((a,b) => (a.z ?? 0) - (b.z ?? 0)) };
}

const dataBytes = (source: string) => {
  if (source.length > maximumRasterBase64Length + 'data:image/jpeg;base64,'.length) {
    throw new Error('Image bytes exceed the size limit');
  }
  const match = /^data:image\/(?:png|jpe?g|webp);base64,([a-zA-Z0-9+/]+={0,2})$/i.exec(source);
  if (!match) throw new Error('Invalid image encoding');
  const bytes = Buffer.from(match[1]!, 'base64');
  if (!bytes.length || bytes.length > maximumRasterBytes || bytes.toString('base64') !== match[1]) throw new Error('Invalid image bytes');
  return bytes;
};
function canvasRaster(bytes: Buffer) {
  return sharp(bytes, { limitInputPixels: 8192 * 8192, failOn: 'warning' });
}
async function canvasRasterDimensions(image: Sharp) {
  const info = await image.metadata();
  if (!info.width || !info.height || !['png', 'jpeg', 'webp'].includes(info.format ?? '') || (info.pages ?? 1) > 1
    || info.width > 8192 || info.height > 8192) throw new Error('Unsupported image dimensions or format');
  return { width: info.width, height: info.height, alpha: info.hasAlpha };
}
export function canvasSourceDimensions(source: string) {
  return canvasRasterDimensions(canvasRaster(dataBytes(source)));
}

export async function canvasResultBytes(source: string) {
  if (isStoredImageResultUrl(source)) {
    const cached = await getImageResult(new URL(source).pathname.split('/').at(-1)!);
    if (!cached) throw new Error('Cached image result is missing or expired');
    if (cached.size > maximumRasterBytes) throw new Error('Cached image result is too large');
    return readFile(cached.path);
  }
  const dataUrl = /^https:\/\//i.test(source) ? (await prepareGenericImageDataUrlReference(source)).value
    : source.startsWith('data:') ? source : 'data:image/png;base64,' + source;
  return dataBytes(dataUrl);
}

type ReadLayerAsset = (source: string) => Promise<Buffer>;

async function normalizeRaster(value: Raster, remainingPixels: number, expected?: RasterSize, resize?: RasterSize,
  readAsset?: ReadLayerAsset, requireVisible = false) {
  const source = typeof value === 'string' ? value : 'url' in value ? value.url : value.b64_json;
  const image = canvasRaster(await (readAsset ?? canvasResultBytes)(source));
  const dimensions = await canvasRasterDimensions(image);
  const originalPixels = dimensions.width * dimensions.height;
  const output = resize ?? dimensions;
  const budgetPixels = Math.max(originalPixels, output.width * output.height);
  if (budgetPixels > remainingPixels) throw new LayerResultError('pixels');
  if (expected && (dimensions.width !== expected.width || dimensions.height !== expected.height)) throw new LayerResultError('dimensions');
  if (resize && (resize.width !== dimensions.width || resize.height !== dimensions.height)) {
    image.resize(resize.width, resize.height, { fit: 'fill' });
  }
  const bytes = await image.png().toBuffer();
  const stats = dimensions.alpha ? await sharp(bytes).stats() : undefined;
  const transparent = dimensions.alpha && !stats?.isOpaque;
  if (requireVisible && stats?.channels.at(-1)?.max === 0) throw new LayerResultError('empty');
  return { width: output.width, height: output.height, alpha: dimensions.alpha, transparent, originalPixels, budgetPixels, bytes };
}

type NormalizedRaster = Awaited<ReturnType<typeof normalizeRaster>>;
export type SavedCanvasRaster = Omit<NormalizedRaster, 'bytes'> & { asset: string };
export type ResolveSplitRaster = (index: number, decode: () => Promise<NormalizedRaster>) => Promise<SavedCanvasRaster>;

export async function decodeCanvasLayerResult(config: Pick<LayerRoute, 'adapter' | 'maxLayers' | 'maxMegapixels'>,
  operation: LayerMode, reply: unknown, readAsset?: ReadLayerAsset, resolveSplitRaster?: ResolveSplitRaster) {
  const geminiSplit = config.adapter === 'gemini-native' && operation === 'split';
  const hashes = new Set<string>();
  let sourceBytes = 0;
  const readImage = async (source: string) => {
    const bytes = await (readAsset ?? canvasResultBytes)(source);
    sourceBytes += bytes.length;
    if (bytes.length > GEMINI_LAYER_RASTER_MAX_BYTES || sourceBytes > GEMINI_LAYER_INLINE_MAX_BYTES) {
      throw new Error('Gemini source images exceed the byte limit');
    }
    return bytes;
  };
  let pixels = 0;
  let usedBudgetPixels = 0;
  let normalizedBytes = 0;
  const assets: string[] = [];
  const read = async (raster: Raster, dimensions?: RasterSize, resize?: RasterSize, requireAlpha = false) => {
    const remaining = config.maxMegapixels * 1_000_000 - usedBudgetPixels;
    const decode = async () => {
      const result = await normalizeRaster(raster, remaining, dimensions, resize, geminiSplit ? readImage : readAsset,
        geminiSplit && requireAlpha);
      if (config.adapter === 'gemini-native') {
        normalizedBytes += result.bytes.length;
        if (result.bytes.length > GEMINI_LAYER_RASTER_MAX_BYTES || normalizedBytes > GEMINI_LAYER_INLINE_MAX_BYTES) {
          throw new Error('Gemini normalized layer images exceed the byte limit');
        }
      }
      if (requireAlpha && (!result.alpha || config.adapter === 'gemini-native' && !result.transparent)) {
        throw new LayerResultError('opaque');
      }
      if (geminiSplit) {
        const hash = createHash('sha256').update(result.bytes).digest('hex');
        if (hashes.has(hash)) throw new LayerResultError('duplicate');
        hashes.add(hash);
      }
      return result;
    };
    let saved: SavedCanvasRaster;
    if (resolveSplitRaster && operation === 'split') {
      saved = await resolveSplitRaster(assets.length, decode);
    } else {
      const { bytes, ...meta } = await decode();
      saved = { ...meta, asset: 'data:image/png;base64,' + bytes.toString('base64') };
    }
    const { asset, originalPixels, budgetPixels, ...meta } = saved;
    const expected = resize ?? dimensions;
    if (budgetPixels > remaining || (requireAlpha && (!meta.alpha || config.adapter === 'gemini-native' && !meta.transparent))
      || (expected && (expected.width !== meta.width || expected.height !== meta.height))) throw new Error('Invalid stored layer raster');
    pixels += originalPixels;
    usedBudgetPixels += budgetPixels;
    assets.push(asset);
    return meta;
  };
  if (geminiSplit) {
    const images = geminiLayerImages(reply, config.maxLayers + 1);
    if (images.length < 2) throw new LayerResultError('missing');
    if (new Set(images.map(image => 'url' in image ? image.url : image.b64_json)).size !== images.length) {
      throw new LayerResultError('duplicate');
    }
    // Decode and persist the background once, including when it is a signed URL.
    const base = await read(images[0]!);
    const { width, height } = base;
    const layers = [];
    for (const [index, raster] of images.slice(1).entries()) {
      const image = await read(raster, base, undefined, true);
      layers.push({ ...image, asset: index + 1, id: 'layer-' + index, name: '图层 ' + (index + 1),
        x: 0, y: 0, order: index, opacity: 1 });
    }
    return { assets, pixels, structure: { operation, width, height, base: { ...base, asset: 0 }, layers } };
  }
  const decoded = decodeResponse(config.adapter, operation, reply, config.maxLayers);
  if (decoded.operation === 'edit') {
    const image = await read(decoded.output);
    return { assets, pixels, structure: { operation, image: { ...image, asset: 0 } } };
  }
  const base = await read(decoded.base, decoded);
  const layers = [];
  for (const [index, layer] of decoded.layers.entries()) {
    if (layer.x >= decoded.width || layer.y >= decoded.height || layer.x + layer.width <= 0 || layer.y + layer.height <= 0) {
      throw new Error('A returned layer falls outside the canvas');
    }
    // Ark sends cropped rasters whose resolutions may differ from their placement bounds.
    const image = await read(layer.image, layer.rasterSize ?? layer, layer.rasterSize ? layer : undefined, true);
    layers.push({ ...image, asset: index + 1, id: 'layer-' + index, name: layer.name,
      x: layer.x, y: layer.y, order: index, opacity: layer.opacity });
  }
  return { assets, pixels, structure: { operation, width: decoded.width, height: decoded.height, base: { ...base, asset: 0 }, layers } };
}
