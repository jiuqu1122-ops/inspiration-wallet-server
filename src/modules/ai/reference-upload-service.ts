import type { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { storageService } from '../storage/service.js';
import {
  headerValue,
  validateObjectKey,
  type StorageObjectStream,
  type StorageUploadUrl,
} from '../storage/types.js';

export const REFERENCE_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
export const REFERENCE_UPLOAD_TTL_SECONDS = 5 * 60;
// The PUT signature expires quickly; uploaded references must survive upload
// queues and long-running generations, just like legacy reference uploads.
const REFERENCE_IMAGE_TTL_SECONDS = Math.max(60 * 60, env.STORAGE_SIGNED_URL_EXPIRES_SECONDS);
const REFERENCE_IMAGE_FILENAME_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?:-\d+)?\.(?:png|jpe?g|webp|gif)$/i;
const videoReferenceNamespace = 'reference-video-inputs/';
const mediaReferenceExtensions: Readonly<Record<string, string>> = {
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
  'video/x-m4v': 'm4v', 'video/x-msvideo': 'avi',
  'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
  'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/ogg': 'ogg', 'audio/flac': 'flac',
};
const VIDEO_REFERENCE_MAX_BYTES = 128 * 1024 * 1024;
const maxMediaReferenceBytes = (mime: string) => mime.startsWith('video/') ? VIDEO_REFERENCE_MAX_BYTES : 32 * 1024 * 1024;

export const videoReferenceUploadInputSchema = z.object({
  filename: z.string().trim().min(1).max(255),
  mime: z.string().refine(mime => Object.hasOwn(mediaReferenceExtensions, mime)),
  sizeBytes: z.number().int().positive().max(VIDEO_REFERENCE_MAX_BYTES),
}).strict();

export const referenceUploadInputSchema = z.object({
  filename: z.string().trim().min(1).max(255),
  mime: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
  sizeBytes: z.number().int().positive().max(REFERENCE_UPLOAD_MAX_BYTES),
}).strict();

export type ReferenceUploadInput = z.infer<typeof referenceUploadInputSchema>;

export class ReferenceUploadError extends Error {
  constructor(
    message: string,
    public readonly code = 'invalid_reference_image',
    public readonly statusCode = 400,
  ) {
    super(message);
    this.name = 'ReferenceUploadError';
  }
}

function extensionForMime(mime: string) {
  switch (mime) {
    case 'image/jpeg': return 'jpg';
    case 'image/webp': return 'webp';
    case 'image/gif': return 'gif';
    default: return 'png';
  }
}

function referenceObjectKey(mime: string) {
  return `reference-images/${randomUUID()}.${extensionForMime(mime)}`;
}

type ReferenceUploadRecord = {
  id: string;
  objectKey: string;
  contentType: string;
  sizeBytes: number | bigint;
  status: string;
};

