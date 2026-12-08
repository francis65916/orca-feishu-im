/**
 * Unified secret redaction for logs, diagnostics, and third-party SDK loggers
 * (Lark Client / WSClient). Preserves non-secret identifiers such as botId,
 * chatId (`oc_...`), messageId (`om_...`), openId (`ou_...`), and appId (`cli_...`)
 * unless explicitly registered as a dynamic secret.
 */

const REDACTED = '[REDACTED]';
const MAX_KNOWN_SECRETS = 128;
const knownSecretRefCounts = new Map();

const SECRET_KEYS = [
  'tenant_access_token',
  'app_access_token',
  'user_access_token',
  'refresh_token',
  'access_token',
  'client_secret',
  'clientSecret',
  'app_secret',
  'appSecret',
  'access_key',
  'accessKey',
  'device_id',
  'deviceId',
  'ticket',
  'token',
  'secret',
  'password',
  'passwd',
  'cookie',
].join('|');

// Query string parameters: ?ticket=xxx&access_key=yyy
const QUERY_PARAM_RE = new RegExp(
  `([?&](?:${SECRET_KEYS})=)(\\[REDACTED\\]|[^&\\s"'<>]+)`,
  'giu',
);

// Authorization headers: Authorization: Bearer xxx / {"Authorization": "Basic yyy"} / authorization=Basic yyy
const AUTH_HEADER_RE = /(["']?\bauthorization["']?\s*[:=]\s*["']?(?:bearer|basic)\s+)(\[REDACTED\]|[^\s"',;}\]]+)/giu;

// Standalone Bearer token: Bearer eyJ...
const BEARER_RE = /\b(bearer\s+)(\[REDACTED\]|[A-Za-z0-9._~+/=-]{8,})/giu;

// JSON / key=value / key: value pairs for secret keys
const KEY_VALUE_RE = new RegExp(
  `(["']?\\b(?:${SECRET_KEYS})["']?\\s*[:=]\\s*["']?)(\\[REDACTED\\]|[^"',\\s}&;\\]\\r\\n]+)`,
  'giu',
);

// Lark tenant/app/user token formats (e.g. `t-g104...`, `t-<16+ hex>`, `u-<20+ alnum>`, `a-<20+ alnum>`)
const LARK_TENANT_TOKEN_RE = /\bt-(?:g[0-9a-zA-Z._-]{8,}|[0-9a-fA-F]{16,})\b/gu;
const LARK_SCOPED_TOKEN_RE = /\b[ua]-[0-9a-zA-Z._-]{20,}\b/gu;

export function registerKnownSecret(secret) {
  if (typeof secret !== 'string') return;
  const trimmed = secret.trim();
  if (trimmed.length < 6) return;
  const prev = knownSecretRefCounts.get(trimmed) ?? 0;
  if (prev === 0 && knownSecretRefCounts.size >= MAX_KNOWN_SECRETS) {
    const oldest = knownSecretRefCounts.keys().next().value;
    knownSecretRefCounts.delete(oldest);
  }
  knownSecretRefCounts.set(trimmed, prev + 1);
}

export function unregisterKnownSecret(secret) {
  if (typeof secret !== 'string') return;
  const trimmed = secret.trim();
  const prev = knownSecretRefCounts.get(trimmed);
  if (!prev) return;
  if (prev <= 1) knownSecretRefCounts.delete(trimmed);
  else knownSecretRefCounts.set(trimmed, prev - 1);
}

export function redactSecrets(input, extraSecrets = []) {
  let out = typeof input === 'string' ? input : String(input ?? '');
  if (!out) return out;

  // 1. Dynamic registered + per-call literal secrets (function replacer avoids `$` expansion)
  const literals = new Set();
  for (const s of knownSecretRefCounts.keys()) {
    if (typeof s === 'string' && s.length >= 6) literals.add(s);
  }
  if (Array.isArray(extraSecrets)) {
    for (const s of extraSecrets) {
      if (typeof s === 'string' && s.trim().length >= 6) literals.add(s.trim());
    }
  }
  const sortedLiterals = [...literals].sort((a, b) => b.length - a.length);
  for (const secret of sortedLiterals) {
    if (out.includes(secret)) {
      out = out.replaceAll(secret, () => REDACTED);
    }
  }

  // 2. Structured URL query params, auth headers, key-value fields, and Lark token prefixes
  out = out.replace(QUERY_PARAM_RE, (_m, prefix) => `${prefix}${REDACTED}`);
  out = out.replace(AUTH_HEADER_RE, (_m, prefix) => `${prefix}${REDACTED}`);
  out = out.replace(BEARER_RE, (_m, prefix) => `${prefix}${REDACTED}`);
  out = out.replace(KEY_VALUE_RE, (_m, prefix, val) => {
    if (val === REDACTED || val === 'null' || val === 'undefined' || val === 'false' || val === 'true') {
      return `${prefix}${val}`;
    }
    return `${prefix}${REDACTED}`;
  });
  out = out.replace(LARK_TENANT_TOKEN_RE, () => REDACTED);
  out = out.replace(LARK_SCOPED_TOKEN_RE, () => REDACTED);

  return out;
}

export function safeFormatLogArg(item, extraSecrets = []) {
  let raw;
  if (typeof item === 'string') {
    raw = item;
  } else if (item instanceof Error) {
    raw = item.message || String(item);
  } else if (item === null || item === undefined) {
    raw = String(item);
  } else {
    try {
      const seen = new WeakSet();
      raw = JSON.stringify(item, (_key, value) => {
        if (value && typeof value === 'object') {
          if (seen.has(value)) return '[Circular]';
          seen.add(value);
        }
        return value;
      });
    } catch {
      raw = String(item);
    }
  }
  return redactSecrets(raw, extraSecrets);
}

export function formatRedactedLogArgs(args, extraSecrets = []) {
  const flat = args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
  return flat.map((item) => safeFormatLogArg(item, extraSecrets)).join(' ');
}

/**
 * Adapter conforming to `@larksuiteoapi/node-sdk`'s Logger interface
 * (`error`, `warn`, `info`, `debug`, `trace`). `LoggerProxy` invokes each
 * method with a single array argument `msg`, which we flatten and redact.
 */
export function createLarkSdkLogger(baseLogger = console, { getExtraSecrets = null, prefix = '[lark-sdk]' } = {}) {
  const resolveSecrets = () => {
    if (typeof getExtraSecrets !== 'function') return [];
    try {
      const val = getExtraSecrets();
      return Array.isArray(val) ? val : [];
    } catch {
      return [];
    }
  };

  const forward = (level, args) => {
    const text = formatRedactedLogArgs(args, resolveSecrets());
    const target = baseLogger?.[level] ?? baseLogger?.debug ?? baseLogger?.info;
    if (typeof target === 'function') {
      target.call(baseLogger, `${prefix} ${text}`);
    }
  };

  return {
    error: (...args) => forward('error', args),
    warn: (...args) => forward('warn', args),
    info: (...args) => forward('info', args),
    debug: (...args) => forward('debug', args),
    trace: (...args) => forward('debug', args),
  };
}
