/**
 * Safe outbound local file / image path validation and Feishu file_type resolution.
 * Prevents path traversal (`..`), symlink escapes outside allowed roots,
 * sensitive credential/secret leaks, special files, empty files, and Feishu size cap violations.
 */

import { realpath, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, extname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FEISHU_MAX_FILE_BYTES = 30 * 1024 * 1024;
export const FEISHU_MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export const FEISHU_VALID_FILE_TYPES = new Set([
  'opus',
  'mp4',
  'pdf',
  'doc',
  'xls',
  'ppt',
  'stream',
]);

export const FEISHU_FILE_TYPE_BY_EXT = Object.freeze({
  '.opus': 'opus',
  '.mp4': 'mp4',
  '.pdf': 'pdf',
  '.doc': 'doc',
  '.docx': 'doc',
  '.xls': 'xls',
  '.xlsx': 'xls',
  '.ppt': 'ppt',
  '.pptx': 'ppt',
});

export const FEISHU_SUPPORTED_IMAGE_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.ico',
  '.tiff',
  '.tif',
]);

const SENSITIVE_EXACT_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.git',
  '.npmrc',
  '.netrc',
  'bot.json',
  'secrets.json',
]);

const SENSITIVE_PATTERNS = [
  /^\.env(?:\..+)?$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa)(?:[._-].*|\d.*)?$/i,
  /^credentials(?:\.|_|-|$)/i,
  /\.(?:pem|key|p12|pfx|kdbx)$/i,
];

function outboundPathError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function resolveFeishuFileType(fileNameOrPath, explicitType = null) {
  if (typeof explicitType === 'string') {
    const clean = explicitType.trim().toLowerCase();
    if (FEISHU_VALID_FILE_TYPES.has(clean)) return clean;
  }
  const ext = extname(String(fileNameOrPath ?? '')).toLowerCase();
  return FEISHU_FILE_TYPE_BY_EXT[ext] ?? 'stream';
}

export function isFeishuSupportedImageExt(fileNameOrPath) {
  const ext = extname(String(fileNameOrPath ?? '')).toLowerCase();
  return FEISHU_SUPPORTED_IMAGE_EXTS.has(ext);
}

export function defaultAllowedOutboundDirs() {
  const home = homedir();
  return [
    tmpdir(),
    '/tmp',
    join(home, '.gemini', 'antigravity-cli', 'brain'),
    join(home, 'projects'),
    join(home, 'orca', 'workspaces'),
  ];
}

export function isSensitivePathSegment(segment) {
  if (typeof segment !== 'string' || !segment) return false;
  const lower = segment.toLowerCase();
  if (SENSITIVE_EXACT_SEGMENTS.has(lower)) return true;
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(segment));
}

export function hasSensitivePathSegment(filePath) {
  if (typeof filePath !== 'string' || !filePath) return false;
  const normalized = normalize(filePath);
  const parts = normalized.split(/[\\/]+/u).filter(Boolean);
  return parts.some((part) => isSensitivePathSegment(part));
}

export function decodeLocalFileReference(rawPath) {
  if (typeof rawPath !== 'string') return null;
  let trimmed = rawPath.trim();
  if (!trimmed) return null;

  if (/^file:\/\//i.test(trimmed)) {
    try {
      trimmed = fileURLToPath(trimmed);
    } catch {
      return null;
    }
  } else {
    if (trimmed.startsWith('~/')) {
      trimmed = join(homedir(), trimmed.slice(2));
    }
    if (/%[0-9A-Fa-f]{2}/.test(trimmed)) {
      try {
        trimmed = decodeURIComponent(trimmed);
      } catch {
        // keep original when not valid percent-encoding
      }
    }
  }

  return trimmed;
}

