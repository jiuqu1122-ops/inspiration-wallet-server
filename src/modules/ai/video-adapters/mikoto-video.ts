import {
  genericAsyncVideoAdapter,
  validateGenericAsyncVideoConfig,
} from './generic-async-video.js';
import type { VideoAdapter, VideoAdapterContext } from './types.js';

/** Mikoto's video-group protocol; model capabilities remain route configuration. */
export function validateMikotoVideoConfig(value: unknown) {
  const source = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
  return validateGenericAsyncVideoConfig({
    submitEndpoint: '/v1/videos/generations',
    statusEndpointTemplate: '/v1/videos/{taskId}',
    taskIdPath: 'task_id',
    statusPath: 'data.status',
    contentUrlPath: 'data.result.video_url',
    durationParameter: 'duration',
    resolutionParameter: 'resolution',
    aspectRatioParameter: 'ratio',
    referenceImagesParameter: 'images',
    referenceVideosParameter: 'videos',
    referenceAudiosParameter: 'audios',
    referenceSerialization: 'array',
    generateAudioParameter: 'generate_audio',
    requiresVideoAvailable: false,
    ...source,
  });
}

const withConfig = (context: VideoAdapterContext): VideoAdapterContext => ({
  ...context,
  route: { ...context.route, adapterConfig: validateMikotoVideoConfig(context.route.adapterConfig) },
});

export const mikotoVideoAdapter: VideoAdapter = {
  key: 'MIKOTO_VIDEO',
  executionMode: 'async-task',
  canHandleRequest(context, request) {
    return Number.isSafeInteger(request.duration) && Number(request.duration) > 0
      && genericAsyncVideoAdapter.canHandleRequest(withConfig(context), request);
  },
  async submit(context, request, outputIndex, idempotencyKey) {
    if (!this.canHandleRequest(context, request)) throw new Error('Mikoto video requires a positive integer duration');
    const references = [...request.inputImages, ...request.inputVideos, ...request.inputAudios];
    if (!references.every(source => {
      try {
        const url = new URL(source);
        return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
      } catch { return false; }
    })) {
      throw Object.assign(new Error('Mikoto video references must be HTTP(S) file URLs without credentials'), {
        status: 422, deliveryState: 'not-accepted',
      });
    }
    const receipt = await genericAsyncVideoAdapter.submit(withConfig(context), request, outputIndex, idempotencyKey);
    return { ...receipt, pollAfterMs: receipt.pollAfterMs ?? 5_000 };
  },
  async poll(context, upstreamTaskId) {
    const result = await genericAsyncVideoAdapter.poll(withConfig(context), upstreamTaskId);
    return { ...result, pollAfterMs: result.pollAfterMs ?? 5_000 };
  },
  fetchContent(context, upstreamTaskId, status) {
    return genericAsyncVideoAdapter.fetchContent(withConfig(context), upstreamTaskId, status);
  },
};
