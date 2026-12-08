// Secret-safe connection diagnostics adapted from xmanrui/dsh-im (MIT).
import { randomUUID } from 'node:crypto';

const SECRET_DENY = /(?:token|secret|password|passwd|authorization|bearer|cookie|cli_[a-z0-9]+)/iu;
const stages = new WeakMap();

const NON_RETRYABLE_ERROR_CODES = new Set([
  'missing_credentials',
  'invalid_credentials',
  'secrets_unavailable',
  'auth_failed',
  'forbidden',
  'abort',
]);

const NON_RETRYABLE_PROVIDER_CODES = new Set([
  '403',
  '514',
  '7100',
  '7101',
  '7102',
  '7104',
  '10003',
  '10004',
  '10014',
  '99991663',
  '99991664',
]);

const NON_RETRYABLE_MESSAGE_PATTERN = /(?:invalid\s+app[_\s]?(?:id|secret)|app[_\s]?(?:id|secret)\s+(?:is\s+)?invalid|invalid\s+credentials|auth[_\s]?failed|forbidden|client\s*assertion|bot not found:)/iu;
const ORCA_NOT_READY_MESSAGE_PATTERN = /(?:graph_not_ready|orca runtime is not ready|not ready)/iu;

function extractProviderErrorCode(error) {
  const direct = error?.providerCode ?? error?.response?.data?.code ?? error?.data?.code;
  if (direct !== undefined && direct !== null && String(direct).trim()) {
    return String(direct).trim();
  }
  const msg = typeof error?.message === 'string' ? error.message : '';
  const match = /\bcode[=:\s]+(\d+)\b/iu.exec(msg);
  return match ? match[1] : null;
}

/**
 * Explicitly classify connection/startup errors into retryable transient failures
 * (e.g. `orca_not_ready` / `graph_not_ready`, network/WS disconnects) versus
 * non-retryable auth/config/abort errors (`missing_credentials`, invalid App ID/Secret,
 * Lark WS auth rejection 403/514, OpenAPI auth codes 10003/10014/99991663/99991664).
 */
export function classifyConnectionError(error) {
  const code = typeof error?.code === 'string' ? error.code.trim().toLowerCase() : '';
  const message = typeof error?.message === 'string' ? error.message : String(error ?? '');

  if (error?.name === 'AbortError' || code === 'abort') {
    return { retryable: false, category: 'aborted', reason: 'aborted' };
  }
  if (NON_RETRYABLE_ERROR_CODES.has(code)) {
    return { retryable: false, category: 'auth_config', reason: code };
  }
  if (error?.retryable === false) {
    return { retryable: false, category: 'auth_config', reason: code || 'non_retryable' };
  }

  const providerCode = extractProviderErrorCode(error);
  if (providerCode && NON_RETRYABLE_PROVIDER_CODES.has(providerCode)) {
    return { retryable: false, category: 'auth_config', reason: `lark_auth_${providerCode}` };
  }

  if (NON_RETRYABLE_MESSAGE_PATTERN.test(message)) {
    return { retryable: false, category: 'auth_config', reason: code || 'auth_rejected' };
  }

  if (code === 'orca_not_ready' || ORCA_NOT_READY_MESSAGE_PATTERN.test(message)) {
    const reason = /graph_not_ready/iu.test(message) ? 'graph_not_ready' : (code || 'orca_not_ready');
    return { retryable: true, category: 'orca_not_ready', reason };
  }

  return { retryable: true, category: 'transient', reason: code || 'transient_error' };
}

export async function atConnectionStage(stage, operation, resource) {
  try {
    return await operation();
  } catch (error) {
    throw connectionStageError(error, stage, resource);
  }
}

export function connectionStageError(cause, stage, resource, details = {}) {
  const error = cause && typeof cause === 'object' ? cause : new Error(String(cause ?? 'Operation failed'));
  if (!stages.has(error)) {
    stages.set(error, { ...details, stage, resource });
  }
  return error;
}

export function redactErrorMessage(value, fallback = 'Operation failed.') {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (!cleaned) return fallback;
  if (SECRET_DENY.test(cleaned)) return fallback;
  return cleaned.length > 240 ? `${cleaned.slice(0, 239)}…` : cleaned;
}

export function createConnectionDiagnostics({ channel = 'feishu', logger = console } = {}) {
  let latest = null;
  return {
    report(error, context = {}) {
      const stageMeta = error && typeof error === 'object' ? stages.get(error) : undefined;
      const referenceId = `IM-CONN-${randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase()}`;
      const details = {
        channel,
        referenceId,
        occurredAt: new Date().toISOString(),
        ...(context.operation ? { operation: context.operation } : {}),
        ...(context.stage || stageMeta?.stage ? { stage: context.stage ?? stageMeta?.stage } : {}),
        ...(context.botId ? { botId: context.botId } : {}),
        ...(error?.code ? { reason: String(error.code) } : {}),
        ...(error?.providerCode !== undefined ? { providerCode: String(error.providerCode) } : {}),
        ...(error?.status || error?.response?.status
          ? { httpStatus: Number(error.status ?? error.response?.status) }
          : {}),
      };
      const base = context.publicError ?? {
        code: typeof error?.code === 'string' && error.code ? error.code : 'connection_failed',
        message: redactErrorMessage(error?.message, 'Feishu connection failed.'),
      };
      const publicError = {
        code: base.code ?? 'connection_failed',
        message: base.message ?? 'Feishu connection failed.',
        details,
      };
      latest = { referenceId, publicError, details };
      logger?.warn?.(`[orca-feishu-im] ${referenceId} ${details.operation ?? 'operation'}: ${publicError.code}`);
      return latest;
    },
    last() {
      return latest;
    },
    clear() {
      latest = null;
    },
  };
}