function delegate(prisma: PrismaClient) {
  const value = (prisma as PrismaClient & { referenceUpload?: unknown }).referenceUpload;
  if (!value || typeof value !== 'object') {
    throw new Error('Reference upload ownership storage is unavailable');
  }
  return value as unknown as {
    create(args: { data: Record<string, unknown> }): Promise<unknown>;
    findFirst(args: { where: Record<string, unknown> }): Promise<ReferenceUploadRecord | null>;
    update(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<unknown>;
  };
}

export async function issueReferenceUploadTicket(
  prisma: PrismaClient,
  userId: string,
  input: ReferenceUploadInput,
) {
  if (input.sizeBytes > REFERENCE_UPLOAD_MAX_BYTES) {
    throw new ReferenceUploadError('Reference image exceeds the size limit', 'reference_image_too_large', 413);
  }
  const objectKey = referenceObjectKey(input.mime);
  const expiresAt = new Date(Date.now() + REFERENCE_UPLOAD_TTL_SECONDS * 1_000);
  const upload = storageService.createUploadUrl(objectKey, {
    expiresSeconds: REFERENCE_UPLOAD_TTL_SECONDS,
    contentType: input.mime,
  });
  await delegate(prisma).create({
    data: {
      userId,
      objectKey,
      contentType: input.mime,
      sizeBytes: input.sizeBytes,
      status: 'ISSUED',
      expiresAt: new Date(Date.now() + REFERENCE_IMAGE_TTL_SECONDS * 1_000),
    },
  });
  return {
    objectKey,
    uploadUrl: upload.url,
    method: upload.method,
    headers: upload.headers,
    expiresAt: expiresAt.toISOString(),
  } satisfies {
    objectKey: string;
    uploadUrl: string;
    method: 'PUT';
    headers: Record<string, string>;
    expiresAt: string;
  };
}

export async function issueVideoReferenceUploadTicket(
  prisma: PrismaClient,
  userId: string,
  input: z.infer<typeof videoReferenceUploadInputSchema>,
) {
  if (!Object.hasOwn(mediaReferenceExtensions, input.mime) || input.sizeBytes > maxMediaReferenceBytes(input.mime)) {
    throw new ReferenceUploadError('Video input is not supported or exceeds the size limit', 'video_reference_invalid', 413);
  }
  const objectKey = `${videoReferenceNamespace}${randomUUID()}.${mediaReferenceExtensions[input.mime]}`;
  const expiresAt = new Date(Date.now() + REFERENCE_UPLOAD_TTL_SECONDS * 1_000);
  const upload = storageService.createUploadUrl(objectKey, {
    expiresSeconds: REFERENCE_UPLOAD_TTL_SECONDS, contentType: input.mime,
  });
  await delegate(prisma).create({ data: {
    userId, objectKey, sizeBytes: input.sizeBytes, contentType: input.mime, status: 'ISSUED',
    expiresAt: new Date(Date.now() + 24 * 60 * 60_000),
  } });
  return { objectKey, uploadUrl: upload.url, method: upload.method, headers: upload.headers, expiresAt: expiresAt.toISOString() };
}

export async function resolveVideoReferenceSources(
  prisma: PrismaClient, userId: string, sources: string[], type: 'video' | 'audio',
) {
  return Promise.all(sources.map(async source => {
    const trimmed = source.trim();
    if (isHttpUrl(trimmed) || trimmed.startsWith(`data:${type}/`)) return trimmed;
    if (!trimmed.startsWith(videoReferenceNamespace)) {
      // Preserve opaque reference identifiers understood by existing providers.
      return trimmed;
    }
    const objectKey = validateObjectKey(trimmed);
    const record = await delegate(prisma).findFirst({
      where: { userId, objectKey, status: { in: ['ISSUED', 'UPLOADED'] }, expiresAt: { gt: new Date() } },
    });
    const mime = record?.contentType.toLowerCase();
    if (!record || !mime?.startsWith(`${type}/`) || !Object.hasOwn(mediaReferenceExtensions, mime)) {
      throw new ReferenceUploadError('Video input does not belong to this user or has expired', 'video_reference_invalid', 422);
    }
    const metadata = await storageService.headObject(objectKey);
    if (!metadata || metadata.contentLength !== Number(record.sizeBytes)
      || metadata.contentLength <= 0 || metadata.contentLength > maxMediaReferenceBytes(mime)
      || metadata.contentType?.split(';')[0]?.trim().toLowerCase() !== mime) {
      throw new ReferenceUploadError('Video input upload is missing or invalid', 'video_reference_invalid', 422);
    }
    if (record.status !== 'UPLOADED') {
      await delegate(prisma).update({ where: { id: record.id }, data: { status: 'UPLOADED', uploadedAt: new Date() } });
    }
    return storageService.getDownloadUrl(objectKey);
  }));
}

export async function recordLegacyReferenceUpload(
  prisma: PrismaClient,
  userId: string,
  objectKey: string,
  contentType: string,
  sizeBytes: number,
) {
  await delegate(prisma).create({
    data: {
      userId,
      objectKey: validateReferenceObjectKey(objectKey),
      contentType,
      sizeBytes,
      status: 'UPLOADED',
      expiresAt: new Date(Date.now() + REFERENCE_IMAGE_TTL_SECONDS * 1_000),
      uploadedAt: new Date(),
    },
  });
}

export function validateReferenceObjectKey(value: string) {
  let objectKey: string;
  try {
    objectKey = validateObjectKey(value);
  } catch {
    throw new ReferenceUploadError('Reference object key is invalid');
  }
  if (!objectKey.startsWith('reference-images/') || objectKey.length <= 'reference-images/'.length) {
    throw new ReferenceUploadError('Reference object key must use the reference-images namespace');
  }
  return objectKey;
}

function isDataImage(value: string) {
  return /^data:image\/[a-zA-Z0-9.+-]+;base64,[a-zA-Z0-9+/=\s]+$/i.test(value);
}

function isHttpUrl(value: string) {
  return /^https?:\/\//i.test(value);
}

export async function authorizeReferenceObject(
  prisma: PrismaClient,
  userId: string,
  objectKey: string,
  requireOwnership = true,
) {
  const normalizedKey = validateReferenceObjectKey(objectKey);
  const record = await delegate(prisma).findFirst({
    where: {
      userId,
      objectKey: normalizedKey,
      status: { in: ['ISSUED', 'UPLOADED'] },
      expiresAt: { gt: new Date() },
    },
  });
  if (!record && requireOwnership) {
    throw new ReferenceUploadError('Reference image upload is not owned by this user or has expired');
  }
  const metadata = await storageService.headObject(normalizedKey);
  if (!metadata) {
    throw new ReferenceUploadError('Reference image object was not uploaded', 'reference_image_not_uploaded', 422);
  }
  const actualSize = metadata.contentLength;
  if (typeof actualSize !== 'number' || !Number.isFinite(actualSize) || actualSize <= 0 || actualSize > REFERENCE_UPLOAD_MAX_BYTES) {
    throw new ReferenceUploadError('Reference image object size is invalid', 'reference_image_invalid', 422);
  }
  if (record && actualSize !== Number(record.sizeBytes)) {
    throw new ReferenceUploadError('Reference image object size does not match the upload ticket', 'reference_image_invalid', 422);
  }
  const actualMime = metadata.contentType?.split(';')[0]?.trim().toLowerCase();
  if (!actualMime || (record && actualMime !== String(record.contentType).toLowerCase())) {
    throw new ReferenceUploadError('Reference image MIME type does not match the upload ticket', 'reference_image_invalid', 422);
  }
  if (record && String(record.status) !== 'UPLOADED') {
    await delegate(prisma).update({
      where: { id: record.id },
      data: { status: 'UPLOADED', uploadedAt: new Date() },
    });
  }
  return normalizedKey;
}

export function referenceImageProxyUrl(objectKey: string) {
  const normalizedKey = validateReferenceObjectKey(objectKey);
  const filename = normalizedKey.slice('reference-images/'.length);
  if (!REFERENCE_IMAGE_FILENAME_PATTERN.test(filename)) {
    throw new ReferenceUploadError('Reference image filename is invalid');
  }
  return `${env.APP_BASE_URL.replace(/\/+$/, '')}/v1/ai/reference-images/content/${encodeURIComponent(filename)}`;
}

function ownReferenceObjectKey(value: string) {
  const trimmed = value.trim();
  if (trimmed.startsWith('reference-images/')) return trimmed;
  if (!isHttpUrl(trimmed)) return null;
  const objectKey = storageService.tryResolveObjectKeyFromUrl(trimmed);
  return objectKey?.startsWith('reference-images/') ? objectKey : null;
}

const MAX_AGENT_INLINE_REFERENCE_BYTES = 12 * 1024 * 1024;

// This failure is specific to chat input admission, before any model dispatch.
// Never infer permission to retry a model from upstream error text.
export class ChatReferenceMissingError extends ReferenceUploadError {
  constructor() {
    super('云端暂时找不到本次对话的参考图，本轮尚未发送给模型。', 'chat_reference_missing', 422);
  }
}

async function authorizeChatReference(prisma: PrismaClient, userId: string, key: string) {
  // Recheck the same object, including ownership and expiry on each probe. Do
  // not retry authorization, format, size or transport errors as missing images.
  for (const delay of [0, 200, 800]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    try {
      return await authorizeReferenceObject(prisma, userId, key);
    } catch (error) {
      if (!(error instanceof ReferenceUploadError) || error.code !== 'reference_image_not_uploaded') throw error;
    }
  }
  throw new ChatReferenceMissingError();
}

/** Reuse ownership validation across Chat route attempts and image transports. */
export function createAgentChatReferenceImageResolver(
  prisma: PrismaClient,
  userId: string,
  messages: unknown[],
) {
  const authorizations = new Map<string, Promise<string>>();
  const authorize = (key: string) => {
    let pending = authorizations.get(key);
    if (!pending) {
      pending = authorizeChatReference(prisma, userId, key);
      authorizations.set(key, pending);
    }
    return pending;
  };
  return (transport: 'proxy' | 'inline' = 'proxy') =>
    prepareAgentChatReferenceImages(prisma, messages, authorize, transport);
}

async function prepareAgentChatReferenceImages(
  prisma: PrismaClient,
  messages: unknown[],
  authorize: (key: string) => Promise<string>,
  transport: 'proxy' | 'inline' = 'proxy',
) {
  const resolved = new Map<string, Promise<{ url: string; size: number }>>();
  let openedBytes = 0;
  let includedBytes = 0;
  const tooLarge = () => new ReferenceUploadError(
    'Gemini 参考图总大小超过本轮限制，请减少图片数量或压缩后重试。',
    'reference_image_too_large',
    413,
  );
  const resolve = (objectKey: string) => {
    let pending = resolved.get(objectKey);
    if (!pending) {
      pending = (async () => {
        const authorized = await authorize(objectKey);
        if (transport === 'proxy') return { url: referenceImageProxyUrl(authorized), size: 0 };
        const filename = authorized.slice('reference-images/'.length);
        const { response, contentType, contentLength } = await getReferenceImageContent(prisma, filename);
        openedBytes += contentLength;
        if (openedBytes > MAX_AGENT_INLINE_REFERENCE_BYTES) {
          response.stream.destroy();
          throw tooLarge();
        }
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response.stream as AsyncIterable<Uint8Array>) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += bytes.length;
          if (size > contentLength) throw new ReferenceUploadError('Reference image size changed', 'reference_image_invalid', 422);
          chunks.push(bytes);
        }
        if (size !== contentLength) throw new ReferenceUploadError('Reference image download was incomplete', 'reference_image_invalid', 422);
        return { url: `data:${contentType};base64,${Buffer.concat(chunks, size).toString('base64')}`, size };
      })().catch(error => {
        if (transport === 'proxy' || error instanceof ReferenceUploadError) throw error;
        throw new ReferenceUploadError('无法从存储读取参考图，请重新添加图片。', 'reference_image_unavailable', 502);
      });
      resolved.set(objectKey, pending);
    }
    return pending;
  };

  return Promise.all(messages.map(async message => {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return message;
    const record = message as Record<string, unknown>;
    if (!Array.isArray(record.content)) return message;
    const originalContent = record.content as unknown[];
    let changed = false;
    const content = await Promise.all(originalContent.map(async (part: unknown): Promise<unknown> => {
      if (!part || typeof part !== 'object' || Array.isArray(part)) return part;
      const contentPart = part as Record<string, unknown>;
      if (contentPart.type !== 'image_url') return part;
      const imageUrl = contentPart.image_url;
      if (!imageUrl || typeof imageUrl !== 'object' || Array.isArray(imageUrl)) return part;
      const imageUrlRecord = imageUrl as Record<string, unknown>;
      if (typeof imageUrlRecord.url !== 'string') return part;
      const objectKey = ownReferenceObjectKey(imageUrlRecord.url);
      if (!objectKey) return part;
      const image = await resolve(objectKey);
      includedBytes += image.size;
      if (includedBytes > MAX_AGENT_INLINE_REFERENCE_BYTES) throw tooLarge();
      changed = true;
      return {
        ...contentPart,
        image_url: {
          ...imageUrlRecord,
          url: image.url,
        },
      };
    }));
    return changed ? { ...record, content } : message;
  }));
}