async function resolveAllowedRoots(allowedDirs) {
  const candidates = Array.isArray(allowedDirs) && allowedDirs.length > 0
    ? allowedDirs
    : defaultAllowedOutboundDirs();
  const roots = new Set();
  for (const dir of candidates) {
    if (typeof dir !== 'string' || !dir.trim()) continue;
    const expanded = dir.trim().startsWith('~/')
      ? join(homedir(), dir.trim().slice(2))
      : dir.trim();
    const abs = resolve(expanded);
    roots.add(abs);
    const real = await realpath(abs).catch(() => null);
    if (real) roots.add(real);
  }
  return [...roots];
}

function isPathWithinRoot(targetPath, rootPath) {
  const rel = relative(rootPath, targetPath);
  if (!rel) return false;
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) {
    return false;
  }
  return true;
}

/**
 * Validate a local path before reading or uploading to Feishu.
 * Enforces:
 * - Absolute path (with optional `file://` URL decoding and `~/` expansion)
 * - Sensitive path deny-list (checked before and after `realpath`)
 * - Symlink-safe containment inside allowed roots (`realpath`)
 * - Regular file check, non-empty check, and Feishu size limit (30 MiB file / 10 MiB image)
 */
export async function assertSafeOutboundFilePath(
  rawPath,
  { kind = 'file', allowedDirs = null, maxBytes = null } = {},
) {
  const decoded = decodeLocalFileReference(rawPath);
  if (!decoded || !isAbsolute(decoded)) {
    throw outboundPathError('path_not_allowed', '仅允许发送白名单目录内的绝对路径文件。');
  }

  const normalizedInput = resolve(decoded);
  if (hasSensitivePathSegment(decoded) || hasSensitivePathSegment(normalizedInput)) {
    throw outboundPathError('sensitive_path_denied', '已拒绝发送敏感凭据或受保护系统文件。');
  }

  let resolvedRealPath;
  try {
    resolvedRealPath = await realpath(normalizedInput);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      throw outboundPathError('file_not_found', `找不到目标文件：${basename(normalizedInput)}`);
    }
    throw outboundPathError('path_not_allowed', `无法访问目标路径：${error?.message || 'permission denied'}`);
  }

  if (hasSensitivePathSegment(resolvedRealPath)) {
    throw outboundPathError('sensitive_path_denied', '已拒绝发送指向敏感凭据或受保护目录的文件。');
  }

  const roots = await resolveAllowedRoots(allowedDirs);
  if (!roots.some((root) => isPathWithinRoot(resolvedRealPath, root))) {
    throw outboundPathError('path_not_allowed', '目标文件不在允许发送的目录白名单内（已拦截越权路径或软链接逃逸）。');
  }

  let info;
  try {
    info = await stat(resolvedRealPath);
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw outboundPathError('file_not_found', `找不到目标文件：${basename(resolvedRealPath)}`);
    }
    throw outboundPathError('not_regular_file', `无法读取文件属性：${error?.message || 'stat failed'}`);
  }

  if (!info.isFile()) {
    throw outboundPathError('not_regular_file', '目标路径不是普通文件（目录、管道或设备文件不可发送）。');
  }

  if (info.size === 0) {
    throw outboundPathError('file_empty', '飞书不支持发送 0 字节空文件。');
  }

  const effectiveLimit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
    ? Number(maxBytes)
    : (kind === 'image' ? FEISHU_MAX_IMAGE_BYTES : FEISHU_MAX_FILE_BYTES);

  if (info.size > effectiveLimit) {
    const limitMb = Math.round((effectiveLimit / (1024 * 1024)) * 10) / 10;
    const actualMb = Math.round((info.size / (1024 * 1024)) * 10) / 10;
    throw outboundPathError(
      'file_too_large',
      `${kind === 'image' ? '图片' : '文件'}大小 ${actualMb} MiB 超过飞书上限（${limitMb} MiB）。`,
    );
  }

  const fileName = basename(resolvedRealPath);
  const ext = extname(fileName).toLowerCase();

  return {
    realPath: resolvedRealPath,
    fileName,
    bytes: info.size,
    ext,
    fileType: resolveFeishuFileType(fileName),
  };
}
