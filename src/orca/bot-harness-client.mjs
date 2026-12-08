import { execFile as execFileCallback } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants as fsConstants } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFileCallback);

const DEFAULT_CLI_TIMEOUT_MS = 30_000;
const DEFAULT_ASK_TIMEOUT_MS = 300_000;
const DEFAULT_POLL_INTERVAL_MS = 1_500;
const DEFAULT_READ_LIMIT = 100;
const DEFAULT_CHAT_LOOKUP_ATTEMPTS = 20;
const DEFAULT_CHAT_LOOKUP_INTERVAL_MS = 500;
const DEFAULT_UNPROVEN_GRACE_MS = 15_000;
const DEFAULT_PRE_READ_RETRIES = 2;
const DEFAULT_PRE_READ_RETRY_DELAY_MS = 150;
const DEFAULT_SEND_MAX_RETRIES = 2;
const DEFAULT_SEND_RETRY_DELAY_MS = 200;
const DEFAULT_MAX_INLINE_PROMPT_BYTES = 32 * 1024;
const PROMPT_SPILL_DIR = join(tmpdir(), 'orca-feishu-im', 'prompts');
const PROMPT_SPILL_MAX_AGE_MS = 24 * 60 * 60_000;
const MAX_WAIT_SLICE_SECONDS = 300;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const HARD_WAIT_FAILURE_STATUSES = new Set([
  'refused',
  'fenced',
  'not_found',
  'agent_unknown',
  'session_not_found',
]);

const NON_RETRYABLE_SEND_ERROR_CODES = new Set([
  'refused',
  'fenced',
  'not_found',
  'agent_unknown',
  'session_not_found',
  'invalid_argument',
  'retry_not_replayable',
  'auth_failed',
  'forbidden',
  'orca_cli_not_found',
  'validation_error',
  'permission_denied',
]);

const PRE_DISPATCH_RETRYABLE_SEND_CODES = new Set([
  'runtime_unavailable',
  'orca_not_ready',
  'econnrefused',
  'enotfound',
  'eagain',
  'enoent_socket',
]);

const TRANSIENT_SEND_ERROR_CODES = new Set([
  'runtime_unavailable',
  'runtime_timeout',
  'timeout',
  'etimedout',
  'econnreset',
  'econnrefused',
  'epipe',
  'eagain',
  'orca_not_ready',
  'orca_cli_error',
]);

const NON_AUTHORITATIVE_WAIT_STATUSES = new Set([
  'unproven',
  'shared',
]);

const SETTLED_READ_STATES = new Set(['done', 'idle']);
const TERMINAL_TOOL_STATES = new Set(['completed', 'done', 'succeeded', 'failed', 'error', 'cancelled']);
const FAILED_TOOL_STATES = new Set(['failed', 'error']);

export class OrcaCliError extends Error {
  constructor(message, { code = 'orca_cli_error', exitCode = 1, data = null, stderr = '', rpcId = null } = {}) {
    super(message);
    this.name = 'OrcaCliError';
    this.code = code;
    this.exitCode = exitCode;
    this.data = data;
    this.stderr = stderr;
    this.rpcId = rpcId;
  }
}

export function normalizeSessionId(chatId) {
  const raw = String(chatId ?? '').trim();
  if (!raw) throw new TypeError('chatId is required');
  return raw.startsWith('orca_session_id:') ? raw : `orca_session_id:${raw}`;
}

export function stripSessionPrefix(sessionId) {
  const raw = String(sessionId ?? '').trim();
  return raw.startsWith('orca_session_id:') ? raw.slice('orca_session_id:'.length) : raw;
}

export function isNoReplyText(text) {
  return typeof text === 'string' && text.trim() === 'NO_REPLY';
}

function joinPlatformPath(platform, ...parts) {
  const sep = platform === 'win32' ? '\\' : '/';
  return parts
    .filter((p) => typeof p === 'string' && p.length > 0)
    .map((p, idx) => {
      let s = p;
      if (idx > 0) s = s.replace(/^[\\/]+/u, '');
      if (idx < parts.length - 1) s = s.replace(/[\\/]+$/u, '');
      return s;
    })
    .join(sep);
}

/**
 * Pure cross-platform Orca CLI candidate resolver for `darwin`, `linux`, and `win32`.
 * Priority: `ORCA_CLI_COMMAND` / `ORCA_CLI_PATH` -> `PATH` entries -> platform fallbacks.
 */