export type ReferenceImageContent = {
  objectKey: string;
  contentType: string;
  contentLength: number;
  response: StorageObjectStream;
};

export async function getReferenceImageContent(
  prisma: PrismaClient,
  filename: string,
): Promise<ReferenceImageContent> {
  if (!REFERENCE_IMAGE_FILENAME_PATTERN.test(filename)) {
    throw new ReferenceUploadError('Reference image not found', 'reference_image_not_found', 404);
  }
  const objectKey = validateReferenceObjectKey(`reference-images/${filename}`);
  const record = await delegate(prisma).findFirst({
    where: {
      objectKey,
      status: { in: ['ISSUED', 'UPLOADED'] },
      expiresAt: { gt: new Date() },
    },
  });
  const contentType = (String(record?.contentType || '').split(';')[0] || '').trim().toLowerCase();
  const contentLength = Number(record?.sizeBytes);
  if (!record
    || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(contentType)
    || !Number.isInteger(contentLength)
    || contentLength <= 0
    || contentLength > REFERENCE_UPLOAD_MAX_BYTES) {
    throw new ReferenceUploadError('Reference image not found or expired', 'reference_image_not_found', 404);
  }
  const response = await storageService.getObjectStream(objectKey);
  const upstreamLength = Number(headerValue(response.headers, 'content-length'));
  const upstreamType = headerValue(response.headers, 'content-type')?.split(';')[0]?.trim().toLowerCase();
  if ((Number.isFinite(upstreamLength) && upstreamLength !== contentLength)
    || (upstreamType && upstreamType !== contentType)) {
    response.stream.destroy();
    throw new ReferenceUploadError('Reference image metadata is invalid', 'reference_image_invalid', 422);
  }
  return { objectKey, contentType, contentLength, response };
}

