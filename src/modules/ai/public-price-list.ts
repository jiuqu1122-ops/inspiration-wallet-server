import type { PrismaClient } from '@prisma/client';
import { resolveImageOutputCapabilities } from './image-capabilities.js';
import { IMAGE_OPERATIONS, IMAGE_OPERATION_SPEEDS, type ImageOperation } from './image-operation-pricing.js';
import { getPublicAiCatalog } from './model-catalog.js';
import {
  catalogProfileToChatPrice,
  catalogProfileToImagePrice,
  catalogProfileToVideoPrice,
  creditMicros,
  microsToCredit,
  validatePricingProfile,
  type CatalogPricingProfile,
} from './pricing-center.js';
import { resolveVideoCapabilities, videoDurationAllowed } from './video-capabilities.js';

type PublicModel = Awaited<ReturnType<typeof getPublicAiCatalog>>['models'][number];
type Modality = 'chat' | 'image' | 'video';
type Rate = { label: string; price: string; unit: '百万 Token' | '次' | '张' | '条' | '秒' };
type PriceListItem = { id: string; displayName: string; modality: Modality; rates: Rate[] };

const decimalPrice = (micros: bigint) => microsToCredit(micros).replace(/\.?0+$/, '');

function rate(label: string, amount: unknown, unit: Rate['unit']): Rate {
  return { label, price: decimalPrice(creditMicros(amount)), unit };
}

function chatRates(id: string, profile: CatalogPricingProfile): Rate[] {
  const price = catalogProfileToChatPrice(id, profile);
  if (!price) return [];
  if (price.billingMode === 'request') return [rate('每次请求', price.creditsPerRequest, '次')];
  const fields = [
    ['inputCreditsPerMillion', '普通输入'], ['outputCreditsPerMillion', '输出'],
    ['cachedInputCreditsPerMillion', '缓存命中'], ['cacheWriteCreditsPerMillion', '缓存写入'],
  ] as const;
  const same = fields.every(([key]) => creditMicros(price.standard[key]) === creditMicros(price.extended[key]));
  const threshold = price.contextThresholdTokens.toLocaleString('zh-CN');
  return (['standard', 'extended'] as const).flatMap(tier => {
    if (same && tier === 'extended') return [];
    const prefix = same ? '' : `输入 ${tier === 'standard' ? '≤' : '>'} ${threshold} Token · `;
    return fields.map(([key, label]) => rate(prefix + label, price[tier][key], '百万 Token'));
  });
}

const operationNames: Record<ImageOperation, string> = {
  imagine: '生图', blend: '融合', describe: '图片描述', shorten: '精简提示词', uploads: '上传',
  upscale: '放大', upscale_creative: '创意放大', upscale_subtle: '细节放大', upscale_subtile: '细节放大（Subtile）',
  variation: '变化', high_variation: '强变化', low_variation: '弱变化', reroll: '重新生成',
  zoom: '扩图', custom_zoom: '自定义扩图', pan: '平移扩图', inpaint: '局部重绘', modal: '弹窗提交',
};
const speedNames = { fast: '快速', relax: '慢速', turbo: '极速' };
const qualityNames = new Map(Object.entries({
  auto: '自动', low: '低质量', medium: '中质量', high: '高质量', max: '最高质量', standard: '标准', hd: '高清',
}));

// Only publish configured options that can be selected on this model. A
// missing capability list means the model does not restrict that dimension.
function resolutions(prices: object | undefined, supported: string[]) {
  return Object.keys(prices ?? {})
    .filter(key => /^[a-z0-9][a-z0-9._+-]{0,31}$/.test(key) && (!supported.length || supported.includes(key)))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
}
const sizeLabel = (key: string) => key.replace(/(\d)k$/, '$1K');