export function resolveOrcaCliCandidates({
  platform = process.platform,
  env = process.env,
  homeDir = homedir(),
} = {}) {
  const candidates = [];
  const seen = new Set();
  const add = (p) => {
    const trimmed = typeof p === 'string' ? p.trim() : '';
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    candidates.push(trimmed);
  };

  // 1. Explicit env override (`ORCA_CLI_COMMAND` preferred, legacy `ORCA_CLI_PATH` supported)
  const envCmd = env?.ORCA_CLI_COMMAND?.trim() || env?.ORCA_CLI_PATH?.trim();
  if (envCmd) add(envCmd);

  // 2. PATH search (on Linux prefer `orca-ide` over bare `orca` to avoid GNOME screen reader collision)
  const rawPath = env?.PATH || env?.Path || '';
  const pathSep = platform === 'win32' ? ';' : ':';
  const pathDirs = rawPath.split(pathSep).map((d) => d.trim()).filter(Boolean);
  const pathBinNames = platform === 'win32'
    ? ['orca.exe', 'orca.cmd']
    : (platform === 'linux' ? ['orca-ide', 'orca'] : ['orca']);
  for (const binName of pathBinNames) {
    for (const dir of pathDirs) {
      add(joinPlatformPath(platform, dir, binName));
    }
  }

  // 3. Platform-specific fallback locations
  if (platform === 'darwin') {
    add('/opt/homebrew/bin/orca');
    add('/usr/local/bin/orca');
    add('/Applications/Orca.app/Contents/Resources/bin/orca');
  } else if (platform === 'linux') {
    if (homeDir) add(joinPlatformPath('linux', homeDir, '.local', 'bin', 'orca-ide'));
    add('/usr/local/bin/orca-ide');
    add('/usr/bin/orca-ide');
    if (homeDir) add(joinPlatformPath('linux', homeDir, '.local', 'bin', 'orca'));
    add('/usr/local/bin/orca');
    add('/usr/bin/orca');
  } else if (platform === 'win32') {
    const localAppData = env?.LOCALAPPDATA?.trim() || (homeDir ? joinPlatformPath('win32', homeDir, 'AppData', 'Local') : '');
    const programFiles = env?.ProgramFiles?.trim() || env?.PROGRAMFILES?.trim() || 'C:\\Program Files';
    if (localAppData) {
      add(joinPlatformPath('win32', localAppData, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe'));
      add(joinPlatformPath('win32', localAppData, 'Programs', 'Orca', 'resources', 'bin', 'orca.cmd'));
      add(joinPlatformPath('win32', localAppData, 'Orca', 'orca.exe'));
      add(joinPlatformPath('win32', localAppData, 'Orca', 'orca.cmd'));
    }
    if (programFiles) {
      add(joinPlatformPath('win32', programFiles, 'Orca', 'resources', 'bin', 'orca.exe'));
      add(joinPlatformPath('win32', programFiles, 'Orca', 'resources', 'bin', 'orca.cmd'));
      add(joinPlatformPath('win32', programFiles, 'Orca', 'orca.exe'));
    }
  }

  return candidates;
}

function defaultIsExecutable(filePath, platform = process.platform) {
  try {
    accessSync(filePath, platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveDefaultOrcaBin({
  platform = process.platform,
  env = process.env,
  homeDir = homedir(),
  isExecutable = (p) => defaultIsExecutable(p, platform),
} = {}) {
  const envCmd = env?.ORCA_CLI_COMMAND?.trim() || env?.ORCA_CLI_PATH?.trim();
  if (envCmd) return envCmd;

  const candidates = resolveOrcaCliCandidates({ platform, env, homeDir });
  for (const candidate of candidates) {
    if (isExecutable(candidate)) return candidate;
  }
  return platform === 'win32' ? 'orca.exe' : 'orca';
}

function parseJsonPayload(stdout) {
  const trimmed = String(stdout ?? '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Handle cases where a command prints status lines before a JSON object.
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function nonEmptyString(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function entryStableId(entry) {
  if (!entry || typeof entry !== 'object') return null;
  return nonEmptyString(entry.id)
    ?? nonEmptyString(entry.entryId)
    ?? nonEmptyString(entry.messageId)
    ?? nonEmptyString(entry.toolCallId)
    ?? nonEmptyString(entry.callId);
}

function entrySeq(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const raw = entry.seq;
  if (raw === undefined || raw === null || raw === '') return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

function entryTimestampMs(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const raw = entry.timestamp ?? entry.createdAt ?? entry.ts;
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+$/u.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) return num < 1e11 ? num * 1000 : num;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function normalizePromptForMatch(text) {
  return String(text ?? '').replace(/\r\n?/gu, '\n').replace(/\s+/gu, ' ').trim();
}

const SHORTENED_TRAILING_MARKER_RE = /(?:\s*(?:\[(?:truncated|shortened|omitted|…|\.\.\.)[^\]]*\]|<[^>\n]*(?:truncated|shortened|omitted|…|\.\.\.)[^>\n]*>|\.\.\.|…))+$/iu;
const SHORTENED_MIDDLE_MARKER_RE = /\s*(?:<[^>\n]*(?:\.\.\.|…|truncated|shortened|omitted)[^>\n]*>|\[[^\]\n]*(?:\.\.\.|…|truncated|shortened|omitted)[^\]\n]*\]|\.\.\.|…)\s*/iu;

export function matchesSentPrompt(entry, sentPrompt) {
  if (entry?.kind !== 'message' || entry?.role !== 'user' || typeof entry?.text !== 'string') {
    return false;
  }
  const normSent = normalizePromptForMatch(sentPrompt);
  const normEntry = normalizePromptForMatch(entry.text);
  if (!normSent || !normEntry) return false;
  if (normEntry === normSent) return true;

  // Short prompts (e.g. "hi", "继续") require exact normalized match to avoid
  // accidentally matching longer unrelated prompts that start with the same word.
  if (normSent.length < 16) return false;

  // Handle Orca truncating long prompts (trailing ellipsis/markers, middle truncation,
  // or raw prefix truncation when `shortened: true`). Always match ALL available
  // characters before the truncation marker — never cap comparison at 64 chars!
  const strippedTrailing = normEntry.replace(SHORTENED_TRAILING_MARKER_RE, '').trim();
  const hadTrailingMarker = strippedTrailing.length < normEntry.length;

  if (entry.shortened === true) {
    if (hadTrailingMarker && strippedTrailing.length >= 16) {
      if (normSent.startsWith(strippedTrailing)) return true;
    }
    const middleMatch = SHORTENED_MIDDLE_MARKER_RE.exec(normEntry);
    if (middleMatch) {
      const leadingPrefix = normEntry.slice(0, middleMatch.index).trim();
      const trailingSuffix = normEntry.slice(middleMatch.index + middleMatch[0].length).trim();
      if (leadingPrefix.length >= 16 && normSent.startsWith(leadingPrefix)) {
        if (trailingSuffix.length < 8 || normSent.endsWith(trailingSuffix)) {
          return true;
        }
      }
    }
    // Raw prefix truncation without an explicit marker: require >= 64 chars AND match
    // the ENTIRE available `normEntry` prefix so two >16KB prompts sharing a 70-char
    // quoted prefix remain distinguishable!
    const SHORTENED_PREFIX_MIN = 64;
    if (
      !hadTrailingMarker
      && !middleMatch
      && normEntry.length >= SHORTENED_PREFIX_MIN
      && normSent.startsWith(normEntry)
    ) {
      return true;
    }
  }
  if (hadTrailingMarker && strippedTrailing.length >= 24 && normSent.startsWith(strippedTrailing)) {
    return true;
  }
  // Handle Orca wrapping a non-trivial prompt with metadata prefix/suffix
  if (normEntry.includes(normSent)) {
    return true;
  }
  return false;
}

export function extractEntriesSignature(entries) {
  if (!Array.isArray(entries)) return [];
  return entries.map((entry) => {
    const id = entryStableId(entry);
    const seq = entrySeq(entry);
    const prefix = id ? `id:${id}|` : (seq !== null ? `seq:${seq}|` : '');
    if (entry?.kind === 'message') {
      return `${prefix}m:${entry.role ?? ''}:${String(entry.text ?? '')}`;
    }
    if (entry?.kind === 'tool') {
      // Exclude mutable `entry.state` (e.g., running -> completed) so trailing
      // baseline tool transitions never break diffNewEntries overlap matching.
      return `${prefix}t:${entry.name ?? ''}`;
    }
    return `${prefix}o:${JSON.stringify(entry ?? null)}`;
  });
}

/**
 * Diff new entries against a persisted array of tail signatures (used by
 * background Session Watcher & Deferred Delivery across worker restarts).
 *
 * - Containment & suffix-prefix overlap return only entries strictly after the watermark.
 * - When `sentPrompt` is provided (deferred delivery), falls back to backwards user-prompt
 *   anchoring (never matching pre-turn leftovers).
 * - When `sentPrompt` is omitted and overlap is lost (e.g. context compaction during
 *   background watch), returns `{ entries: [], matched: false, mode: 'compacted' }` so
 *   historical messages are NEVER blindly replayed.
 */
export function diffEntriesFromSignatures(tailSignatures, currentEntries, { sentPrompt = '', turnStartedAt = null } = {}) {
  if (!Array.isArray(currentEntries) || currentEntries.length === 0) {
    return { entries: [], matched: false, mode: 'empty_current' };
  }
  const base = Array.isArray(tailSignatures) ? tailSignatures.filter((s) => typeof s === 'string') : [];
  const normSent = normalizePromptForMatch(sentPrompt);
  if (base.length === 0 && !normSent) {
    return { entries: [], matched: false, mode: 'empty_watermark' };
  }
  const curr = extractEntriesSignature(currentEntries);

  // 1. Full containment match
  if (base.length > 0 && curr.length >= base.length) {
    const maxStart = curr.length - base.length;
    for (let start = 0; start <= maxStart; start += 1) {
      let matched = true;
      for (let i = 0; i < base.length; i += 1) {
        if (curr[start + i] !== base[i]) {
          matched = false;
          break;
        }
      }
      if (matched) {
        return {
          entries: currentEntries.slice(start + base.length),
          matched: true,
          mode: 'containment',
          overlap: base.length,
        };
      }
    }
  }

  // 2. Suffix-prefix overlap
  const maxOverlap = Math.min(base.length, curr.length);
  for (let overlap = maxOverlap; overlap >= 1; overlap -= 1) {
    let matched = true;
    for (let i = 0; i < overlap; i += 1) {
      if (base[base.length - overlap + i] !== curr[i]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return {
        entries: currentEntries.slice(overlap),
        matched: true,
        mode: 'overlap',
        overlap,
      };
    }
  }

  // 3. Deferred delivery only: anchor strictly after the sent user prompt
  if (normSent) {
    const turnStartMs = Number.isFinite(Number(turnStartedAt)) ? Number(turnStartedAt) : null;
    for (let i = currentEntries.length - 1; i >= 0; i -= 1) {
      const entry = currentEntries[i];
      if (!matchesSentPrompt(entry, normSent)) continue;
      const ts = entryTimestampMs(entry);
      if (ts !== null && turnStartMs !== null && ts < turnStartMs - 5_000) continue;
      if (base.length > 0 && isSuffixMatch(base, curr.slice(i))) continue;
      return {
        entries: currentEntries.slice(i + 1),
        matched: true,
        mode: 'user_anchor',
      };
    }
    return { entries: [], matched: false, mode: 'unmatched' };
  }

  // 4. Background watch compaction / zero overlap: NEVER dump history!
  return { entries: [], matched: false, mode: 'compacted' };
}

function isSuffixMatch(baseSig, tailSig) {
  if (tailSig.length === 0 || tailSig.length > baseSig.length) return false;
  const offset = baseSig.length - tailSig.length;
  for (let i = 0; i < tailSig.length; i += 1) {
    if (baseSig[offset + i] !== tailSig[i]) return false;
  }
  return true;
}

function entriesMatchAt(prevEntry, currEntry, prevSig, currSig, { allowAssistantGrowth = false } = {}) {
  if (prevSig === currSig) return true;
  if (
    allowAssistantGrowth
    && prevEntry?.kind === 'message'
    && prevEntry?.role === 'assistant'
    && currEntry?.kind === 'message'
    && currEntry?.role === 'assistant'
    && typeof prevEntry.text === 'string'
    && typeof currEntry.text === 'string'
    && prevEntry.text.trim()
    && currEntry.text.startsWith(prevEntry.text)
  ) {
    return true;
  }
  return false;
}

function isPrefixExtension(prevEntries, currEntries, { allowTrailingAssistantGrowth = false } = {}) {
  if (prevEntries.length === 0) return true;
  if (currEntries.length < prevEntries.length) return false;
  const prevSig = extractEntriesSignature(prevEntries);
  const currSig = extractEntriesSignature(currEntries);
  for (let i = 0; i < prevEntries.length; i += 1) {
    const allowGrowth = allowTrailingAssistantGrowth && i === prevEntries.length - 1;
    if (!entriesMatchAt(prevEntries[i], currEntries[i], prevSig[i], currSig[i], { allowAssistantGrowth: allowGrowth })) {
      return false;
    }
  }
  return true;
}

function findSuffixPrefixOverlap(prevEntries, currEntries, { allowTrailingAssistantGrowth = false } = {}) {
  const prevSig = extractEntriesSignature(prevEntries);
  const currSig = extractEntriesSignature(currEntries);
  const maxOverlap = Math.min(prevSig.length, currSig.length);
  for (let overlap = maxOverlap; overlap >= 1; overlap -= 1) {
    let matched = true;
    for (let i = 0; i < overlap; i += 1) {
      const pIdx = prevSig.length - overlap + i;
      const allowGrowth = allowTrailingAssistantGrowth && i === overlap - 1;
      if (!entriesMatchAt(prevEntries[pIdx], currEntries[i], prevSig[pIdx], currSig[i], { allowAssistantGrowth: allowGrowth })) {
        matched = false;
        break;
      }
    }
    if (matched) return overlap;
  }
  return 0;
}

/**
 * Detailed diff returning `{ entries, matched, mode }`.
 * Never blindly returns full `currentEntries` when baseline overlap is lost
 * (e.g. context compaction or >100-entry window slide): falls back strictly to
 * searching backwards for this turn's `user` prompt anchor and returns `[]`
 * if neither overlap nor a valid user anchor is present.
 */
function diffNewEntriesDetailed(baselineEntries, currentEntries, { sentPrompt = '', turnStartedAt = null } = {}) {
  if (!Array.isArray(currentEntries) || currentEntries.length === 0) {
    return { entries: [], matched: false, mode: 'empty_current' };
  }
  if (!Array.isArray(baselineEntries) || baselineEntries.length === 0) {
    return { entries: currentEntries, matched: true, mode: 'empty_baseline' };
  }

  // 0a. Monotonic numeric `seq` cursor when present on both baseline and current entries
  const baseSeqs = baselineEntries.map(entrySeq).filter((s) => s !== null);
  const currHasSeq = currentEntries.some((e) => entrySeq(e) !== null);
  const maxBaseSeq = baseSeqs.length > 0 ? Math.max(...baseSeqs) : null;
  if (maxBaseSeq !== null && baseSeqs.length === baselineEntries.length && currHasSeq) {
    return {
      entries: currentEntries.filter((e) => {
        const seq = entrySeq(e);
        return seq !== null && seq > maxBaseSeq;
      }),
      matched: true,
      mode: 'seq',
    };
  }

  // 0b. Stable entry ID anchor when present
  const baseIdSet = new Set();
  for (const e of baselineEntries) {
    const id = entryStableId(e);
    if (id) baseIdSet.add(id);
  }
  if (baseIdSet.size > 0) {
    const currIdLastIndex = new Map();
    for (let i = 0; i < currentEntries.length; i += 1) {
      const id = entryStableId(currentEntries[i]);
      if (id) currIdLastIndex.set(id, i);
    }
    if (currIdLastIndex.size > 0) {
      for (let i = baselineEntries.length - 1; i >= 0; i -= 1) {
        const id = entryStableId(baselineEntries[i]);
        if (id && currIdLastIndex.has(id)) {
          return {
            entries: currentEntries.slice(currIdLastIndex.get(id) + 1),
            matched: true,
            mode: 'id',
          };
        }
      }
    }
  }

  const base = extractEntriesSignature(baselineEntries);
  const curr = extractEntriesSignature(currentEntries);

  // 1. If `base` appears contiguously inside `curr`, everything after the
  //    earliest full match is new (handles curr.length >= base.length safely).
  if (curr.length >= base.length) {
    const maxStart = curr.length - base.length;
    for (let start = 0; start <= maxStart; start += 1) {
      let matched = true;
      for (let i = 0; i < base.length; i += 1) {
        if (curr[start + i] !== base[i]) {
          matched = false;
          break;
        }
      }
      if (matched) {
        return {
          entries: currentEntries.slice(start + base.length),
          matched: true,
          mode: 'containment',
          overlap: base.length,
        };
      }
    }
  }

  // 2. Sliding-window suffix-prefix overlap when oldest entries fell off curr.
  const overlap = findSuffixPrefixOverlap(baselineEntries, currentEntries);
  if (overlap > 0) {
    return {
      entries: currentEntries.slice(overlap),
      matched: true,
      mode: 'overlap',
      overlap,
    };
  }

  // 3. No overlap (compaction or >100-entry slide): locate THIS turn's `user`
  //    prompt searching backwards from the tail, and return ONLY entries strictly
  //    after that anchor. Never dump full `currentEntries`!
  const normSent = normalizePromptForMatch(sentPrompt);
  if (!normSent) {
    return { entries: [], matched: false, mode: 'unmatched' };
  }

  const baseTimestamps = baselineEntries.map(entryTimestampMs).filter((t) => t !== null);
  const maxBaseTs = baseTimestamps.length > 0 ? Math.max(...baseTimestamps) : null;
  const turnStartMs = Number.isFinite(Number(turnStartedAt)) ? Number(turnStartedAt) : null;

  for (let i = currentEntries.length - 1; i >= 0; i -= 1) {
    const entry = currentEntries[i];
    if (!matchesSentPrompt(entry, normSent)) continue;

    // Guard against matching an older pre-turn snapshot of an identical prompt
    const id = entryStableId(entry);
    if (id && baseIdSet.has(id)) continue;
    const seq = entrySeq(entry);
    if (seq !== null && maxBaseSeq !== null && seq <= maxBaseSeq) continue;
    const ts = entryTimestampMs(entry);
    if (ts !== null) {
      if (maxBaseTs !== null && ts <= maxBaseTs) continue;
      if (turnStartMs !== null && ts < turnStartMs - 5_000) continue;
    }

    // Structural guard when entries lack id/seq/timestamp: if `curr[i..end]` is
    // identical to the tail of `baselineEntries`, this is a pre-turn leftover
    // surviving compaction rather than the newly sent turn.
    if (isSuffixMatch(base, curr.slice(i))) {
      continue;
    }

    return {
      entries: currentEntries.slice(i + 1),
      matched: true,
      mode: 'user_anchor',
    };
  }

  return { entries: [], matched: false, mode: 'unmatched' };
}

/**
 * Find entries added after `baselineEntries`.
 * Handles stable IDs/seq, full-baseline containment, sliding-window suffix-prefix
 * overlap, and safe backwards `user` prompt anchoring on compaction/window overflow.
 */
export function diffNewEntries(baselineEntries, currentEntries, options = {}) {
  return diffNewEntriesDetailed(baselineEntries, currentEntries, options).entries;
}

/**
 * Collect all non-empty assistant text segments emitted after the turn boundary,
 * filtering out standalone `NO_REPLY` sentinels, deduplicating progressive revisions
 * of the same message, and joining distinct segments with `\n\n`.
 */
export function extractLatestAssistantText(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return '';
  const segments = [];
  let sawNoReply = false;
  let lastSegmentEntryIdx = -1;

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry?.kind !== 'message' || entry?.role !== 'assistant' || typeof entry?.text !== 'string') {
      continue;
    }
    const trimmed = entry.text.trim();
    if (!trimmed) continue;
    if (isNoReplyText(trimmed)) {
      sawNoReply = true;
      continue;
    }

    const id = entryStableId(entry);
    if (id) {
      const existingIdx = segments.findIndex((seg) => seg.id === id);
      if (existingIdx >= 0) {
        segments[existingIdx].text = entry.text;
        lastSegmentEntryIdx = i;
        continue;
      }
    }

    const prev = segments.at(-1);
    if (prev) {
      let hasInterveningNonAssistant = false;
      for (let j = lastSegmentEntryIdx + 1; j < i; j += 1) {
        const mid = entries[j];
        if (mid?.kind !== 'message' || mid?.role !== 'assistant') {
          hasInterveningNonAssistant = true;
          break;
        }
      }
      const prevTrimmed = prev.text.trim();
      if (!hasInterveningNonAssistant && (trimmed === prevTrimmed || trimmed.startsWith(prevTrimmed))) {
        prev.text = entry.text;
        lastSegmentEntryIdx = i;
        continue;
      }
    }

    segments.push({ id, text: entry.text });
    lastSegmentEntryIdx = i;
  }

  if (segments.length === 0) {
    return sawNoReply ? 'NO_REPLY' : '';
  }
  if (segments.length === 1) {
    return segments[0].text;
  }
  return segments.map((s) => s.text.trim()).join('\n\n');
}

function formatStructuredField(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Extract cumulative reasoning/thinking text when Orca `agent read --json`
 * entries expose `reasoning` or `thinking` fields or dedicated entries.
 */
export function extractReasoningText(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return '';
  const segments = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    let candidate = '';
    if (entry.kind === 'reasoning' || entry.kind === 'thinking') {
      candidate = typeof entry.text === 'string'
        ? entry.text
        : (typeof entry.content === 'string' ? entry.content : (typeof entry.thinking === 'string' ? entry.thinking : ''));
    } else if (entry.kind === 'message' && (entry.role === 'reasoning' || entry.role === 'thinking')) {
      candidate = typeof entry.text === 'string' ? entry.text : '';
    } else if (typeof entry.thinking === 'string' && entry.thinking.trim()) {
      candidate = entry.thinking;
    } else if (typeof entry.reasoning === 'string' && entry.reasoning.trim()) {
      candidate = entry.reasoning;
    }
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    const prev = segments.at(-1);
    if (prev && (trimmed === prev || trimmed.startsWith(prev))) {
      segments[segments.length - 1] = trimmed;
    } else {
      segments.push(trimmed);
    }
  }
  return segments.join('\n\n');
}

export function extractToolEvents(entries, { offset = 0 } = {}) {
  if (!Array.isArray(entries)) return [];
  const baseOffset = Math.max(0, Number(offset) || 0);
  return entries
    .filter((entry) => entry?.kind === 'tool')
    .map((entry, idx) => {
      const explicitId = nonEmptyString(entry?.toolCallId)
        ?? nonEmptyString(entry?.callId)
        ?? nonEmptyString(entry?.id)
        ?? nonEmptyString(entry?.entryId);
      const name = String(entry?.name ?? 'tool');
      const rawArgs = entry?.arguments ?? entry?.args ?? entry?.input;
      const rawOutput = entry?.output ?? entry?.result ?? entry?.toolResult;
      const rawError = entry?.error ?? entry?.errorMessage;
      const errorCode = nonEmptyString(entry?.errorCode);
      return {
        callId: explicitId ?? `tool-${baseOffset + idx}-${name}`,
        name,
        state: String(entry?.state ?? 'completed'),
        arguments: formatStructuredField(rawArgs),
        output: formatStructuredField(rawOutput),
        error: formatStructuredField(rawError),
        ...(errorCode ? { errorCode } : {}),
      };
    });
}

function parseDecisionList(rawDecisions) {
  if (!Array.isArray(rawDecisions)) return [];
  return rawDecisions
    .filter((d) => d && typeof d.question === 'string' && d.question.trim())
    .map((d) => {
      // Support boolean reply.recommended as well as 0-based numeric recommended index
      const recommendedIdx = Number.isInteger(d.recommended) && d.recommended >= 0 ? d.recommended : -1;
      const rawReplies = Array.isArray(d.replies) ? d.replies : (Array.isArray(d.options) ? d.options : []);
      const options = rawReplies
        .filter((o) => o && typeof o.label === 'string' && o.label.trim())
        .map((o, idx) => ({
          label: o.label.trim(),
          detail: typeof o.detail === 'string' ? o.detail.trim() : '',
          recommended: Boolean(o.recommended) || idx === recommendedIdx,
        }));
      return {
        prompt: d.question.trim(),
        options,
        multi: d.multi === true,
      };
    });
}

function parseAskQuestionsList(rawQuestions) {
  if (!Array.isArray(rawQuestions)) return [];
  return rawQuestions
    .filter((q) => q && typeof q.prompt === 'string' && q.prompt.trim())
    .map((q) => {
      // Orca `events[].data.ask.questions[].recommended` is 0-based.
      const recommendedIdx = Number.isInteger(q.recommended) && q.recommended >= 0 ? q.recommended : -1;
      const options = Array.isArray(q.options)
        ? q.options
          .filter((o) => o && typeof o.label === 'string' && o.label.trim())
          .map((o, idx) => ({
            label: o.label.trim(),
            detail: typeof o.detail === 'string' ? o.detail.trim() : '',
            recommended: Boolean(o.recommended) || idx === recommendedIdx,
          }))
        : [];
      return {
        prompt: q.prompt.trim(),
        options,
        multi: q.multi === true,
      };
    });
}

export function normalizeQuestionPayload(item, events = []) {
  // Primary schema (Orca 1.4.288+):
  //   item.question = { eventId, text, gist, decisions: [{ question, replies: [{ label, detail?, recommended? }], multi? }] }
  // Fallback schema:
  //   events[].data.ask = { context, questions: [{ prompt, options: [{ label, detail? }], recommended: 0, multi? }] }
  let eventId = null;
  let context = '';
  let fallbackText = '';
  let questions = [];

  if (item?.question && typeof item.question === 'object') {
    const qObj = item.question;
    if (typeof qObj.eventId === 'string' && qObj.eventId.trim()) {
      eventId = qObj.eventId.trim();
    }
    if (typeof qObj.gist === 'string' && qObj.gist.trim()) {
      context = qObj.gist.trim();
    } else if (typeof qObj.context === 'string' && qObj.context.trim()) {
      context = qObj.context.trim();
    }
    if (typeof qObj.text === 'string' && qObj.text.trim()) {
      fallbackText = qObj.text.trim();
    }
    const fromDecisions = parseDecisionList(qObj.decisions);
    const fromQuestions = fromDecisions.length === 0 ? parseAskQuestionsList(qObj.questions) : [];
    questions = fromDecisions.length > 0 ? fromDecisions : fromQuestions;
  }

  // Fallback to newest event containing data.ask when item.question has no structured questions
  if (questions.length === 0 && Array.isArray(events)) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      if (ev?.data?.ask && typeof ev.data.ask === 'object') {
        const ask = ev.data.ask;
        if (!eventId && typeof ev.id === 'string' && ev.id.trim()) {
          eventId = ev.id.trim();
        }
        if (!context && typeof ask.context === 'string' && ask.context.trim()) {
          context = ask.context.trim();
        }
        if (!fallbackText && typeof ev.data.text === 'string' && ev.data.text.trim()) {
          fallbackText = ev.data.text.trim();
        }
        const fromAskDecisions = parseDecisionList(ask.decisions);
        const fromAskQuestions = fromAskDecisions.length === 0 ? parseAskQuestionsList(ask.questions) : [];
        questions = fromAskDecisions.length > 0 ? fromAskDecisions : fromAskQuestions;
        break;
      }
    }
  }

  return {
    itemNumber: item.number,
    itemUid: item.uid ?? String(item.number),
    title: item.title ?? `Item #${item.number}`,
    status: item.status ?? 'needs_you',
    botName: item.owner?.name ?? null,
    chatId: item.chat?.id ?? null,
    eventId: eventId ?? item.lastEventId ?? `v${item.version ?? 0}`,
    version: item.version ?? 0,
    context,
    fallbackText,
    questions,
  };
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Layer 1 Adapter: bridges Feishu controllers and bridges to Orca Bots exclusively
 * via `orca` CLI (`execFile`, `--environment local --json`).
 */
export class OrcaBotHarnessClient {
  #orcaBin;
  #environment;
  #execRunner;
  #logger;
  #defaultPollIntervalMs;
  #readLimit;
  #chatLookupAttempts;
  #chatLookupIntervalMs;
  #unprovenGraceMs;
  #preReadRetries;
  #preReadRetryDelayMs;
  #sendMaxRetries;
  #sendRetryDelayMs;
  #maxInlinePromptBytes;
  #promptSpillDir;
  #statusWakeListeners = new Set();
  #agentStatusListeners = new Set();
  #chatLocks = new Map();

  constructor({
    orcaBin,
    environment = 'local',
    execRunner,
    logger = console,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    readLimit = DEFAULT_READ_LIMIT,
    chatLookupAttempts = DEFAULT_CHAT_LOOKUP_ATTEMPTS,
    chatLookupIntervalMs = DEFAULT_CHAT_LOOKUP_INTERVAL_MS,
    unprovenGraceMs = DEFAULT_UNPROVEN_GRACE_MS,
    preReadRetries = DEFAULT_PRE_READ_RETRIES,
    preReadRetryDelayMs = DEFAULT_PRE_READ_RETRY_DELAY_MS,
    sendMaxRetries = DEFAULT_SEND_MAX_RETRIES,
    sendRetryDelayMs = DEFAULT_SEND_RETRY_DELAY_MS,
    maxInlinePromptBytes = DEFAULT_MAX_INLINE_PROMPT_BYTES,
    promptSpillDir = PROMPT_SPILL_DIR,
  } = {}) {
    this.#orcaBin = orcaBin || resolveDefaultOrcaBin();
    this.#environment = environment;
    this.#execRunner = typeof execRunner === 'function' ? execRunner : null;
    this.#logger = logger;
    this.#defaultPollIntervalMs = Math.max(500, Number(pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS);
    this.#readLimit = Math.max(10, Math.min(100, Math.round(Number(readLimit) || DEFAULT_READ_LIMIT)));
    this.#chatLookupAttempts = Math.max(1, Math.round(Number(chatLookupAttempts) || DEFAULT_CHAT_LOOKUP_ATTEMPTS));
    this.#chatLookupIntervalMs = Math.max(10, Math.round(Number(chatLookupIntervalMs) || DEFAULT_CHAT_LOOKUP_INTERVAL_MS));
    this.#unprovenGraceMs = Math.max(50, Math.round(Number(unprovenGraceMs) || DEFAULT_UNPROVEN_GRACE_MS));
    this.#preReadRetries = Math.max(0, Math.round(Number(preReadRetries ?? DEFAULT_PRE_READ_RETRIES)));
    this.#preReadRetryDelayMs = Math.max(10, Math.round(Number(preReadRetryDelayMs ?? DEFAULT_PRE_READ_RETRY_DELAY_MS)));
    this.#sendMaxRetries = Math.max(0, Math.round(Number(sendMaxRetries ?? DEFAULT_SEND_MAX_RETRIES)));
    this.#sendRetryDelayMs = Math.max(0, Math.round(Number(sendRetryDelayMs ?? DEFAULT_SEND_RETRY_DELAY_MS)));
    this.#maxInlinePromptBytes = Math.max(1_024, Math.round(Number(maxInlinePromptBytes ?? DEFAULT_MAX_INLINE_PROMPT_BYTES)));
    this.#promptSpillDir = typeof promptSpillDir === 'string' && promptSpillDir.trim()
      ? promptSpillDir.trim()
      : PROMPT_SPILL_DIR;
  }

  supportsSessionFork() {
    return false;
  }

  supportsModelSwitch() {
    return false;
  }

  supportsCompact() {
    return false;
  }

  unsupportedFeatureMessage(feature) {
    const messages = {
      model: 'Orca Bot 的模型由 Orca Bot 配置决定，暂不支持在飞书中通过 /model 切换。请在 Orca 桌面端修改 Bot 设置。',
      fork: 'Orca Bot 暂不支持从当前会话分支（/fork）。可使用 /new 开启全新会话，或用 /chats 切换已有会话。',
      compact: 'Orca Bot 的上下文压缩由 Orca 宿主自动管理，暂不支持手动 /compact。',
      preset: 'Orca Bot 不使用 DSH Preset，请使用 /bots 切换不同的 Orca Bot。',
    };
    return messages[feature] ?? `当前 Orca Bot 连接器暂不支持该功能（${feature}）。`;
  }

  /**
   * Subscribe to all incoming `agent.status.changed` events (used by the
   * background Session Watcher to wake promptly when async workers settle).
   */
  onAgentStatusChanged(listener) {
    if (typeof listener !== 'function') return () => {};
    this.#agentStatusListeners.add(listener);
    return () => {
      this.#agentStatusListeners.delete(listener);
    };
  }

  isChatLocked(chatId) {
    if (!chatId) return false;
    return this.#chatLocks.has(stripSessionPrefix(chatId));
  }

  /**
   * Called by the Orca worker when `agent.status.changed` arrives so active
   * polling loops whose session matches wake immediately (avoiding global wake
   * storms from unrelated workspace workers).
   */
  notifyAgentStatusChanged(event) {
    const rawSessionId = typeof event?.sessionId === 'string'
      ? stripSessionPrefix(event.sessionId)
      : (typeof event?.orcaSessionId === 'string'
        ? stripSessionPrefix(event.orcaSessionId)
        : (typeof event?.chatId === 'string' ? stripSessionPrefix(event.chatId) : ''));
    const paneKey = typeof event?.paneKey === 'string' ? event.paneKey.trim() : '';
    const hasFilter = Boolean(rawSessionId || paneKey);

    for (const entry of [...this.#statusWakeListeners]) {
      try {
        const target = entry.getChatId?.();
        if (hasFilter && target) {
          const strippedTarget = stripSessionPrefix(target);
          const matchesSession = Boolean(rawSessionId && rawSessionId === strippedTarget);
          const matchesPane = Boolean(paneKey && paneKey.includes(strippedTarget));
          if (!matchesSession && !matchesPane) continue;
        }
        entry.wake(event);
      } catch {
        // ignore listener failure
      }
    }

    for (const listener of [...this.#agentStatusListeners]) {
      try {
        listener(event);
      } catch {
        // ignore watcher listener failure
      }
    }
  }

  async runCli(args, { timeoutMs = DEFAULT_CLI_TIMEOUT_MS, signal, allowExitCodes = [0] } = {}) {
    const fullArgs = [...args];
    if (this.#environment && !fullArgs.includes('--environment')) {
      fullArgs.push('--environment', this.#environment);
    }
    if (!fullArgs.includes('--json')) {
      fullArgs.push('--json');
    }

    if (this.#execRunner) {
      return this.#execRunner(this.#orcaBin, fullArgs, { timeoutMs, signal, allowExitCodes });
    }

    signal?.throwIfAborted();
    try {
      const { stdout, stderr } = await execFileAsync(this.#orcaBin, fullArgs, {
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        signal,
        env: process.env,
      });
      const parsed = parseJsonPayload(stdout);
      if (parsed && parsed.ok === false) {
        throw new OrcaCliError(
          parsed.error?.message || `Orca CLI command failed: ${args.join(' ')}`,
          {
            code: parsed.error?.code || 'orca_cli_error',
            exitCode: 1,
            data: parsed.error?.data ?? null,
            stderr,
            rpcId: typeof parsed.id === 'string' ? parsed.id : null,
          },
        );
      }
      return { exitCode: 0, json: parsed, stdout, stderr };
    } catch (error) {
      if (error instanceof OrcaCliError) throw error;
      if (signal?.aborted || error?.name === 'AbortError') throw error;

      const exitCode = Number.isInteger(error?.code) ? error.code : 1;
      const errnoCode = typeof error?.code === 'string' && error.code ? error.code : null;
      const stdout = String(error?.stdout ?? '');
      const stderr = String(error?.stderr ?? '');
      const parsed = parseJsonPayload(stdout);

      if (allowExitCodes.includes(exitCode)) {
        return { exitCode, json: parsed, stdout, stderr };
      }

      if (errnoCode === 'ENOENT') {
        throw new OrcaCliError(
          `找不到 Orca CLI 可执行文件（${this.#orcaBin}）。请确认已安装 Orca CLI 或设置 ORCA_CLI_COMMAND / ORCA_CLI_PATH。`,
          { code: 'orca_cli_not_found', exitCode: 127, stderr },
        );
      }

      throw new OrcaCliError(
        parsed?.error?.message || error?.message || `Orca CLI failed (exit ${exitCode})`,
        {
          code: parsed?.error?.code || errnoCode || (error?.killed ? 'timeout' : 'orca_cli_error'),
          exitCode,
          data: parsed?.error?.data ?? null,
          stderr,
          rpcId: typeof parsed?.id === 'string' ? parsed.id : null,
        },
      );
    }
  }

  async ensureRunning({ signal } = {}) {
    const { json } = await this.runCli(['status'], { timeoutMs: 15_000, signal });
    const runtimeState = json?.result?.runtime?.state;
    const reachable = json?.result?.runtime?.reachable;
    if (reachable === false || (runtimeState && runtimeState !== 'ready')) {
      throw new OrcaCliError(`Orca runtime is not ready (${runtimeState || 'unreachable'})`, {
        code: 'orca_not_ready',
        data: json?.result ?? null,
      });
    }
    return {
      ok: true,
      appVersion: json?.result?.runtime?.appVersion ?? null,
      runtimeId: json?.result?.runtime?.runtimeId ?? json?._meta?.runtimeId ?? null,
    };
  }

  async listBots({ signal } = {}) {
    const { json } = await this.runCli(['bot', 'list'], { signal });
    const bots = Array.isArray(json?.result?.bots) ? json.result.bots : [];
    return bots.map((b) => ({
      id: String(b.id ?? ''),
      name: String(b.name ?? ''),
      agent: b.agent ? String(b.agent) : '',
      paused: Boolean(b.paused),
      specialty: b.specialty ? String(b.specialty) : '',
      chats: {
        count: Number(b.chats?.count ?? 0),
        home: Boolean(b.chats?.home),
      },
    })).filter((b) => b.name);
  }

  // Alias matching dsh-im's workspace vocabulary for compatibility
  async listWorkspaces(options = {}) {
    return this.listBots(options);
  }

  async listBotChats(botName, { signal } = {}) {
    const name = String(botName ?? '').trim();
    if (!name) throw new TypeError('botName is required');
    const { json } = await this.runCli(['bot', 'chats', '--bot', name], { signal });
    const chats = Array.isArray(json?.result?.chats) ? json.result.chats : [];
    return chats
      .filter((c) => c && typeof c.id === 'string' && c.id && !c.closed)
      .map((c) => ({
        id: c.id,
        sessionId: normalizeSessionId(c.id),
        title: typeof c.title === 'string' && c.title.trim() ? c.title.trim() : (c.home ? 'Home' : 'Untitled'),
        home: Boolean(c.home),
        closed: Boolean(c.closed),
        lastActivityAt: Number(c.lastActivityAt ?? 0),
        lastAsked: typeof c.lastAsked === 'string' ? c.lastAsked : '',
        lastSaid: typeof c.lastSaid === 'string' ? c.lastSaid : '',
      }))
      .sort((a, b) => {
        if (a.home !== b.home) return a.home ? -1 : 1;
        return b.lastActivityAt - a.lastActivityAt;
      });
  }

  async listWorkspaceSessions(botName, options = {}) {
    return this.listBotChats(botName, options);
  }

  async getHomeChat(botName, { signal } = {}) {
    const chats = await this.listBotChats(botName, { signal });
    return chats.find((c) => c.home) ?? chats[0] ?? null;
  }

  async readSession(chatId, { limit = 20, signal } = {}) {
    const sessionId = normalizeSessionId(chatId);
    const safeLimit = Math.max(1, Math.min(100, Math.round(Number(limit) || 20)));
    const { json } = await this.runCli(
      ['agent', 'read', sessionId, '--limit', String(safeLimit)],
      { signal },
    );
    const result = json?.result ?? {};
    return {
      orcaSessionId: stripSessionPrefix(result.orcaSessionId ?? sessionId),
      kind: result.kind ?? 'chat',
      agent: result.agent ?? null,
      state: result.state ?? 'unknown',
      limited: Boolean(result.limited),
      entries: Array.isArray(result.entries) ? result.entries : [],
    };
  }

  async #spillPromptToTempFile(body) {
    await mkdir(this.#promptSpillDir, { recursive: true, mode: 0o700 });
    await chmod(this.#promptSpillDir, 0o700).catch(() => {});
    // Best-effort prune of expired spill files (>24h)
    void (async () => {
      const now = Date.now();
      const entries = await readdir(this.#promptSpillDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const full = join(this.#promptSpillDir, entry.name);
        const info = await stat(full).catch(() => null);
        if (info && now - info.mtimeMs > PROMPT_SPILL_MAX_AGE_MS) {
          await rm(full, { force: true }).catch(() => {});
        }
      }
    })().catch(() => {});

    const filePath = join(this.#promptSpillDir, `prompt-${Date.now()}-${randomUUID().slice(0, 8)}.txt`);
    await writeFile(filePath, body, { encoding: 'utf8', mode: 0o600 });
    await chmod(filePath, 0o600).catch(() => {});
    const preview = body.slice(0, 400).replace(/\r\n?/gu, '\n').trim();
    const pointerPrompt = [
      `[飞书超长消息已保存到本地文件（${Buffer.byteLength(body, 'utf8')} 字节），请先读取完整内容再回复]`,
      `文件路径：${filePath}`,
      preview ? `内容预览：\n${preview}\n…` : '',
    ].filter(Boolean).join('\n\n');
    return { filePath, pointerPrompt };
  }

  #extractRetryRequestId(error, explicitRetryId = null) {
    const explicit = nonEmptyString(explicitRetryId);
    if (explicit) return explicit;
    const fromData = nonEmptyString(error?.data?.retryRequestId)
      ?? nonEmptyString(error?.data?.requestId)
      ?? nonEmptyString(error?.data?.retry_request)
      ?? nonEmptyString(error?.retryRequestId);
    if (fromData) return fromData;
    const combined = `${error?.message ?? ''}\n${error?.stderr ?? ''}`;
    const match = /--retry-request[=\s]+([A-Za-z0-9._:-]+)/iu.exec(combined);
    if (match?.[1]) return match[1].trim();
    if (
      typeof error?.rpcId === 'string'
      && UUID_RE.test(error.rpcId.trim())
      && error?.data?.effectsApplied !== false
    ) {
      return error.rpcId.trim();
    }
    return null;
  }

  #classifySendError(error, explicitRetryId = null) {
    if (!error) return { retryable: false, retryRequestId: null };
    if (error.name === 'AbortError' || error.retryable === false) {
      return { retryable: false, retryRequestId: null };
    }
    const code = typeof error.code === 'string' ? error.code.trim().toLowerCase() : '';
    if (NON_RETRYABLE_SEND_ERROR_CODES.has(code)) {
      return { retryable: false, retryRequestId: null };
    }
    const msg = typeof error.message === 'string' ? error.message : '';
    const isTransient = TRANSIENT_SEND_ERROR_CODES.has(code)
      || /(?:runtime_unavailable|runtime_timeout|etimedout|econnreset|econnrefused|epipe|timed?\s*out|socket hang up)/iu.test(msg);
    if (!isTransient) {
      return { retryable: false, retryRequestId: null };
    }
    const retryRequestId = this.#extractRetryRequestId(error, explicitRetryId);
    if (retryRequestId) {
      return { retryable: true, retryRequestId };
    }
    // Without a server-issued receipt ID, only retry if the error is proven pre-dispatch
    // (real `orca 1.4.293` refuses unknown UUIDs in `--retry-request` with `retry_not_replayable`).
    if (error?.data?.effectsApplied === false || PRE_DISPATCH_RETRYABLE_SEND_CODES.has(code)) {
      return { retryable: true, retryRequestId: null };
    }
    return { retryable: false, retryRequestId: null };
  }

  async sendToSession(chatId, text, { now = false, retryRequestId, signal } = {}) {
    const sessionId = normalizeSessionId(chatId);
    const body = String(text ?? '');
    if (!body.trim()) throw new TypeError('Prompt text must not be empty');

    let effectiveBody = body;
    let spilledFilePath = null;
    if (Buffer.byteLength(body, 'utf8') > this.#maxInlinePromptBytes) {
      const spilled = await this.#spillPromptToTempFile(body);
      effectiveBody = spilled.pointerPrompt;
      spilledFilePath = spilled.filePath;
    }

    // Verified against real `orca 1.4.293`:
    //  - `--text <value>` misparses values starting with `-` (`Unknown flag ---hello`)
    //  - `--` separator is NOT supported (`Unknown flag --`)
    //  - `--id=<id>` and `--text=<value>` pass arbitrary text (including `---`, `--help`, `-f`) safely!
    const buildArgs = (promptText, replayKey) => {
      const args = ['agent', 'send', `--id=${sessionId}`, `--text=${promptText}`];
      if (now) args.push('--now');
      if (replayKey) args.push(`--retry-request=${String(replayKey)}`);
      return args;
    };

    let activeRetryKey = nonEmptyString(retryRequestId);
    let lastError = null;
    const maxAttempts = 1 + this.#sendMaxRetries;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      signal?.throwIfAborted();
      try {
        const { json } = await this.runCli(buildArgs(effectiveBody, activeRetryKey), { signal });
        const result = json?.result ?? {};
        // Never fall back to top-level `json.id`: that is the CLI RPC envelope ID,
        // not an `agent send` receipt ID (passing it to `agent wait` always returns
        // `status: "unproven", reason: "receipt_unavailable"`).
        const requestId = result.requestId ?? result.request_id ?? result.id ?? null;
        return {
          accepted: true,
          requestId: requestId ? String(requestId) : null,
          chatId: stripSessionPrefix(sessionId),
          effectivePrompt: effectiveBody,
          ...(spilledFilePath ? { spilledFilePath } : {}),
          raw: result,
        };
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error;
        lastError = error;

        // Recover from OS `E2BIG` on an inline prompt by spilling to a 0o600 temp file once
        const errCode = typeof error?.code === 'string' ? error.code.toUpperCase() : '';
        if (errCode === 'E2BIG' && !spilledFilePath) {
          const spilled = await this.#spillPromptToTempFile(body);
          effectiveBody = spilled.pointerPrompt;
          spilledFilePath = spilled.filePath;
          continue;
        }

        const classified = this.#classifySendError(error, activeRetryKey);
        if (!classified.retryable || attempt + 1 >= maxAttempts) {
          throw error;
        }
        if (classified.retryRequestId) {
          activeRetryKey = classified.retryRequestId;
        }
        if (this.#sendRetryDelayMs > 0) {
          await sleep(this.#sendRetryDelayMs * (attempt + 1), signal);
        }
      }
    }
    throw lastError;
  }

  async steerActiveTurn(chatId, text, { signal } = {}) {
    return this.sendToSession(chatId, text, { now: true, signal });
  }

  async waitForRequest(requestId, { timeoutSec = MAX_WAIT_SLICE_SECONDS, signal } = {}) {
    const reqId = String(requestId ?? '').trim();
    if (!reqId) throw new TypeError('requestId is required');
    const clampedSec = Math.max(1, Math.min(600, Math.round(Number(timeoutSec) || 60)));
    const { exitCode, json } = await this.runCli(
      ['agent', 'wait', reqId, '--timeout', String(clampedSec)],
      {
        timeoutMs: (clampedSec + 15) * 1000,
        signal,
        allowExitCodes: [0, 1, 2],
      },
    );
    const result = json?.result ?? {};
    if (exitCode === 0) {
      return {
        status: result.status ?? 'done',
        outcome: result.outcome ?? 'success',
        message: result.message ?? result.reason ?? null,
        exitCode,
        raw: result,
      };
    }
    if (exitCode === 2) {
      return {
        status: 'timed_out',
        outcome: 'timed_out',
        message: result.message ?? result.reason ?? null,
        exitCode,
        raw: result,
      };
    }
    const status = result.status ?? json?.error?.code ?? 'failed';
    const defaultOutcome = NON_AUTHORITATIVE_WAIT_STATUSES.has(status) ? 'unknown' : 'failure';
    return {
      status,
      outcome: result.outcome ?? defaultOutcome,
      message: json?.error?.message ?? result.message ?? result.reason ?? null,
      exitCode,
      raw: result,
    };
  }

  /**
   * Create a new Bot chat and send its initial prompt via `orca orchestration send --to bot:<name> --chat new`.
   * Writes the prompt to a temporary file passed to `--body-file` so multi-line text never requires quoting.
   */
  async createBotChat(botName, { title = 'Feishu Chat', initialPrompt, signal } = {}) {
    const name = String(botName ?? '').trim();
    if (!name) throw new TypeError('botName is required');
    const promptText = String(initialPrompt ?? '').trim();
    if (!promptText) throw new TypeError('initialPrompt is required to create a new Orca Bot chat');
    const safeSubject = String(title ?? 'Feishu Chat').replace(/[\r\n]+/g, ' ').trim().slice(0, 120) || 'Feishu Chat';

    const beforeChats = await this.listBotChats(name, { signal }).catch(() => null);
    const beforeIds = beforeChats ? new Set(beforeChats.map((c) => c.id)) : null;
    const createdAfterMs = Date.now() - 5_000;

    const tempDir = await mkdtemp(join(tmpdir(), 'orca-feishu-body-'));
    await chmod(tempDir, 0o700).catch(() => {});
    const bodyFile = join(tempDir, 'prompt.txt');
    let json;
    try {
      await writeFile(bodyFile, promptText, { encoding: 'utf8', mode: 0o600 });
      await chmod(bodyFile, 0o600).catch(() => {});
      const res = await this.runCli(
        [
          'orchestration',
          'send',
          '--to',
          `bot:${name}`,
          '--chat',
          'new',
          '--type',
          'handoff',
          '--subject',
          safeSubject,
          '--body-file',
          bodyFile,
        ],
        { signal, timeoutMs: 30_000 },
      );
      json = res.json;
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }

    const result = json?.result ?? {};
    let newChatId = result.chatId ?? result.chat?.id ?? result.targetChatId ?? result.sessionId ?? null;
    if (typeof newChatId === 'string') {
      newChatId = stripSessionPrefix(newChatId);
    }

    if (!newChatId) {
      for (let attempt = 0; attempt < this.#chatLookupAttempts; attempt += 1) {
        signal?.throwIfAborted();
        const afterChats = await this.listBotChats(name, { signal }).catch(() => []);
        let created = null;
        if (beforeIds) {
          const addedChats = afterChats.filter((c) => !beforeIds.has(c.id));
          created = addedChats.find((c) => c.title === safeSubject)
            ?? addedChats.sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0]
            ?? null;
        } else {
          created = afterChats.find((c) => !c.home && c.title === safeSubject && c.lastActivityAt >= createdAfterMs)
            ?? afterChats.find((c) => !c.home && c.lastActivityAt >= createdAfterMs)
            ?? null;
        }
        if (created) {
          newChatId = created.id;
          break;
        }
        if (attempt + 1 < this.#chatLookupAttempts) {
          await sleep(this.#chatLookupIntervalMs, signal);
        }
      }
    }

    if (!newChatId) {
      throw new OrcaCliError(
        `已请求在 ${name} 上新建会话「${safeSubject}」，但在等待超时前未发现新会话 ID。请稍后发送 /chats 查看并切换。`,
        { code: 'chat_create_unresolved', data: result },
      );
    }

    return {
      chatId: newChatId,
      title: safeSubject,
      botName: name,
      requestId: result.requestId ?? result.request_id ?? null,
      raw: result,
    };
  }

  async listNeedsYouItems(botName, { chatId, signal } = {}) {
    const name = String(botName ?? '').trim();
    if (!name) return [];
    // Verified on orca 1.4.293: CLI accepts both `needs-you` and `needs_you` aliases while item JSON uses `status: "needs_you"`.
    const args = ['bot', 'item', 'list', '--bot', name, '--status', 'needs-you'];
    if (chatId) args.push('--chat', stripSessionPrefix(chatId));

    const { json } = await this.runCli(args, { signal });
    const items = Array.isArray(json?.result?.items) ? json.result.items : [];
    const detailed = [];
    for (const item of items) {
      if (!Number.isSafeInteger(item?.number)) continue;
      try {
        const shown = await this.showBotItem(item.number, { signal });
        detailed.push(normalizeQuestionPayload(shown.item ?? item, shown.events ?? []));
      } catch (error) {
        this.#logger?.warn?.(`[orca-feishu-im] failed to inspect needs-you item #${item.number}: ${error.message}`);
        detailed.push(normalizeQuestionPayload(item, []));
      }
    }
    return detailed;
  }

  async showBotItem(itemNumber, { signal } = {}) {
    const { json } = await this.runCli(['bot', 'item', 'show', String(itemNumber)], { signal });
    return {
      item: json?.result?.item ?? null,
      events: Array.isArray(json?.result?.events) ? json.result.events : [],
    };
  }

  /**
   * Deliver the owner's answer for a `Needs you` item into the bot's owning chat
   * via `orca agent send`. Orca CLI forbids external processes from calling
   * `orca bot item comment` directly ("Only a bot writes items, from one of its
   * own chats"); delivering the owner's reply into the item's chat lets the bot
   * record the decision on the item and resume seamlessly.
   */
  async answerNeedsYouItem(itemNumber, answerText, {
    chatId = null,
    botName = null,
    title = '',
    questionPrompt = '',
    signal,
  } = {}) {
    const num = Number(itemNumber);
    if (!Number.isSafeInteger(num) || num <= 0) {
      throw new TypeError('Valid itemNumber is required');
    }
    const text = String(answerText ?? '').trim();
    if (!text) throw new TypeError('Answer text must not be empty');

    let targetChatId = chatId ? stripSessionPrefix(chatId) : null;
    let resolvedBotName = typeof botName === 'string' && botName.trim() ? botName.trim() : null;
    let resolvedTitle = typeof title === 'string' ? title.trim() : '';

    if (!targetChatId || !resolvedTitle) {
      const shown = await this.showBotItem(num, { signal }).catch(() => null);
      if (!targetChatId && shown?.item?.chat?.id) {
        targetChatId = stripSessionPrefix(shown.item.chat.id);
      }
      if (!resolvedBotName && shown?.item?.owner?.name) {
        resolvedBotName = String(shown.item.owner.name).trim();
      }
      if (!resolvedTitle && shown?.item?.title) {
        resolvedTitle = String(shown.item.title).trim();
      }
    }

    if (!targetChatId && resolvedBotName) {
      const home = await this.getHomeChat(resolvedBotName, { signal }).catch(() => null);
      if (home?.id) targetChatId = stripSessionPrefix(home.id);
    }

    if (!targetChatId) {
      throw new OrcaCliError(
        `无法定位事项 #${num} 所属的 Orca Bot 会话，请直接在 Orca 中回复或先绑定会话。`,
        { code: 'needs_you_chat_not_found' },
      );
    }

    const headerLine = `[飞书 Needs you 回复] 事项 #${num}${resolvedTitle ? `「${resolvedTitle}」` : ''}`;
    const promptLines = [headerLine];
    if (typeof questionPrompt === 'string' && questionPrompt.trim()) {
      promptLines.push(`问题：${questionPrompt.trim()}`);
    }
    promptLines.push(`我的回复：${text}`);
    promptLines.push(`请根据上述回复更新事项 #${num} 并继续处理。`);

    const sent = await this.sendToSession(targetChatId, promptLines.join('\n'), { signal });
    return {
      ok: true,
      itemNumber: num,
      chatId: targetChatId,
      requestId: sent.requestId,
      raw: sent.raw ?? null,
    };
  }

  #withChatLock(lockKey, fn, { signal } = {}) {
    const prev = this.#chatLocks.get(lockKey) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const tail = prev.catch(() => undefined).then(() => gate);
    this.#chatLocks.set(lockKey, tail);
    void tail.finally(() => {
      if (this.#chatLocks.get(lockKey) === tail) {
        this.#chatLocks.delete(lockKey);
      }
    });

    return (async () => {
      try {
        if (signal) {
          await new Promise((resolve, reject) => {
            if (signal.aborted) {
              reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
              return;
            }
            const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
            signal.addEventListener('abort', onAbort, { once: true });
            prev.catch(() => undefined).then(() => {
              signal.removeEventListener('abort', onAbort);
              resolve();
            });
          });
        } else {
          await prev.catch(() => undefined);
        }
        signal?.throwIfAborted();
        return await fn();
      } finally {
        release();
      }
    })();
  }

  /**
   * Send a prompt to an Orca Bot chat (or create a new chat if `createNewChat` is set),
   * stream incremental progress via `onProgress`, detect `Needs you` items via `onNeedsYou`,
   * and resolve with the completed turn answer (respecting `NO_REPLY`).
   */
  async ask(chatId, prompt, options = {}) {
    const { createNewChat = false, signal } = options;
    const targetChatId = chatId ? stripSessionPrefix(chatId) : null;
    if (!createNewChat && targetChatId) {
      return this.#withChatLock(targetChatId, () => this.#askUnlocked(targetChatId, prompt, options), { signal });
    }
    return this.#askUnlocked(targetChatId, prompt, options);
  }

  async #askUnlocked(chatId, prompt, {
    botName,
    createNewChat = false,
    newChatTitle = 'Feishu Chat',
    onChatResolved = () => {},
    onProgress = () => {},
    onProgressBatch = null,
    onNeedsYou = () => {},
    needsYouSync = true,
    timeoutMs = DEFAULT_ASK_TIMEOUT_MS,
    pollIntervalMs = this.#defaultPollIntervalMs,
    unprovenGraceMs = this.#unprovenGraceMs,
    signal,
  } = {}) {
    let targetChatId = chatId ? stripSessionPrefix(chatId) : null;
    let baselineEntries = [];
    const seenNeedsYouKeys = new Set();

    if (needsYouSync && botName) {
      const existing = await this.listNeedsYouItems(botName, { chatId: targetChatId, signal }).catch(() => []);
      for (const item of existing) {
        seenNeedsYouKeys.add(`${item.itemNumber}:${item.eventId}`);
      }
    }

    if (!createNewChat && targetChatId) {
      let before = null;
      let preReadError = null;
      const totalAttempts = 1 + this.#preReadRetries;
      for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
        signal?.throwIfAborted();
        try {
          before = await this.readSession(targetChatId, { limit: this.#readLimit, signal });
          preReadError = null;
          break;
        } catch (error) {
          if (signal?.aborted || error?.name === 'AbortError') throw error;
          preReadError = error;
          if (attempt + 1 < totalAttempts) {
            await sleep(this.#preReadRetryDelayMs * (attempt + 1), signal);
          }
        }
      }
      if (!before) {
        const err = new OrcaCliError(
          `读取会话基线失败，已中止发送以避免历史消息串台（${preReadError?.message || 'readSession failed'}）。请稍后重试。`,
          {
            code: 'baseline_read_failed',
            exitCode: preReadError?.exitCode ?? 1,
            data: { retryable: true, causeCode: preReadError?.code ?? null },
          },
        );
        err.retryable = true;
        throw err;
      }
      baselineEntries = before.entries;
    }

    await onProgress({ type: 'turn-start', turn: Date.now() });

    let requestId = null;
    let effectivePrompt = prompt;
    if (createNewChat) {
      const created = await this.createBotChat(botName, {
        title: newChatTitle,
        initialPrompt: prompt,
        signal,
      });
      targetChatId = created.chatId;
      requestId = created.requestId;
      if (targetChatId) {
        await onChatResolved(targetChatId);
      }
    } else {
      const sent = await this.sendToSession(targetChatId, prompt, { signal });
      requestId = sent.requestId;
      if (typeof sent.effectivePrompt === 'string' && sent.effectivePrompt) {
        effectivePrompt = sent.effectivePrompt;
      }
      if (targetChatId) {
        await onChatResolved(targetChatId);
      }
    }

    const startedAt = Date.now();
    const deadlineAt = startedAt + Math.max(5_000, Number(timeoutMs) || DEFAULT_ASK_TIMEOUT_MS);
    const effectiveGraceMs = Math.min(
      Math.max(50, Math.round(Number(unprovenGraceMs) || this.#unprovenGraceMs)),
      Math.max(50, deadlineAt - startedAt),
    );
    const emittedToolStates = new Map();
    const emittedToolResults = new Set();
    let lastReasoningText = '';
    let turnEntries = [];
    let lastAnchoredWindow = null;
    let lastWindowTurnTailLen = 0;
    let windowSlid = false;
    let prevBaselineOverlap = baselineEntries.length;
    let lastAssistantText = '';
    let lastRawAssistantText = '';
    let sawWorking = false;
    let sawProgressDeltaAt = 0;
    let lastAddedCount = 0;
    const detectedNeedsYou = [];
    let waitSettled = false;
    let waitResult = null;
    let waitError = null;
    let waitMode = requestId ? 'active' : 'none'; // 'active' | 'done' | 'hard_failure' | 'fallback' | 'none'
    let fallbackStartedAt = null;

    let wakeResolver = null;
    const wake = () => {
      const r = wakeResolver;
      wakeResolver = null;
      r?.();
    };
    const wakeEntry = { getChatId: () => targetChatId, wake };
    this.#statusWakeListeners.add(wakeEntry);

    const stitchWithLastWindow = (snapshotEntries) => {
      if (!Array.isArray(lastAnchoredWindow) || lastAnchoredWindow.length === 0) {
        return false;
      }
      const winOverlap = findSuffixPrefixOverlap(lastAnchoredWindow, snapshotEntries, {
        allowTrailingAssistantGrowth: true,
      });
      if (winOverlap <= 0) return false;
      const overlapInTurn = Math.min(winOverlap, lastWindowTurnTailLen, turnEntries.length);
      const nextTurn = turnEntries.slice(0, turnEntries.length - overlapInTurn);
      for (let i = winOverlap - overlapInTurn; i < winOverlap; i += 1) {
        nextTurn.push(snapshotEntries[i]);
      }
      for (let i = winOverlap; i < snapshotEntries.length; i += 1) {
        nextTurn.push(snapshotEntries[i]);
      }
      turnEntries = nextTurn;
      lastAnchoredWindow = snapshotEntries;
      lastWindowTurnTailLen = overlapInTurn + (snapshotEntries.length - winOverlap);
      return true;
    };

    const mergeCompactedUserAnchor = (anchorEntries, snapshotEntries) => {
      if (turnEntries.length === 0) {
        turnEntries = anchorEntries.slice();
        lastAnchoredWindow = snapshotEntries;
        lastWindowTurnTailLen = anchorEntries.length;
        return;
      }
      const turnWithoutLeadingUser = (
        turnEntries[0]?.kind === 'message' && turnEntries[0]?.role === 'user'
      ) ? turnEntries.slice(1) : turnEntries;

      if (isPrefixExtension(turnWithoutLeadingUser, anchorEntries, { allowTrailingAssistantGrowth: true })) {
        turnEntries = anchorEntries.slice();
        lastAnchoredWindow = snapshotEntries;
        lastWindowTurnTailLen = anchorEntries.length;
        return;
      }

      const tailOverlap = findSuffixPrefixOverlap(turnEntries, anchorEntries, {
        allowTrailingAssistantGrowth: true,
      });
      if (tailOverlap > 0) {
        turnEntries = [
          ...turnEntries.slice(0, turnEntries.length - tailOverlap),
          ...anchorEntries,
        ];
        lastAnchoredWindow = snapshotEntries;
        lastWindowTurnTailLen = anchorEntries.length;
        return;
      }

      // Compaction collapsed earlier turn entries (e.g. Stage 1 + earlier tools) and left
      // only newer entries after this turn's user prompt: preserve earlier observed turn
      // entries and append non-duplicate newer entries.
      const prevAssistantTrimmed = extractLatestAssistantText(turnEntries).trim();
      const nextTurn = turnEntries.slice();
      let appended = 0;
      for (const entry of anchorEntries) {
        if (
          entry?.kind === 'message'
          && entry?.role === 'assistant'
          && typeof entry.text === 'string'
          && entry.text.trim()
          && entry.text.trim() === prevAssistantTrimmed
        ) {
          continue;
        }
        nextTurn.push(entry);
        appended += 1;
      }
      turnEntries = nextTurn;
      lastAnchoredWindow = snapshotEntries;
      lastWindowTurnTailLen = appended;
    };

    const resolveTurnEntries = (snapshotEntries) => {
      if (!Array.isArray(snapshotEntries) || snapshotEntries.length === 0) {
        return turnEntries;
      }

      // Once the window has slid past baseline (or past the head of a new/empty chat),
      // never re-match baselineEntries (which could suffer coincidental suffix overlap
      // on repeated tools like `tool:execute`); stay on rolling `lastAnchoredWindow` stitching.
      if (windowSlid || (baselineEntries.length > 0 && prevBaselineOverlap === 0)) {
        if (stitchWithLastWindow(snapshotEntries)) {
          return turnEntries;
        }
        // Only fall back to compaction user-anchor / seq / id if rolling overlap also broke
        const fallbackBase = baselineEntries.length > 0 ? baselineEntries : lastAnchoredWindow;
        const fallbackDiff = diffNewEntriesDetailed(fallbackBase, snapshotEntries, {
          sentPrompt: effectivePrompt,
          turnStartedAt: startedAt,
        });
        if (fallbackDiff.mode === 'user_anchor' || fallbackDiff.mode === 'seq' || fallbackDiff.mode === 'id') {
          mergeCompactedUserAnchor(fallbackDiff.entries, snapshotEntries);
        }
        return turnEntries;
      }

      const diff = diffNewEntriesDetailed(baselineEntries, snapshotEntries, {
        sentPrompt: effectivePrompt,
        turnStartedAt: startedAt,
      });

      if (diff.mode === 'empty_baseline') {
        if (lastAnchoredWindow === null) {
          turnEntries = diff.entries.slice();
          lastAnchoredWindow = snapshotEntries;
          lastWindowTurnTailLen = snapshotEntries.length;
          return turnEntries;
        }
        if (isPrefixExtension(turnEntries, snapshotEntries, { allowTrailingAssistantGrowth: true })) {
          turnEntries = snapshotEntries.slice();
          lastAnchoredWindow = snapshotEntries;
          lastWindowTurnTailLen = snapshotEntries.length;
          return turnEntries;
        }
        // Entries slid off the left edge of a new/empty chat (exceeded readLimit)
        windowSlid = true;
        if (stitchWithLastWindow(snapshotEntries)) {
          return turnEntries;
        }
        const anchorDiff = diffNewEntriesDetailed(lastAnchoredWindow, snapshotEntries, {
          sentPrompt: effectivePrompt,
          turnStartedAt: startedAt,
        });
        if (anchorDiff.mode === 'user_anchor') {
          mergeCompactedUserAnchor(anchorDiff.entries, snapshotEntries);
        }
        return turnEntries;
      }

      if (diff.mode === 'overlap' || diff.mode === 'containment') {
        if (turnEntries.length > 0 && lastAnchoredWindow !== null) {
          const extendsTurn = isPrefixExtension(turnEntries, diff.entries, {
            allowTrailingAssistantGrowth: true,
          });
          const winOverlap = findSuffixPrefixOverlap(lastAnchoredWindow, snapshotEntries, {
            allowTrailingAssistantGrowth: true,
          });
          const baselineOverlapCount = diff.overlap ?? baselineEntries.length;
          // Guard against coincidental baseline suffix overlap (e.g. 1 or N trailing `tool:execute`s)
          // once the true baseline tail has actually slid off the left edge of the window.
          if (!extendsTurn || (diff.mode === 'overlap' && baselineOverlapCount < winOverlap && snapshotEntries.length >= this.#readLimit && diff.entries.length < turnEntries.length)) {
            if (winOverlap > 0 && stitchWithLastWindow(snapshotEntries)) {
              windowSlid = true;
              prevBaselineOverlap = 0;
              return turnEntries;
            }
          }
        }
        turnEntries = diff.entries.slice();
        lastAnchoredWindow = snapshotEntries;
        lastWindowTurnTailLen = diff.entries.length;
        prevBaselineOverlap = diff.overlap ?? baselineEntries.length;
        return turnEntries;
      }

      if (diff.mode === 'seq' || diff.mode === 'id') {
        if (
          turnEntries.length > 0
          && lastAnchoredWindow !== null
          && !isPrefixExtension(turnEntries, diff.entries, { allowTrailingAssistantGrowth: true })
          && stitchWithLastWindow(snapshotEntries)
        ) {
          windowSlid = true;
          return turnEntries;
        }
        turnEntries = diff.entries.slice();
        lastAnchoredWindow = snapshotEntries;
        lastWindowTurnTailLen = diff.entries.length;
        return turnEntries;
      }

      if (diff.mode === 'user_anchor') {
        windowSlid = true;
        prevBaselineOverlap = 0;
        mergeCompactedUserAnchor(diff.entries, snapshotEntries);
        return turnEntries;
      }

      // `diff.mode === 'unmatched'`: neither baseline overlap nor user anchor found.
      // If we already anchored earlier in this turn, extend strictly via lastAnchoredWindow overlap.
      if (turnEntries.length > 0 && stitchWithLastWindow(snapshotEntries)) {
        windowSlid = true;
        prevBaselineOverlap = 0;
        return turnEntries;
      }
      return turnEntries;
    };

    const pollOnce = async () => {
      if (!targetChatId) return { state: 'unknown', entries: [] };
      const snapshot = await this.readSession(targetChatId, { limit: this.#readLimit, signal }).catch(() => null);
      if (snapshot) {
        if (snapshot.state === 'working') {
          sawWorking = true;
          sawProgressDeltaAt = Date.now();
        }
        const added = resolveTurnEntries(snapshot.entries);
        if (added.length !== lastAddedCount) {
          lastAddedCount = added.length;
          if (added.length > 0) {
            sawProgressDeltaAt = Date.now();
          }
        }
        const reasoningText = extractReasoningText(added);
        let reasoningDelta = null;
        if (reasoningText && reasoningText !== lastReasoningText) {
          reasoningDelta = lastReasoningText && reasoningText.startsWith(lastReasoningText)
            ? reasoningText.slice(lastReasoningText.length).trim()
            : reasoningText;
          lastReasoningText = reasoningText;
          if (reasoningDelta) {
            sawProgressDeltaAt = Date.now();
          } else {
            reasoningDelta = null;
          }
        }

        const tools = extractToolEvents(added);
        const changedTools = [];
        const newToolResults = [];
        for (const tool of tools) {
          const prevState = emittedToolStates.get(tool.callId);
          if (prevState !== tool.state) {
            emittedToolStates.set(tool.callId, tool.state);
            sawProgressDeltaAt = Date.now();
            changedTools.push({
              type: 'tool',
              callId: tool.callId,
              name: tool.name,
              state: tool.state,
              arguments: tool.arguments ?? '',
            });
          }
          const lowerState = String(tool.state ?? '').toLowerCase();
          if (TERMINAL_TOOL_STATES.has(lowerState) && !emittedToolResults.has(tool.callId)) {
            emittedToolResults.add(tool.callId);
            const isFailed = FAILED_TOOL_STATES.has(lowerState) || Boolean(tool.error);
            const resultText = tool.output || tool.error || (isFailed ? '执行失败' : '已完成');
            newToolResults.push({
              type: 'tool-result',
              callId: tool.callId,
              name: tool.name,
              state: tool.state,
              text: resultText,
              ...(isFailed ? { errorCode: tool.errorCode || 'TOOL_FAILED' } : {}),
            });
          }
        }

        const assistantText = extractLatestAssistantText(added);
        let assistantDelta = null;
        if (assistantText) {
          if (assistantText !== lastRawAssistantText) {
            lastRawAssistantText = assistantText;
            sawProgressDeltaAt = Date.now();
          }
          if (assistantText !== lastAssistantText && !isNoReplyText(assistantText)) {
            lastAssistantText = assistantText;
            assistantDelta = assistantText;
          }
        }

        if (reasoningDelta !== null || changedTools.length > 0 || newToolResults.length > 0 || assistantDelta !== null) {
          if (typeof onProgressBatch === 'function') {
            await onProgressBatch({
              reasoning: reasoningDelta,
              tools: changedTools,
              toolResults: newToolResults,
              assistantText: assistantDelta,
            });
          } else {
            if (reasoningDelta !== null) {
              await onProgress({
                type: 'reasoning',
                text: reasoningDelta,
              });
            }
            for (const [idx, toolEvent] of changedTools.entries()) {
              await onProgress({
                ...toolEvent,
                batchIndex: idx,
                batchSize: changedTools.length,
                batchFinal: idx === changedTools.length - 1 && newToolResults.length === 0 && assistantDelta === null,
              });
            }
            for (const toolResult of newToolResults) {
              await onProgress(toolResult);
            }
            if (assistantDelta !== null) {
              await onProgress({
                type: 'assistant-message',
                text: assistantDelta,
              });
            }
          }
        }
      }

      if (needsYouSync && botName) {
        const currentNeedsYou = await this.listNeedsYouItems(botName, { chatId: targetChatId, signal }).catch(() => []);
        for (const item of currentNeedsYou) {
          const key = `${item.itemNumber}:${item.eventId}`;
          if (!seenNeedsYouKeys.has(key)) {
            seenNeedsYouKeys.add(key);
            detectedNeedsYou.push(item);
            sawProgressDeltaAt = Date.now();
            await onNeedsYou(item);
          }
        }
      }

      return snapshot;
    };

    const isHardWaitError = (error) => {
      const code = String(error?.code ?? '').toLowerCase();
      return HARD_WAIT_FAILURE_STATUSES.has(code);
    };

    try {
      const waitPromise = requestId
        ? (async () => {
          try {
            while (!signal?.aborted && Date.now() < deadlineAt) {
              const remainingSec = Math.max(1, Math.ceil((deadlineAt - Date.now()) / 1000));
              const sliceSec = Math.min(MAX_WAIT_SLICE_SECONDS, remainingSec);
              const res = await this.waitForRequest(requestId, { timeoutSec: sliceSec, signal });
              waitResult = res;
              if (res.status === 'timed_out') {
                continue;
              }
              if (res.status === 'done') {
                waitMode = 'done';
                break;
              }
              if (HARD_WAIT_FAILURE_STATUSES.has(res.status)) {
                waitMode = 'hard_failure';
                break;
              }
              // Non-authoritative status (`unproven`, `shared`, or transient wait failure):
              // do NOT terminate the turn early; fall back to `orca agent read` turn tracking
              // against the pre-send baseline so fast or cold-starting replies are delivered.
              waitMode = 'fallback';
              fallbackStartedAt = Date.now();
              this.#logger?.warn?.(
                `[orca-feishu-im] agent wait returned ${res.status}${res.message ? ` (${res.message})` : ''}; falling back to agent read polling`,
              );
              break;
            }
          } catch (error) {
            if (signal?.aborted || error?.name === 'AbortError' || isHardWaitError(error)) {
              waitError = error;
              waitMode = 'hard_failure';
            } else {
              // Transient CLI failure during `agent wait` after `agent send` succeeded:
              // degrade to read-polling rather than discarding a live turn.
              waitResult = {
                status: error?.code || 'wait_error',
                outcome: 'unknown',
                message: error?.message || String(error),
                exitCode: error?.exitCode ?? 1,
              };
              waitMode = 'fallback';
              fallbackStartedAt = Date.now();
              this.#logger?.warn?.(
                `[orca-feishu-im] agent wait failed transiently (${waitResult.message}); falling back to agent read polling`,
              );
            }
          } finally {
            waitSettled = true;
            wake();
          }
        })()
        : null;

      let settledAfterWorkingCount = 0;

      while (!signal?.aborted && Date.now() < deadlineAt) {
        const snapshot = await pollOnce();
        const hasReplyOrNeedsYou = Boolean(lastRawAssistantText || detectedNeedsYou.length > 0);
        const isSettled = SETTLED_READ_STATES.has(snapshot?.state);

        if (waitMode === 'done' || waitMode === 'hard_failure') {
          break;
        }

        if (waitMode === 'active') {
          if (waitSettled) break;
        } else {
          // Read-polling mode (`fallback` after unproven/shared/transient wait error, or `none`).
          // Orca docs: "No state means unknown, never done."
          // Only settle when the session reports `done`/`idle` with observed output,
          // or after observing `working` -> `done`/`idle`.
          if (isSettled && hasReplyOrNeedsYou) {
            break;
          }
          if (isSettled && sawWorking) {
            settledAfterWorkingCount += 1;
            if (settledAfterWorkingCount >= 2) {
              break;
            }
          } else {
            settledAfterWorkingCount = 0;
          }

          if (waitMode === 'fallback') {
            const graceAnchor = Math.max(fallbackStartedAt ?? startedAt, sawProgressDeltaAt || 0);
            const inActiveTurn = snapshot?.state === 'working' || sawWorking;
            if (!inActiveTurn && !hasReplyOrNeedsYou && Date.now() - graceAnchor >= effectiveGraceMs) {
              break;
            }
          }
        }

        let sleepMs = pollIntervalMs;
        if (waitMode === 'fallback' && !sawWorking && !hasReplyOrNeedsYou && snapshot?.state !== 'working') {
          const graceAnchor = Math.max(fallbackStartedAt ?? startedAt, sawProgressDeltaAt || 0);
          const remainingGrace = Math.max(10, effectiveGraceMs - (Date.now() - graceAnchor));
          sleepMs = Math.min(sleepMs, remainingGrace);
        }

        await Promise.race([
          sleep(sleepMs, signal),
          new Promise((resolve) => { wakeResolver = resolve; }),
        ]);
      }

      if (waitPromise) await waitPromise;
      if (waitError && !signal?.aborted) throw waitError;

      // Final read after wait/polling settles to guarantee we capture the last assistant message.
      let finalSnapshot = await pollOnce();
      let added = turnEntries;
      let finalAssistantRaw = extractLatestAssistantText(added) || lastRawAssistantText;

      // Brief retry if authoritative `done` returned right before transcript flush finished.
      if (
        waitMode === 'done'
        && (waitResult?.outcome ?? 'success') === 'success'
        && !finalAssistantRaw
        && detectedNeedsYou.length === 0
        && !signal?.aborted
        && Date.now() + 250 < deadlineAt
      ) {
        await sleep(250, signal);
        finalSnapshot = await pollOnce();
        added = turnEntries;
        finalAssistantRaw = extractLatestAssistantText(added) || lastRawAssistantText;
      }

      const noReply = isNoReplyText(finalAssistantRaw);
      const finalText = noReply ? '' : finalAssistantRaw;
      const waitStatus = waitResult?.status ?? null;
      const waitMessage = waitResult?.message ?? null;
      const hasObservedAnswer = Boolean(finalText || noReply || detectedNeedsYou.length > 0);
      const hitDeadline = Date.now() >= deadlineAt;
      const timedOut = waitStatus === 'timed_out'
        || (
          hitDeadline
          && (waitMode === 'none' || waitMode === 'fallback' || !waitResult)
          && (!hasObservedAnswer || finalSnapshot?.state === 'working')
        );

      let outcome;
      if (timedOut) {
        outcome = 'timed_out';
      } else if (waitMode === 'hard_failure') {
        outcome = waitResult?.outcome ?? 'failure';
      } else if (waitMode === 'fallback') {
        outcome = (hasObservedAnswer || sawWorking) ? 'success' : 'failure';
      } else if (waitMode === 'done') {
        outcome = waitResult?.outcome ?? 'success';
      } else {
        outcome = 'success';
      }

      await onProgress({
        type: 'turn-end',
        reason: timedOut ? { kind: 'timeout' } : { kind: 'completed' },
      });

      return {
        chatId: targetChatId,
        requestId,
        effectivePrompt,
        text: finalText,
        noReply,
        timedOut,
        outcome,
        waitStatus: waitStatus ?? (timedOut ? 'timed_out' : 'done'),
        waitMessage,
        tools: extractToolEvents(added),
        needsYouItems: detectedNeedsYou,
        baselineEntries,
        finalSnapshotEntries: Array.isArray(finalSnapshot?.entries)
          ? finalSnapshot.entries
          : (Array.isArray(lastAnchoredWindow) ? lastAnchoredWindow : baselineEntries),
      };
    } finally {
      this.#statusWakeListeners.delete(wakeEntry);
    }
  }
}

export default OrcaBotHarnessClient;