export async function resolveReferenceImageSources(
  prisma: PrismaClient,
  userId: string,
  sources: string[],
) {
  return Promise.all(sources.map(async (source) => {
    const trimmed = source.trim();
    if (!trimmed) throw new ReferenceUploadError('Reference image is empty');
    if (isDataImage(trimmed)) {
      return trimmed;
    }
    if (isHttpUrl(trimmed)) {
      const objectKey = storageService.tryResolveObjectKeyFromUrl(trimmed);
      if (!objectKey) {
        return trimmed;
      }
      // Existing generated media URLs are already handled by the storage-aware
      // provider paths in image-service. Only reference upload URLs participate
      // in the new ticket ownership protocol; do not reinterpret generated
      // objects as reference uploads.
      if (!objectKey.startsWith('reference-images/')) {
        return trimmed;
      }
      const authorizedKey = await authorizeReferenceObject(prisma, userId, objectKey, false);
      return storageService.getDownloadUrl(authorizedKey);
    }
    const authorizedKey = await authorizeReferenceObject(prisma, userId, trimmed);
    return storageService.getDownloadUrl(authorizedKey);
  }));
}

export function uploadUrlFromProvider(value: StorageUploadUrl) {
  return value;
}

export function referenceImageExtension(mime: string) {
  return extensionForMime(mime);
}