function imageRates(model: PublicModel, profile: CatalogPricingProfile): Rate[] {
  const price = catalogProfileToImagePrice(model.id, profile);
  if (!price) return [];
  const { billingMode, supportedQualities } = resolveImageOutputCapabilities(model.capabilities);
  const supported = Array.isArray(model.capabilities.resolutions)
    ? model.capabilities.resolutions.map(item => String(item).toLowerCase()) : [];
  const perRequest = billingMode === 'per_request' || (!billingMode && price.billingType === 'image_flat');
  const unit = perRequest ? '次' : '张';
  const rates: Rate[] = [];
  if (price.billingType === 'image_resolution') {
    for (const size of resolutions(price.creditsByResolution, supported)) {
      rates.push(rate(sizeLabel(size), price.creditsByResolution?.[size], unit));
    }
  } else {
    rates.push(rate(perRequest ? '普通请求' : '每张图片', price.creditsPerRequest ?? price.creditsPerImage, unit));
  }
  for (const size of resolutions(price.creditsByResolutionQuality, supported)) {
    for (const [quality, amount] of Object.entries(price.creditsByResolutionQuality?.[size] ?? {})) {
      if (!/^[a-zA-Z0-9_-]{1,32}$/.test(quality) || (supportedQualities.length && !supportedQualities.includes(quality))) continue;
      rates.push(rate(`${sizeLabel(size)} · ${qualityNames.get(quality) ?? quality}`, amount, unit));
    }
  }
  if (price.creditsPerOperation) {
    for (const operation of IMAGE_OPERATIONS) {
      for (const speed of IMAGE_OPERATION_SPEEDS) {
        const amount = price.creditsPerOperation[operation]?.[speed];
        if (amount !== undefined) rates.push(rate(`${operationNames[operation]} · ${speedNames[speed]}`, amount, '次'));
      }
    }
  }
  return rates;
}

function videoRates(model: PublicModel, profile: CatalogPricingProfile): Rate[] {
  const price = catalogProfileToVideoPrice(model.id, profile);
  if (!price) return [];
  const caps = resolveVideoCapabilities(model.capabilities);
  const rates: Rate[] = [];
  switch (price.billingType) {
    case 'video_flat':
      rates.push(rate('每条视频', price.creditsPerVideo, '条'));
      break;
    case 'video_second':
      rates.push(rate('视频时长', price.creditsPerSecond, '秒'));
      break;
    case 'video_duration':
      for (const [duration, amount] of Object.entries(price.creditsByDuration ?? {})) {
        if (/^[1-9]\d{0,8}$/.test(duration) && videoDurationAllowed(caps, Number(duration))) {
          rates.push(rate(`${duration} 秒视频`, amount, '条'));
        }
      }
      // videoCharge falls back only to an explicit per-second price.
      if (profile.creditsPerSecond !== undefined) {
        rates.push(rate(rates.length ? '其他时长' : '视频时长', profile.creditsPerSecond, '秒'));
      }
      break;
    case 'video_resolution_duration':
      for (const size of resolutions(price.creditsByResolution, caps.resolutions)) {
        rates.push(rate(sizeLabel(size), price.creditsByResolution?.[size], '秒'));
      }
      break;
  }
  if (!rates.length) return [];
  const included = Math.max(0, Math.floor(Number(profile.includedReferenceImages) || 0));
  if (price.creditsPerExtraReferenceImage !== undefined && caps.supportsReferenceImages !== false
    && (caps.maxReferenceImages === undefined || caps.maxReferenceImages > included)) {
    rates.push(rate(included ? `参考图超过 ${included} 张的部分` : '参考图附加费', price.creditsPerExtraReferenceImage, '张'));
  }
  if (caps.supportsReferenceVideo !== false && caps.maxReferenceVideos !== 0) {
    const sizes = resolutions(price.referenceVideoCreditsByResolution, caps.resolutions);
    const base = creditMicros(price.creditsPerReferenceVideoSecond ?? '0');
    for (const size of sizes) {
      const total = base + creditMicros(price.referenceVideoCreditsByResolution?.[size]);
      rates.push({ label: `参考视频 · ${sizeLabel(size)}`, price: decimalPrice(total), unit: '秒' });
    }
    if (price.creditsPerReferenceVideoSecond !== undefined
      && (!caps.resolutions.length || caps.resolutions.some(size => !sizes.includes(size)))) {
      rates.push(rate(sizes.length ? '参考视频 · 其他分辨率' : '参考视频附加费', price.creditsPerReferenceVideoSecond, '秒'));
    }
  }
  return rates;
}

function publishedRates(model: PublicModel, modality: Modality): Rate[] {
  try {
    const profile = validatePricingProfile(modality, model.pricing, 'published');
    if (profile.billingType !== model.billingType) return [];
    if (modality === 'chat') return chatRates(model.id, profile);
    if (modality === 'image') return imageRates(model, profile);
    return videoRates(model, profile);
  } catch {
    // Do not turn an invalid published profile into a free rate, or break all other models.
    return [];
  }
}

/** Public list prices only. No routes, channel costs, drafts, aliases or membership overrides. */
export async function getPublicPriceList(prisma: PrismaClient) {
  const { models } = await getPublicAiCatalog(prisma);
  return {
    models: models.flatMap<PriceListItem>(model => {
      const { id, displayName, modality } = model;
      if (modality !== 'chat' && modality !== 'image' && modality !== 'video') return [];
      return [{ id, displayName, modality, rates: publishedRates(model, modality) }];
    }),
  };
}
