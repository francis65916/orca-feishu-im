// Image prompt & validation helpers adapted from xmanrui/dsh-im (MIT).
import { t } from './i18n.mjs';

export const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_IMAGE_PROMPT = '请分析这张图片。';

export function imageDownloadLimitMessage(maxBytes) {
  return t('图片超过原图接收上限 {maxMb} MB，请压缩后重试。', {
    maxMb: Math.round((maxBytes / (1024 * 1024)) * 100) / 100,
  });
}

export class ImagePromptError extends Error {
  constructor(code, message, userMessage, options = {}) {
    super(message, options);
    this.name = 'ImagePromptError';
    this.code = code;
    this.userMessage = userMessage;
  }
}

export function detectedImageMediaType(data) {
  if (!data || data.length < 3) return null;
  if (data.length >= 8
    && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
    && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a) {
    return 'image/png';
  }
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg';
  }
  if (data.length >= 6) {
    const signature = data.subarray(0, 6).toString('ascii');
    if (signature === 'GIF87a' || signature === 'GIF89a') return 'image/gif';
  }
  if (data.length >= 12
    && data.subarray(0, 4).toString('ascii') === 'RIFF'
    && data.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

const IMAGE_FILE_EXTENSIONS = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/gif', '.gif'],
  ['image/webp', '.webp'],
]);

export function safeFileName(value, fallback = 'attachment') {
  if (typeof value !== 'string') return fallback;
  const cleaned = value
    .replaceAll('\\', '/')
    .split('/')
    .at(-1)
    ?.replace(/[\u0000-\u001f\u007f<>:"|?*]/gu, '_')
    .trim()
    .slice(0, 180);
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  return cleaned;
}

export function imageStorageName(name, mediaType, index = 0) {
  const ext = IMAGE_FILE_EXTENSIONS.get(mediaType) ?? '.img';
  const cleaned = safeFileName(name, '');
  if (cleaned && /\.(?:png|jpe?g|gif|webp)$/i.test(cleaned)) return cleaned;
  return `${cleaned || `image-${index + 1}`}${ext}`;
}
