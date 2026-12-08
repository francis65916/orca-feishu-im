/**
 * Feishu <-> Orca Bot conversation bridge, adapted from xmanrui/dsh-im (MIT).
 *
 * Handles inbound Feishu messages (text, post, image, file, quoted replies, cards),
 * slash commands (/menu, /bots, /chats, /new, /status, /steer, /mode, /repair, /help),
 * interactive Card 2.0 callbacks, streaming & step-push progress cards, Live CoT,
 * Thinking Status heartbeat, post-interaction card rotation, NO_REPLY suppression,
 * and bidirectional Orca Bot "Needs you" interactive question cards.
 */

import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import {
  answeredQuestionCard,
  customSteerCard,
  degradeAllTablesInCardJson,
  degradeExcessMarkdownTables,
  FEISHU_CARD_MAX_BYTES,
  FEISHU_CARD_TABLE_LIMIT,
  formatConnectingThinkingText,
  formatOrcaBotLabel,
  formatPresentationModeLabel,
  isCardRateLimitError,
  isCardTableLimitError,
  isReplyInThreadUnsupportedError,
  modePickerCard,
  orcaBotListCard,
  orcaChatListCard,
  orcaHelpCard,
  orcaHelpText,
  orcaMenuCard,
  orcaStatusCard,
  pruneStepPanelLines,
  questionCard,
  splitMarkdownByJsonBytes,
  splitMarkdownByTableLimit,
  splitStepStreamCardBlocks,
  STEP_STREAM_CARD_MAX_TABLES,
  STEP_STREAM_PANEL_MAX_BYTES,
  STEER_CUSTOM_SENTINEL,
  steerCard,
  stepStreamCard,
  thinkingHeartbeatCard,
} from './feishu-cards.mjs';
import { FlushController } from './flush-controller.mjs';
import {
  FEISHU_GROUP_REPLY_IN_THREAD,
  FEISHU_GROUP_RESPONSE_MODES,
  normalizeFeishuGroupReplyInThread,
  normalizeFeishuGroupResponseMode,
} from './group-response-mode.mjs';
import { FeishuLiveCot } from './live-cot.mjs';
import {
  ChatModeCache,
  conversationKey,
  extractInboundMessage,
  extractOutboundMediaDirectives,
  formatFeishuCardMarkdown,
  groupScopeFromConvKey,
  groupThreadKey,
  isAllowedSender,
  isBotSender,
  isEmailAuditError,
  isProvisionalRootKey,
  lookupMessageThreadId,
  maskEmailsForFeishu,
  splitText,
  stripLocalImageMarkdown,
  UserNameCache,
} from './message-utils.mjs';
import {
  DEFAULT_FEISHU_STEP_CARD_PANELS,
  FEISHU_STEP_PUSH_MODES,
  normalizeFeishuStepCardPanels,
  normalizeFeishuStepPushMode,
} from './step-push-mode.mjs';
import {
  diffEntriesFromSignatures,
  extractEntriesSignature,
  extractLatestAssistantText,
  isNoReplyText,
  matchesSentPrompt,
} from '../orca/bot-harness-client.mjs';
import {
  DEFAULT_MAX_IMAGE_BYTES,
  detectedImageMediaType,
  imageStorageName,
  safeFileName,
} from '../shared/image-prompt.mjs';
import {
  assertSafeOutboundFilePath,
  isFeishuSupportedImageExt,
} from '../shared/outbound-path.mjs';

const MAX_SEEN_MESSAGES = 2_000;
const DEFAULT_SEEN_MESSAGE_TTL_MS = 12 * 60 * 60 * 1000;
const DEFAULT_DEDUP_FLUSH_INTERVAL_MS = 750;
const DEFAULT_MAX_MESSAGE_AGE_MS = 30 * 60 * 1000;
const MAX_SEEN_CARD_ACTIONS = 1_000;
const DEFAULT_CARD_ACTION_DEDUP_TTL_MS = 10 * 60 * 1000;
const MAX_CARD_CONTEXTS = 500;
const PENDING_MENU_TTL_MS = 5 * 60_000;
const DEFAULT_PENDING_CUSTOM_ANSWER_TTL_MS = 10 * 60_000;
const DEFAULT_INTERACTION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PENDING_CUSTOM_ANSWERS = 200;
const MAX_PENDING_MENUS = 200;
const MAX_PENDING_INTERACTIONS = 200;
const MAX_DEBOUNCE_MESSAGES = 10;
const MAX_DEBOUNCE_ATTACHMENTS = 10;
const FAST_PATH_COMMANDS = new Set([
  'status',
  'menu',
  'm',
  'help',
  'chats',
  'chat',
  'sessions',
  'bots',
  'bot',
  'mode',
  'watch',
  'stop',
  'cancel',
  'steer',
]);
function formatStopTurnNotice(botLabel = '') {
  const target = botLabel ? ` ${botLabel} 的当前回合` : '当前回合';
  return `⏹ 已停止在飞书等待${target}。（注：当前 Orca CLI 暂不支持远端强制中断，Orca 后台会话可能仍在继续执行。）`;
}
const HEARTBEAT_INTERVAL_MS = 12_000;
const MAX_DOWNLOAD_FILE_BYTES = 25 * 1024 * 1024;
const INBOUND_TMP_MAX_AGE_MS = 24 * 60 * 60_000;
const INBOUND_TMP_MAX_BYTES = 200 * 1024 * 1024;
const INBOUND_TMP_CLEANUP_INTERVAL_MS = 30 * 60_000;
const INBOUND_TMP_ROOT = join(tmpdir(), 'orca-feishu-im', 'inbound');
const MAX_AUTO_OUTBOUND_IMAGES = 5;
const MAX_AUTO_OUTBOUND_FILES = 5;
const DEFAULT_WATCHER_INTERVAL_MS = 20_000;
const DEFAULT_WATCHER_DEBOUNCE_MS = 750;
const DEFAULT_DEFERRED_TTL_MS = 2 * 60 * 60 * 1000;
const DEFAULT_NEEDS_YOU_WATCH_MIN_INTERVAL_MS = 15_000;
const DEFAULT_STEP_PATCH_MIN_INTERVAL_MS = 1_000;
const WATCH_SETTLED_STATES = new Set(['idle', 'done']);
const WATCH_WAKE_STATES = new Set(['idle', 'done', 'stopped', 'finished', 'completed', 'blocked', 'waiting']);
const WATCH_HASH_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_WATCH_HASHES = 50;
const MAX_WATCH_PUSHED_ITEMS = 100;

function userEntryMatchesDeferredPrompt(entry, defPrompt) {
  return matchesSentPrompt(entry, defPrompt);
}

/**
 * Strictly bound deferred-delivery entries to the originating turn so a stale
 * deferred record can NEVER cross into a subsequent user turn (e.g. a later
 * private DM turn on a shared Home Chat).
 */
function sliceEntriesForDeferredTurn(entries, defPrompt) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { entries: [], truncatedAtNextUser: false };
  }
  const kept = [];
  let seenOwnPrompt = false;
  let seenTurnOutput = false;

  for (const entry of entries) {
    if (entry?.kind === 'message' && entry?.role === 'user') {
      if (!seenOwnPrompt && !seenTurnOutput && userEntryMatchesDeferredPrompt(entry, defPrompt)) {
        seenOwnPrompt = true;
        kept.push(entry);
        continue;
      }
      // First subsequent user turn (whether different text or repeated "hi"): STOP!
      return { entries: kept, truncatedAtNextUser: true };
    }
    if (entry?.kind === 'tool' || (entry?.kind === 'message' && entry?.role === 'assistant')) {
      seenTurnOutput = true;
    }
    kept.push(entry);
  }
  return { entries: kept, truncatedAtNextUser: false };
}

function hashAssistantText(text) {
  const normalized = String(text ?? '').replace(/\r\n?/gu, '\n').trim();
  if (!normalized) return '';
  return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 32);
}

function conciseMediaFailureReason(error) {
  const code = error?.code;
  if (code === 'path_not_allowed') return '路径不在允许目录内';
  if (code === 'sensitive_path_denied') return '敏感路径已拦截';
  if (code === 'file_not_found') return '文件不存在';
  if (code === 'not_regular_file') return '非普通文件';
  if (code === 'file_empty') return '空文件不可发送';
  if (code === 'file_too_large') return '文件超过飞书大小限制';
  return error?.message ? String(error.message).slice(0, 80) : '上传失败';
}

function isPrivateConversation(convKey, chatType = null) {
  return chatType === 'p2p' || String(convKey ?? '').startsWith('p2p:');
}

function normalizeTargetRecord(target, fallback = {}) {
  const src = target && typeof target === 'object' ? target : {};
  const replyToMessageId = nonEmpty(src.replyToMessageId) ?? nonEmpty(fallback.replyToMessageId);
  return {
    chatId: src.chatId ?? fallback.chatId ?? null,
    chatType: src.chatType ?? fallback.chatType ?? null,
    threadId: src.threadId ?? fallback.threadId ?? null,
    senderOpenId: src.senderOpenId ?? fallback.senderOpenId ?? null,
    ...(replyToMessageId ? { replyToMessageId } : {}),
  };
}

function normalizeConvContext(ctx, fallback = {}) {
  const src = ctx && typeof ctx === 'object' ? ctx : {};
  return {
    convKey: src.convKey ?? fallback.convKey ?? '',
    chatId: src.chatId ?? fallback.chatId ?? null,
    chatType: src.chatType ?? fallback.chatType ?? null,
    threadId: src.threadId ?? fallback.threadId ?? null,
    senderOpenId: src.senderOpenId ?? fallback.senderOpenId ?? null,
  };
}

function serializeInteractionState(state) {
  const messageIds = {};
  if (state.messageIds instanceof Map) {
    for (const [k, v] of state.messageIds.entries()) {
      if (typeof v === 'string' && v) messageIds[String(k)] = v;
    }
  } else if (state.messageIds && typeof state.messageIds === 'object') {
    for (const [k, v] of Object.entries(state.messageIds)) {
      if (typeof v === 'string' && v) messageIds[String(k)] = v;
    }
  }

  const questions = Array.isArray(state.questions)
    ? state.questions
      .filter((q) => q && typeof q === 'object')
      .map((q) => ({
        prompt: typeof q.prompt === 'string' ? q.prompt : String(q.prompt ?? ''),
        options: Array.isArray(q.options)
          ? q.options
            .filter((o) => o && typeof o === 'object')
            .map((o) => ({
              label: typeof o.label === 'string' ? o.label : String(o.label ?? ''),
              detail: typeof o.detail === 'string' ? o.detail : '',
              recommended: Boolean(o.recommended),
            }))
          : [],
        multi: q.multi === true,
      }))
    : [];

  const answers = Array.isArray(state.answers)
    ? Array.from({ length: state.answers.length }, (_, idx) => {
        const entry = state.answers[idx];
        return entry === undefined ? null : entry;
      })
    : [];

  const selectedMulti = {};
  if (state.selectedMulti && typeof state.selectedMulti === 'object') {
    for (const [k, v] of Object.entries(state.selectedMulti)) {
      selectedMulti[String(k)] = Array.isArray(v)
        ? v.map((n) => Number(n)).filter(Number.isInteger)
        : [];
    }
  }

  return {
    id: String(state.id ?? ''),
    convKey: String(state.convKey ?? ''),
    chatId: state.chatId ?? null,
    convContext: normalizeConvContext(state.convContext, { convKey: state.convKey, chatId: state.chatId }),
    replyInThread: Boolean(state.replyInThread),
    itemNumber: Number.isFinite(Number(state.itemNumber)) ? Number(state.itemNumber) : 0,
    itemEventId: state.itemEventId ?? null,
    itemChatId: state.itemChatId ?? null,
    botName: state.botName ?? null,
    title: typeof state.title === 'string' ? state.title : String(state.title ?? ''),
    context: typeof state.context === 'string' ? state.context : '',
    questions,
    answers,
    currentIndex: Number.isFinite(Number(state.currentIndex)) ? Number(state.currentIndex) : 0,
    messageIds,
    selectedMulti,
    completed: Boolean(state.completed),
    answered: Boolean(state.answered),
    createdAt: Number.isFinite(Number(state.createdAt)) ? Number(state.createdAt) : Date.now(),
    updatedAt: Number.isFinite(Number(state.updatedAt)) ? Number(state.updatedAt) : Date.now(),
  };
}

function deserializeInteractionState(raw) {
  if (!raw || typeof raw !== 'object' || !raw.id) return null;
  const messageIds = new Map();
  if (raw.messageIds && typeof raw.messageIds === 'object') {
    for (const [k, v] of Object.entries(raw.messageIds)) {
      const idx = Number(k);
      if (Number.isInteger(idx) && typeof v === 'string' && v) {
        messageIds.set(idx, v);
      }
    }
  }
  const selectedMulti = {};
  if (raw.selectedMulti && typeof raw.selectedMulti === 'object') {
    for (const [k, v] of Object.entries(raw.selectedMulti)) {
      if (Array.isArray(v)) {
        selectedMulti[Number(k)] = v.map((n) => Number(n)).filter(Number.isInteger);
      }
    }
  }
  return {
    id: String(raw.id),
    convKey: String(raw.convKey ?? ''),
    chatId: String(raw.chatId ?? ''),
    convContext: raw.convContext ?? { convKey: raw.convKey, chatId: raw.chatId },
    replyInThread: Boolean(raw.replyInThread),
    itemNumber: Number(raw.itemNumber),
    itemEventId: raw.itemEventId ?? null,
    itemChatId: raw.itemChatId ?? null,
    botName: raw.botName ?? null,
    title: String(raw.title ?? `Item #${raw.itemNumber}`),
    context: typeof raw.context === 'string' ? raw.context : '',
    questions: Array.isArray(raw.questions) ? raw.questions : [],
    answers: Array.isArray(raw.answers) ? raw.answers : [],
    currentIndex: Number(raw.currentIndex) || 0,
    messageIds,
    selectedMulti,
    submitting: false,
    completed: Boolean(raw.completed),
    answered: Boolean(raw.answered),
    createdAt: Number(raw.createdAt) || Date.now(),
    updatedAt: Number(raw.updatedAt) || Date.now(),
  };
}
const HARD_WAIT_FAILURE_STATUSES = new Set([
  'refused',
  'fenced',
  'not_found',
  'agent_unknown',
  'session_not_found',
]);
const NON_AUTHORITATIVE_WAIT_STATUSES = new Set([
  'unproven',
  'shared',
  'wait_error',
  'failed',
]);

let lastInboundCleanupAt = 0;

async function directorySizeBytes(dirPath) {
  let total = 0;
  const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += await directorySizeBytes(full);
    } else {
      const info = await stat(full).catch(() => null);
      if (info) total += info.size;
    }
  }
  return total;
}

export async function cleanupInboundTmpDir({
  rootDir = INBOUND_TMP_ROOT,
  maxAgeMs = INBOUND_TMP_MAX_AGE_MS,
  maxBytes = INBOUND_TMP_MAX_BYTES,
  now = Date.now(),
} = {}) {
  const botDirs = await readdir(rootDir, { withFileTypes: true }).catch(() => []);
  const msgDirs = [];
  for (const botEntry of botDirs) {
    const botPath = join(rootDir, botEntry.name);
    if (!botEntry.isDirectory()) continue;
    const children = await readdir(botPath, { withFileTypes: true }).catch(() => []);
    for (const child of children) {
      const childPath = join(botPath, child.name);
      const info = await stat(childPath).catch(() => null);
      if (!info) continue;
      if (now - info.mtimeMs > maxAgeMs) {
        await rm(childPath, { recursive: true, force: true }).catch(() => {});
        continue;
      }
      const size = child.isDirectory() ? await directorySizeBytes(childPath) : info.size;
      msgDirs.push({ path: childPath, mtimeMs: info.mtimeMs, size });
    }
  }
  let totalBytes = msgDirs.reduce((sum, item) => sum + item.size, 0);
  if (totalBytes > maxBytes) {
    msgDirs.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const item of msgDirs) {
      if (totalBytes <= maxBytes) break;
      await rm(item.path, { recursive: true, force: true }).catch(() => {});
      totalBytes -= item.size;
    }
  }
}

function maybeScheduleInboundCleanup() {
  const now = Date.now();
  if (now - lastInboundCleanupAt < INBOUND_TMP_CLEANUP_INTERVAL_MS) return;
  lastInboundCleanupAt = now;
  void cleanupInboundTmpDir({ now }).catch(() => {});
}

export function parseFeishuCreateTimeMs(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const trimmed = typeof raw === 'number'
    ? (Number.isFinite(raw) ? String(Math.trunc(raw)) : '')
    : (typeof raw === 'string' ? raw.trim() : '');
  if (!trimmed || !/^\d+$/u.test(trimmed)) {
    return { invalid: true, raw };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0) {
    return { invalid: true, raw };
  }
  // 10-digit epoch seconds (e.g. "1733550000") vs 13-digit epoch milliseconds (e.g. "1733550000000")
  const ms = num < 1e11 ? num * 1000 : num;
  return { invalid: false, ms };
}

export function extractCardActionDedupKey(event) {
  if (!event || typeof event !== 'object') return null;
  // Lark SDK RequestHandle.parse flattens schema 2.0 `header.event_id` onto `event.event_id`.
  // Prefer `event_id`; fall back to per-action callback `token` (unique per click),
  // NEVER a static `open_message_id` or `card_id`.
  const eventId = nonEmpty(event.event_id) ?? nonEmpty(event.header?.event_id);
  if (eventId) return `ev:${eventId}`;
  const token = nonEmpty(event.token);
  if (token) return `tok:${token}`;
  return null;
}

function strictCardOperatorOpenId(event) {
  return nonEmpty(event?.operator?.open_id)
    ?? nonEmpty(event?.operator?.operator_id?.open_id);
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function parseCommand(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const match = /^\/([a-zA-Z0-9_-]+)(?:@\S+)?(?:\s+([\s\S]*))?$/u.exec(trimmed);
  if (!match) return null;
  return {
    name: match[1].toLowerCase(),
    args: (match[2] ?? '').trim(),
  };
}

function isAllMention(mention) {
  return mention?.key === '@_all'
    || mention?.id?.open_id === 'all'
    || mention?.id?.user_id === 'all'
    || mention?.open_id === 'all';
}

export function isBotMentioned(event, botOpenId) {
  const mentions = Array.isArray(event?.message?.mentions) ? event.message.mentions : [];
  if (mentions.length === 0) return false;
  // Fail closed when botOpenId is unknown so unrelated @mentions never trigger the bot.
  if (!botOpenId) return false;
  return mentions.some((m) => (
    !isAllMention(m)
    && (
      m?.id?.open_id === botOpenId
      || m?.id?.user_id === botOpenId
      || m?.open_id === botOpenId
    )
  ));
}

/**
 * Stream an inbound attachment directly to disk with `mode: 0o600` while
 * counting raw bytes on the fly (never buffering 25MB in JS heap). Immediately
 * aborts and unlinks any partial file on overflow, stream error, or abort.
 */
export async function writeStreamBounded(stream, destPath, maxBytes, signal) {
  if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
    throw new Error('Feishu attachment download returned no readable stream');
  }
  signal?.throwIfAborted();
  const ws = createWriteStream(destPath, { mode: 0o600 });
  let wsError = null;
  let total = 0;
  const onWsError = (err) => { wsError = err; };
  const onSrcError = () => {};
  ws.on('error', onWsError);
  if (typeof stream.on === 'function') {
    stream.on('error', onSrcError);
  }

  const detachListenersWhenClosed = () => {
    if (ws.closed) {
      ws.off('error', onWsError);
    } else {
      ws.once('close', () => ws.off('error', onWsError));
    }
    if (typeof stream.off === 'function') {
      if (stream.closed || stream.readableEnded) {
        stream.off('error', onSrcError);
      } else if (typeof stream.once === 'function') {
        stream.once('close', () => stream.off('error', onSrcError));
      }
    }
  };

  const onAbort = () => {
    const reason = signal?.reason ?? new DOMException('Attachment download aborted', 'AbortError');
    try {
      if (!stream.destroyed) stream?.destroy?.(reason);
    } catch {
      // ignore destroy errors
    }
    try {
      if (!ws.destroyed) ws.destroy(reason);
    } catch {
      // ignore destroy errors
    }
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const closeWriteStream = () => new Promise((resolve, reject) => {
    if (wsError) {
      reject(wsError);
      return;
    }
    if (ws.writableEnded) {
      resolve();
      return;
    }
    ws.once('finish', resolve);
    ws.once('error', reject);
    ws.end();
  });

  const destroyAndUnlink = async () => {
    try {
      if (!stream.destroyed) stream?.destroy?.();
    } catch {
      // ignore destroy errors
    }
    await new Promise((resolve) => {
      if (ws.closed) {
        resolve();
        return;
      }
      ws.once('close', resolve);
      if (!ws.destroyed) {
        ws.destroy();
      }
    });
    await unlink(destPath).catch(() => {});
  };

  try {
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      if (wsError) throw wsError;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        const maxMb = Math.round((maxBytes / (1024 * 1024)) * 100) / 100;
        throw Object.assign(
          new Error(`Attachment exceeds ${maxMb} MB limit`),
          {
            code: 'attachment-too-large',
            userMessage: `附件大小超过上限 ${maxMb} MB，请压缩后重试。`,
          },
        );
      }
      if (!ws.write(buf)) {
        await new Promise((resolve, reject) => {
          const onDrain = () => {
            ws.off('error', onErr);
            ws.off('close', onClose);
            resolve();
          };
          const onErr = (err) => {
            ws.off('drain', onDrain);
            ws.off('close', onClose);
            reject(err);
          };
          const onClose = () => {
            ws.off('drain', onDrain);
            ws.off('error', onErr);
            reject(wsError ?? new Error('Attachment write stream closed early'));
          };
          ws.once('drain', onDrain);
          ws.once('error', onErr);
          ws.once('close', onClose);
        });
      }
    }
    signal?.throwIfAborted();
    await closeWriteStream();
    await chmod(destPath, 0o600).catch(() => {});
    return total;
  } catch (error) {
    await destroyAndUnlink();
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    detachListenersWhenClosed();
  }
}

export class OrcaFeishuBridge {
  #client;
  #channel;
  #harness;
  #state;
  #status;
  #allowedSenderOpenIds;
  #botId;
  #botOpenId;
  #defaultOrcaBot;
  #globalDefaultOrcaBot;
  #useHomeChat;
  #groupResponseMode;
  #groupReplyInThread;
  #presentationMode;
  #stepCardPanels;
  #needsYouSync;
  #autoPushAsyncReplies;
  #allowedOutboundDirs;
  #cardRefreshIntervalMs;
  #replyTimeoutMs;
  #repair;
  #onPresentationModeChange;
  #signal;
  #logger;
  #onDiagnostic;
  #maxSeenMessages;
  #seenMessageTtlMs;
  #dedupFlushIntervalMs;
  #maxMessageAgeMs;
  #maxSeenCardActions;
  #cardActionDedupTtlMs;
  #watcherIntervalMs;
  #watcherDebounceMs;
  #deferredTtlMs;
  #needsYouWatchMinIntervalMs;
  #stepPatchMinIntervalMs;
  #pendingCustomAnswerTtlMs;
  #interactionTtlMs;
  #maxPendingCustomAnswers;
  #maxPendingMenus;
  #inboundDebounceMs;
  #now;
  #setTimeoutFn;
  #clearTimeoutFn;

  #chatModeCache;
  #userNameCache;
  #seenMessageIds = new Map();
  #seenCardActions = new Map();
  #seenLoadedPromise = null;
  #interactionsLoadedPromise = null;
  #syncLoadedPromise = null;
  #seenDirty = false;
  #dedupFlushTimer = null;
  #dedupFlushInFlight = null;
  #cardContexts = new Map();
  #queues = new Map();
  #ingressChains = new Map();
  #chatLocks = new Map();
  #activeChatKeys = new Set();
  #activeTurns = new Map();
  #debounceBuckets = new Map();
  #pendingMenus = new Map();
  #pendingInteractions = new Map();
  #interactionInFlight = new Set();
  #pendingCustomAnswer = new Map();
  #watches = new Map();
  #deferred = new Map();
  #watcherInterval = null;
  #watcherDebounceTimer = null;
  #watcherInFlight = null;
  #watcherPendingRescan = false;
  #watcherLastNeedsYouAt = 0;
  #agentStatusUnsub = null;
  #disposed = false;
  #inFlightCount = 0;
  #idleResolvers = [];

  constructor({
    client,
    channel,
    harness,
    state,
    status,
    allowedSenderOpenIds = new Set(['*']),
    botId = 'default',
    botOpenId = null,
    defaultOrcaBot = '',
    globalDefaultOrcaBot = '',
    useHomeChat = true,
    groupResponseMode = FEISHU_GROUP_RESPONSE_MODES.MENTION,
    groupReplyInThread = FEISHU_GROUP_REPLY_IN_THREAD.ALWAYS,
    presentationMode = FEISHU_STEP_PUSH_MODES.STREAMING_CARD,
    stepCardPanels = DEFAULT_FEISHU_STEP_CARD_PANELS,
    needsYouSync = true,
    autoPushAsyncReplies = true,
    allowedOutboundDirs = null,
    cardRefreshIntervalMs = 1_500,
    replyTimeoutMs = 300_000,
    repair = null,
    onPresentationModeChange = null,
    signal,
    logger = console,
    onDiagnostic = () => {},
    maxSeenMessages = MAX_SEEN_MESSAGES,
    seenMessageTtlMs = DEFAULT_SEEN_MESSAGE_TTL_MS,
    dedupFlushIntervalMs = DEFAULT_DEDUP_FLUSH_INTERVAL_MS,
    maxMessageAgeMs = DEFAULT_MAX_MESSAGE_AGE_MS,
    maxSeenCardActions = MAX_SEEN_CARD_ACTIONS,
    cardActionDedupTtlMs = DEFAULT_CARD_ACTION_DEDUP_TTL_MS,
    watcherIntervalMs = DEFAULT_WATCHER_INTERVAL_MS,
    watcherDebounceMs = DEFAULT_WATCHER_DEBOUNCE_MS,
    deferredTtlMs = DEFAULT_DEFERRED_TTL_MS,
    needsYouWatchMinIntervalMs = DEFAULT_NEEDS_YOU_WATCH_MIN_INTERVAL_MS,
    stepPatchMinIntervalMs = DEFAULT_STEP_PATCH_MIN_INTERVAL_MS,
    pendingCustomAnswerTtlMs = DEFAULT_PENDING_CUSTOM_ANSWER_TTL_MS,
    interactionTtlMs = DEFAULT_INTERACTION_TTL_MS,
    maxPendingCustomAnswers = MAX_PENDING_CUSTOM_ANSWERS,
    maxPendingMenus = MAX_PENDING_MENUS,
    inboundDebounceMs = 0,
    now = () => Date.now(),
    setTimeoutFn = (fn, ms) => {
      const handle = setTimeout(fn, ms);
      handle?.unref?.();
      return handle;
    },
    clearTimeoutFn = (handle) => clearTimeout(handle),
  }) {
    if (!client) throw new TypeError('OrcaFeishuBridge requires a Feishu client');
    if (!channel) throw new TypeError('OrcaFeishuBridge requires a Feishu channel');
    if (!harness) throw new TypeError('OrcaFeishuBridge requires an OrcaBotHarnessClient');
    if (!state) throw new TypeError('OrcaFeishuBridge requires a session state store');

    this.#client = client;
    this.#channel = channel;
    this.#harness = harness;
    this.#state = state;
    this.#status = status ?? {};
    this.#allowedSenderOpenIds = new Set(allowedSenderOpenIds);
    this.#botId = String(botId || 'default');
    this.#botOpenId = nonEmpty(botOpenId);
    this.#defaultOrcaBot = nonEmpty(defaultOrcaBot) ?? '';
    this.#globalDefaultOrcaBot = nonEmpty(globalDefaultOrcaBot) ?? '';
    this.#useHomeChat = useHomeChat !== false;
    this.#groupResponseMode = normalizeFeishuGroupResponseMode(groupResponseMode);
    this.#groupReplyInThread = normalizeFeishuGroupReplyInThread(groupReplyInThread);
    this.#presentationMode = normalizeFeishuStepPushMode(presentationMode);
    this.#stepCardPanels = normalizeFeishuStepCardPanels(stepCardPanels);
    this.#needsYouSync = needsYouSync !== false;
    this.#autoPushAsyncReplies = autoPushAsyncReplies !== false;
    this.#allowedOutboundDirs = Array.isArray(allowedOutboundDirs) && allowedOutboundDirs.length > 0
      ? [...allowedOutboundDirs]
      : null;
    this.#cardRefreshIntervalMs = Math.max(500, Number(cardRefreshIntervalMs) || 1_500);
    this.#replyTimeoutMs = Math.max(10_000, Number(replyTimeoutMs) || 300_000);
    this.#repair = repair;
    this.#onPresentationModeChange = typeof onPresentationModeChange === 'function' ? onPresentationModeChange : null;
    this.#signal = signal;
    this.#logger = logger;
    this.#onDiagnostic = onDiagnostic;
    this.#maxSeenMessages = Math.max(1, Math.round(Number(maxSeenMessages) || MAX_SEEN_MESSAGES));
    this.#seenMessageTtlMs = Math.max(0, Number(seenMessageTtlMs ?? DEFAULT_SEEN_MESSAGE_TTL_MS));
    this.#dedupFlushIntervalMs = Math.max(0, Number(dedupFlushIntervalMs ?? DEFAULT_DEDUP_FLUSH_INTERVAL_MS));
    this.#maxMessageAgeMs = Math.max(0, Number(maxMessageAgeMs ?? DEFAULT_MAX_MESSAGE_AGE_MS));
    this.#maxSeenCardActions = Math.max(1, Math.round(Number(maxSeenCardActions) || MAX_SEEN_CARD_ACTIONS));
    this.#cardActionDedupTtlMs = Math.max(0, Number(cardActionDedupTtlMs ?? DEFAULT_CARD_ACTION_DEDUP_TTL_MS));
    this.#watcherIntervalMs = Math.max(0, Number(watcherIntervalMs ?? DEFAULT_WATCHER_INTERVAL_MS));
    this.#watcherDebounceMs = Math.max(0, Number(watcherDebounceMs ?? DEFAULT_WATCHER_DEBOUNCE_MS));
    this.#deferredTtlMs = Math.max(1_000, Number(deferredTtlMs ?? DEFAULT_DEFERRED_TTL_MS));
    this.#needsYouWatchMinIntervalMs = Math.max(0, Number(needsYouWatchMinIntervalMs ?? DEFAULT_NEEDS_YOU_WATCH_MIN_INTERVAL_MS));
    this.#stepPatchMinIntervalMs = Math.max(0, Number(stepPatchMinIntervalMs ?? DEFAULT_STEP_PATCH_MIN_INTERVAL_MS));
    this.#pendingCustomAnswerTtlMs = Math.max(1, Number(pendingCustomAnswerTtlMs ?? DEFAULT_PENDING_CUSTOM_ANSWER_TTL_MS));
    this.#interactionTtlMs = Math.max(0, Number(interactionTtlMs ?? DEFAULT_INTERACTION_TTL_MS));
    this.#maxPendingCustomAnswers = Math.max(1, Math.round(Number(maxPendingCustomAnswers || MAX_PENDING_CUSTOM_ANSWERS)));
    this.#maxPendingMenus = Math.max(1, Math.round(Number(maxPendingMenus || MAX_PENDING_MENUS)));
    this.#inboundDebounceMs = Math.max(0, Number(inboundDebounceMs ?? 0));
    this.#now = typeof now === 'function' ? now : () => Date.now();
    this.#setTimeoutFn = setTimeoutFn;
    this.#clearTimeoutFn = clearTimeoutFn;

    this.#chatModeCache = new ChatModeCache({
      onDiagnostic: (message, meta) => this.#emitDiagnostic('warn', message, meta),
      now: this.#now,
    });
    this.#userNameCache = new UserNameCache({
      logger: this.#logger,
      onDiagnostic: (message, meta) => this.#emitDiagnostic('debug', message, meta),
      now: this.#now,
    });

    this.#seenLoadedPromise = this.#loadPersistedSeenMessageIds();
    this.#interactionsLoadedPromise = this.#loadPersistedInteractions();
    this.#syncLoadedPromise = this.#loadPersistedSyncState();
    this.#signal?.addEventListener('abort', () => {
      this.#stopWatcher();
      this.#clearAllDebounceBuckets();
    }, { once: true });
    maybeScheduleInboundCleanup();
  }

  async init() {
    await Promise.all([
      this.#ensureSeenLoaded(),
      this.#ensureInteractionsLoaded(),
      this.#ensureSyncLoaded(),
    ]);
    if (!this.#disposed && !this.#signal?.aborted) {
      this.#startWatcher();
    }
  }

  async #loadPersistedInteractions() {
    if (typeof this.#state.loadInteractions !== 'function') return;
    try {
      const loaded = await this.#state.loadInteractions({ now: this.#now() });
      if (loaded?.interactions && typeof loaded.interactions === 'object') {
        for (const [id, raw] of Object.entries(loaded.interactions)) {
          if (this.#pendingInteractions.has(id)) continue;
          const record = deserializeInteractionState({ ...raw, id });
          if (record && !record.completed && !record.answered) {
            this.#pendingInteractions.set(id, record);
          }
        }
      }
      if (loaded?.pendingCustomAnswers && typeof loaded.pendingCustomAnswers === 'object') {
        const nowMs = this.#now();
        for (const [convKey, entry] of Object.entries(loaded.pendingCustomAnswers)) {
          if (!this.#pendingCustomAnswer.has(convKey) && entry?.interactionId && this.#pendingInteractions.has(entry.interactionId)) {
            const createdAt = Number(entry.createdAt) || nowMs;
            const expiresAt = Number(entry.expiresAt) || (createdAt + this.#pendingCustomAnswerTtlMs);
            if (nowMs >= expiresAt) continue;
            this.#pendingCustomAnswer.set(convKey, {
              interactionId: entry.interactionId,
              questionIndex: Number(entry.questionIndex) || 0,
              createdAt,
              expiresAt,
            });
          }
        }
        this.#prunePendingCustomAnswers(nowMs);
      }
    } catch (error) {
      this.#logger?.warn?.(`[orca-feishu-im] failed to load persisted interactions: ${error?.message || error}`);
    }
  }

  async #ensureInteractionsLoaded() {
    if (this.#interactionsLoadedPromise) {
      await this.#interactionsLoadedPromise;
      this.#interactionsLoadedPromise = null;
    }
  }

  async #loadPersistedSyncState() {
    if (typeof this.#state.loadSyncState !== 'function') return;
    try {
      const loaded = await this.#state.loadSyncState({ now: this.#now() });
      if (loaded?.watches && typeof loaded.watches === 'object') {
        for (const [convKey, watch] of Object.entries(loaded.watches)) {
          if (!this.#watches.has(convKey) && watch) {
            this.#watches.set(convKey, watch);
          }
        }
      }
      if (Array.isArray(loaded?.deferred)) {
        for (const item of loaded.deferred) {
          if (item?.id && !this.#deferred.has(item.id)) {
            this.#deferred.set(item.id, item);
          }
        }
      }
    } catch (error) {
      this.#logger?.warn?.(`[orca-feishu-im] failed to load persisted sync state: ${error?.message || error}`);
    }
  }

  async #ensureSyncLoaded() {
    if (this.#syncLoadedPromise) {
      await this.#syncLoadedPromise;
      this.#syncLoadedPromise = null;
    }
  }

  async #persistSyncState() {
    if (typeof this.#state.saveSyncState !== 'function') return;
    try {
      await this.#state.saveSyncState({
        watches: Object.fromEntries(this.#watches.entries()),
        deferred: [...this.#deferred.values()],
      }, { now: this.#now() });
    } catch (error) {
      this.#logger?.warn?.(`[orca-feishu-im] failed to persist sync state: ${error?.message || error}`);
    }
  }

  #startWatcher() {
    if (this.#disposed || this.#signal?.aborted) return;
    if (!this.#agentStatusUnsub && typeof this.#harness.onAgentStatusChanged === 'function') {
      this.#agentStatusUnsub = this.#harness.onAgentStatusChanged((event) => {
        if (this.#disposed || this.#signal?.aborted) return;
        const st = typeof event?.state === 'string' ? event.state.trim().toLowerCase() : '';
        if (st && !WATCH_WAKE_STATES.has(st)) return;
        this.#scheduleDebouncedWatcherTick({ forceNeedsYou: true, reason: 'agent_status_event' });
      });
    }
    if (this.#watcherInterval === null && this.#watcherIntervalMs > 0) {
      this.#watcherInterval = setInterval(() => {
        if (this.#disposed || this.#signal?.aborted) {
          this.#stopWatcher();
          return;
        }
        void this.runWatcherTick({ reason: 'interval' }).catch((error) => {
          this.#logger?.warn?.(`[orca-feishu-im] watcher interval tick failed: ${error?.message || error}`);
        });
      }, this.#watcherIntervalMs);
      this.#watcherInterval.unref?.();
    }
  }

  #stopWatcher() {
    if (this.#agentStatusUnsub) {
      try {
        this.#agentStatusUnsub();
      } catch {
        // ignore unsubscribe failures
      }
      this.#agentStatusUnsub = null;
    }
    if (this.#watcherInterval !== null) {
      clearInterval(this.#watcherInterval);
      this.#watcherInterval = null;
    }
    if (this.#watcherDebounceTimer !== null) {
      this.#clearTimeoutFn(this.#watcherDebounceTimer);
      this.#watcherDebounceTimer = null;
    }
    this.#watcherPendingRescan = false;
  }

  #scheduleDebouncedWatcherTick({ forceNeedsYou = false, reason = 'event' } = {}) {
    if (this.#disposed || this.#signal?.aborted) return;
    if (this.#watcherDebounceTimer !== null) {
      this.#clearTimeoutFn(this.#watcherDebounceTimer);
      this.#watcherDebounceTimer = null;
    }
    if (this.#watcherDebounceMs === 0) {
      void this.runWatcherTick({ forceNeedsYou, reason }).catch((error) => {
        this.#logger?.warn?.(`[orca-feishu-im] watcher event tick failed: ${error?.message || error}`);
      });
      return;
    }
    this.#watcherDebounceTimer = this.#setTimeoutFn(() => {
      this.#watcherDebounceTimer = null;
      if (this.#disposed || this.#signal?.aborted) return;
      void this.runWatcherTick({ forceNeedsYou, reason }).catch((error) => {
        this.#logger?.warn?.(`[orca-feishu-im] watcher debounced tick failed: ${error?.message || error}`);
      });
    }, this.#watcherDebounceMs);
  }

  async #loadPersistedSeenMessageIds() {
    if (typeof this.#state.loadSeenMessageIds !== 'function') return;
    try {
      const entries = await this.#state.loadSeenMessageIds({
        now: this.#now(),
        ttlMs: this.#seenMessageTtlMs,
        maxEntries: this.#maxSeenMessages,
      });
      if (!Array.isArray(entries)) return;
      for (const item of entries) {
        if (!Array.isArray(item) || item.length < 2) continue;
        const [id, ts] = item;
        if (typeof id === 'string' && id && Number.isFinite(Number(ts)) && !this.#seenMessageIds.has(id)) {
          this.#seenMessageIds.set(id, Number(ts));
        }
      }
      this.#pruneSeenMessageIds(this.#now());
    } catch (error) {
      this.#logger?.warn?.(`[orca-feishu-im] failed to load persisted seenMessageIds: ${error?.message || error}`);
    }
  }

  async #ensureSeenLoaded() {
    if (this.#seenLoadedPromise) {
      await this.#seenLoadedPromise;
      this.#seenLoadedPromise = null;
    }
  }

  #pruneSeenMessageIds(nowMs) {
    if (this.#seenMessageTtlMs > 0) {
      for (const [id, seenAt] of this.#seenMessageIds) {
        if (nowMs - seenAt > this.#seenMessageTtlMs) {
          this.#seenMessageIds.delete(id);
        }
      }
    }
    while (this.#seenMessageIds.size > this.#maxSeenMessages) {
      const oldest = this.#seenMessageIds.keys().next().value;
      this.#seenMessageIds.delete(oldest);
    }
  }

  #scheduleDedupFlush() {
    if (this.#signal?.aborted) return;
    if (typeof this.#state.saveSeenMessageIds !== 'function') return;
    if (this.#dedupFlushTimer != null) return;
    if (this.#dedupFlushIntervalMs === 0) {
      void this.flush();
      return;
    }
    this.#dedupFlushTimer = setTimeout(() => {
      this.#dedupFlushTimer = null;
      void this.flush();
    }, this.#dedupFlushIntervalMs);
    this.#dedupFlushTimer.unref?.();
  }

  async flush() {
    if (this.#dedupFlushTimer != null) {
      clearTimeout(this.#dedupFlushTimer);
      this.#dedupFlushTimer = null;
    }
    if (typeof this.#state.saveSeenMessageIds !== 'function') {
      this.#seenDirty = false;
      return;
    }
    while (this.#dedupFlushInFlight) {
      await this.#dedupFlushInFlight;
    }
    if (!this.#seenDirty) return;
    const run = (async () => {
      while (this.#seenDirty) {
        this.#seenDirty = false;
        const nowMs = this.#now();
        this.#pruneSeenMessageIds(nowMs);
        const snapshot = [...this.#seenMessageIds.entries()];
        try {
          await this.#state.saveSeenMessageIds(snapshot, {
            now: nowMs,
            ttlMs: this.#seenMessageTtlMs,
            maxEntries: this.#maxSeenMessages,
          });
        } catch (error) {
          this.#seenDirty = true;
          this.#logger?.warn?.(`[orca-feishu-im] failed to persist seenMessageIds: ${error?.message || error}`);
          break;
        }
      }
    })();
    this.#dedupFlushInFlight = run;
    try {
      await run;
    } finally {
      if (this.#dedupFlushInFlight === run) {
        this.#dedupFlushInFlight = null;
      }
    }
  }

  #clearAllDebounceBuckets() {
    for (const bucket of this.#debounceBuckets.values()) {
      if (bucket.timer != null) {
        this.#clearTimeoutFn(bucket.timer);
        bucket.timer = null;
      }
      for (const resolve of bucket.resolvers.splice(0)) {
        resolve();
      }
    }
    this.#debounceBuckets.clear();
  }

  async dispose() {
    this.#disposed = true;
    this.#stopWatcher();
    this.#clearAllDebounceBuckets();
    for (const turn of this.#activeTurns.values()) {
      try {
        turn.abortController?.abort(new DOMException('Bridge disposed', 'AbortError'));
      } catch {
        // ignore abort failures
      }
    }
    if (this.#watcherInFlight) {
      await this.#watcherInFlight.catch(() => undefined);
    }
    await this.flush();
  }

  setAutoPushAsyncReplies(value) {
    this.#autoPushAsyncReplies = value !== false;
  }

  setAllowedOutboundDirs(dirs) {
    this.#allowedOutboundDirs = Array.isArray(dirs) && dirs.length > 0 ? [...dirs] : null;
  }

  setBotOpenId(value) {
    this.#botOpenId = nonEmpty(value);
  }

  setDefaultOrcaBot(value) {
    this.#defaultOrcaBot = nonEmpty(value) ?? '';
  }

  setGlobalDefaultOrcaBot(value) {
    this.#globalDefaultOrcaBot = nonEmpty(value) ?? '';
  }

  get effectiveDefaultOrcaBot() {
    return this.#defaultOrcaBot || this.#globalDefaultOrcaBot || '';
  }

  setUseHomeChat(value) {
    this.#useHomeChat = value !== false;
  }

  setAllowedSenderOpenIds(ids) {
    this.#allowedSenderOpenIds = new Set(ids);
  }

  setGroupResponseMode(value) {
    this.#groupResponseMode = normalizeFeishuGroupResponseMode(value);
  }

  setGroupReplyInThread(value) {
    this.#groupReplyInThread = normalizeFeishuGroupReplyInThread(value);
  }

  setPresentationMode(value) {
    this.#presentationMode = normalizeFeishuStepPushMode(value);
  }

  setStepCardPanels(value) {
    this.#stepCardPanels = normalizeFeishuStepCardPanels(value);
  }

  setNeedsYouSync(value) {
    this.#needsYouSync = value !== false;
  }

  setCardRefreshIntervalMs(value) {
    this.#cardRefreshIntervalMs = Math.max(500, Number(value) || 1_500);
  }

  async waitForIdle() {
    if (this.#inFlightCount === 0) return;
    await new Promise((resolve) => this.#idleResolvers.push(resolve));
  }

  #rememberMessageId(messageId) {
    if (!messageId) return false;
    const nowMs = this.#now();
    const existing = this.#seenMessageIds.get(messageId);
    if (existing !== undefined) {
      if (this.#seenMessageTtlMs === 0 || nowMs - existing <= this.#seenMessageTtlMs) {
        return true;
      }
      this.#seenMessageIds.delete(messageId);
    }
    this.#seenMessageIds.set(messageId, nowMs);
    this.#pruneSeenMessageIds(nowMs);
    this.#seenDirty = true;
    this.#scheduleDedupFlush();
    return false;
  }

  #emitDiagnostic(level, message, meta = {}) {
    try {
      this.#onDiagnostic({ level, message, botId: this.#botId, at: Date.now(), ...meta });
    } catch {
      // ignore diagnostic sink errors
    }
  }

  #prunePendingMenus(nowMs = this.#now()) {
    for (const [key, menu] of this.#pendingMenus.entries()) {
      if (menu?.createdAt && nowMs - menu.createdAt > PENDING_MENU_TTL_MS) {
        this.#pendingMenus.delete(key);
      }
    }
    while (this.#pendingMenus.size > this.#maxPendingMenus) {
      const oldest = this.#pendingMenus.keys().next().value;
      this.#pendingMenus.delete(oldest);
    }
  }

  #isInteractionValid(interaction, nowMs = this.#now()) {
    if (!interaction || interaction.completed || interaction.answered) return false;
    if (this.#interactionTtlMs > 0) {
      const lastActive = interaction.updatedAt ?? interaction.createdAt ?? nowMs;
      if (nowMs - lastActive > this.#interactionTtlMs) return false;
    }
    return true;
  }

  #prunePendingInteractions(nowMs = this.#now()) {
    for (const [id, interaction] of this.#pendingInteractions.entries()) {
      if (!this.#isInteractionValid(interaction, nowMs)) {
        this.#pendingInteractions.delete(id);
      }
    }
    while (this.#pendingInteractions.size > MAX_PENDING_INTERACTIONS) {
      const oldest = this.#pendingInteractions.keys().next().value;
      this.#pendingInteractions.delete(oldest);
    }
  }

  #prunePendingCustomAnswers(nowMs = this.#now()) {
    for (const [convKey, entry] of this.#pendingCustomAnswer.entries()) {
      const expiresAt = Number.isFinite(Number(entry?.expiresAt))
        ? Number(entry.expiresAt)
        : (Number(entry?.createdAt) || 0) + this.#pendingCustomAnswerTtlMs;
      const interaction = entry?.interactionId ? this.#pendingInteractions.get(entry.interactionId) : null;
      if (nowMs >= expiresAt || !this.#isInteractionValid(interaction, nowMs)) {
        this.#pendingCustomAnswer.delete(convKey);
      }
    }
    while (this.#pendingCustomAnswer.size > this.#maxPendingCustomAnswers) {
      const oldest = this.#pendingCustomAnswer.keys().next().value;
      this.#pendingCustomAnswer.delete(oldest);
    }
  }

  #setPendingMenu(convKey, menu) {
    const nowMs = this.#now();
    this.#pendingMenus.delete(convKey);
    this.#pendingMenus.set(convKey, { ...menu, createdAt: nowMs });
    this.#prunePendingMenus(nowMs);
  }

  #setPendingCustomAnswer(convKey, entry) {
    const nowMs = this.#now();
    const createdAt = Number.isFinite(Number(entry.createdAt)) ? Number(entry.createdAt) : nowMs;
    const expiresAt = Number.isFinite(Number(entry.expiresAt))
      ? Number(entry.expiresAt)
      : createdAt + this.#pendingCustomAnswerTtlMs;
    const normalized = {
      interactionId: String(entry.interactionId),
      questionIndex: Number(entry.questionIndex) || 0,
      createdAt,
      expiresAt,
    };
    this.#pendingCustomAnswer.delete(convKey);
    this.#pendingCustomAnswer.set(convKey, normalized);
    this.#prunePendingCustomAnswers(nowMs);
    return normalized;
  }

  async #rememberCardContext(messageId, ctx) {
    if (!messageId || !ctx?.convKey) return;
    const record = {
      convKey: ctx.convKey,
      chatId: ctx.chatId ?? null,
      chatType: ctx.chatType ?? null,
      threadId: ctx.threadId ?? null,
    };
    this.#cardContexts.set(messageId, record);
    if (this.#cardContexts.size > MAX_CARD_CONTEXTS) {
      const oldest = this.#cardContexts.keys().next().value;
      this.#cardContexts.delete(oldest);
    }
    await this.#state.rememberCardContext?.(messageId, record)?.catch?.(() => {});
  }

  #createThreadSession({
    convKey,
    chatId,
    chatType,
    threadId = null,
    senderOpenId = null,
    replyInThread = false,
    replyTo = null,
    onConvKeyChanged = null,
    withBindingLock = null,
  } = {}) {
    const convContext = normalizeConvContext({ convKey, chatId, chatType, threadId, senderOpenId });
    const session = {
      convContext,
      replyInThread: Boolean(replyInThread),
      sentCardMessageIds: new Set(),
      createdInteractionIds: new Set(),
      lookedUpMissingThread: false,
      migrationChain: Promise.resolve(),
      get convKey() {
        return convContext.convKey;
      },
      get threadId() {
        return convContext.threadId;
      },
      trackCardMessageId: (messageId) => {
        if (typeof messageId === 'string' && messageId) {
          session.sentCardMessageIds.add(messageId);
        }
      },
      trackInteraction: (interactionId) => {
        if (typeof interactionId === 'string' && interactionId) {
          session.createdInteractionIds.add(interactionId);
        }
      },
      onReplyThreadId: (rawThreadId, meta = {}) => {
        const run = session.migrationChain
          .catch(() => undefined)
          .then(() => this.#handleReplyThreadId(session, rawThreadId, {
            replyTo,
            onConvKeyChanged,
            withBindingLock,
            ...meta,
          }));
        session.migrationChain = run.catch(() => undefined);
        return run;
      },
    };
    return session;
  }

  async #handleReplyThreadId(session, rawThreadId, {
    messageId = null,
    fallbackNonThread = false,
    replyTo = null,
    onConvKeyChanged = null,
    withBindingLock = null,
  } = {}) {
    if (this.#disposed || this.#signal?.aborted) return;
    const { convContext } = session;
    const chatId = convContext.chatId;
    const chatType = convContext.chatType;
    if (!chatId || chatType === 'p2p') return;

    if (fallbackNonThread === true) {
      session.replyInThread = false;
      convContext.threadId = null;
      if (isProvisionalRootKey(convContext.convKey)) {
        await this.#migrateConversationState(session, `group:${chatId}`, {
          threadId: null,
          replyInThread: false,
          replyTo: null,
          onConvKeyChanged,
          withBindingLock,
        });
      }
      return;
    }

    // Only migrate from provisional `:root:` or non-thread `group:<chatId>` keys;
    // never overwrite an already-canonical `group:<chatId>:thread:<tid>` key.
    const currentKey = convContext.convKey;
    if (!isProvisionalRootKey(currentKey) && currentKey !== `group:${chatId}`) {
      return;
    }

    let resolvedThreadId = nonEmpty(rawThreadId);
    if (
      !resolvedThreadId
      && !convContext.threadId
      && isProvisionalRootKey(currentKey)
      && !session.lookedUpMissingThread
    ) {
      session.lookedUpMissingThread = true;
      resolvedThreadId = await lookupMessageThreadId(
        nonEmpty(messageId) ?? nonEmpty(replyTo),
        this.#client,
        { signal: this.#signal },
      ).catch(() => null);
    }
    if (!resolvedThreadId) return;

    const nextConvKey = groupThreadKey(chatId, resolvedThreadId);
    if (currentKey === nextConvKey && convContext.threadId === resolvedThreadId) {
      return;
    }

    await this.#migrateConversationState(session, nextConvKey, {
      threadId: resolvedThreadId,
      replyInThread: true,
      replyTo,
      onConvKeyChanged,
      withBindingLock,
    });
  }

  async #migrateConversationState(session, nextConvKey, {
    threadId = null,
    replyInThread = false,
    replyTo = null,
    onConvKeyChanged = null,
    withBindingLock = null,
  } = {}) {
    const applyMigration = async () => {
      const { convContext } = session;
      const oldConvKey = convContext.convKey;
      const { chatId, chatType, senderOpenId } = convContext;

      convContext.convKey = nextConvKey;
      convContext.threadId = threadId ?? null;

      if (oldConvKey && oldConvKey !== nextConvKey) {
        // 0. Synchronously migrate live queue chain, active turn, and pending menus
        // BEFORE any await so concurrent follow-ups arriving in the newly opened thread
        // strictly serialize behind Turn 1 and never clobber `#activeTurns`.
        this.#migrateQueue(oldConvKey, nextConvKey);

        const activeTurn = this.#activeTurns.get(oldConvKey);
        if (activeTurn) {
          this.#activeTurns.delete(oldConvKey);
          activeTurn.convKey = nextConvKey;
          this.#activeTurns.set(nextConvKey, activeTurn);
        }

        const pendingMenu = this.#pendingMenus.get(oldConvKey);
        if (pendingMenu) {
          this.#pendingMenus.delete(oldConvKey);
          this.#pendingMenus.set(nextConvKey, pendingMenu);
        }

        // 1. Migrate persisted session binding (CAS-safe; never clobber an existing target binding)
        const oldBinding = await this.#state.getBinding(oldConvKey).catch(() => null);
        const existingTarget = await this.#state.getBinding(nextConvKey).catch(() => null);
        let migratedRevision = existingTarget
          ? (Number.isInteger(existingTarget.revision) ? existingTarget.revision : 0)
          : null;
        let targetExisted = Boolean(existingTarget);

        if (oldBinding) {
          if (!existingTarget) {
            const { revision: _rev, updatedAt: _upd, ...payload } = oldBinding;
            const cas = await this.#setBindingIfRevision(nextConvKey, payload, null).catch(() => ({ updated: false }));
            if (cas?.updated) {
              migratedRevision = cas.revision;
              targetExisted = false;
            } else {
              migratedRevision = cas?.revision ?? null;
              targetExisted = true;
            }
          }
          if (isProvisionalRootKey(oldConvKey)) {
            await this.#state.deleteBinding?.(oldConvKey)?.catch?.(() => {});
          }
        }

        if (typeof onConvKeyChanged === 'function') {
          onConvKeyChanged({
            oldConvKey,
            nextConvKey,
            threadId: threadId ?? null,
            migratedRevision,
            targetExisted,
          });
        }

        // 2. Migrate pending custom answer (in-memory & persisted)
        const pendingCustom = this.#pendingCustomAnswer.get(oldConvKey);
        if (pendingCustom) {
          const nowMs = this.#now();
          this.#pendingCustomAnswer.delete(oldConvKey);
          this.#pendingCustomAnswer.set(nextConvKey, pendingCustom);
          await this.#state.savePendingCustomAnswer?.(oldConvKey, null, { now: nowMs })?.catch?.(() => {});
          await this.#state.savePendingCustomAnswer?.(nextConvKey, pendingCustom, { now: nowMs })?.catch?.(() => {});
        }

        // 5. Migrate active Needs you interactions (in-memory & persisted)
        for (const interaction of this.#pendingInteractions.values()) {
          if (interaction.convKey === oldConvKey || session.createdInteractionIds.has(interaction.id)) {
            interaction.convKey = nextConvKey;
            interaction.convContext = normalizeConvContext({
              convKey: nextConvKey,
              chatId,
              chatType,
              threadId: threadId ?? null,
              senderOpenId,
            });
            interaction.replyInThread = Boolean(replyInThread);
            await this.#persistInteraction(interaction);
          }
        }

        // 6. Migrate watches and deferred deliveries (in-memory & persisted)
        let syncChanged = false;
        const oldWatch = this.#watches.get(oldConvKey);
        if (oldWatch) {
          this.#watches.delete(oldConvKey);
          if (!this.#watches.has(nextConvKey)) {
            oldWatch.convKey = nextConvKey;
            oldWatch.target = normalizeTargetRecord({
              ...(oldWatch.target ?? {}),
              chatId: oldWatch.target?.chatId ?? chatId ?? null,
              chatType: oldWatch.target?.chatType ?? chatType ?? null,
              threadId: threadId ?? null,
              senderOpenId: oldWatch.target?.senderOpenId ?? senderOpenId ?? null,
              replyToMessageId: replyInThread ? (oldWatch.target?.replyToMessageId ?? replyTo ?? null) : null,
            });
            oldWatch.updatedAt = this.#now();
            this.#watches.set(nextConvKey, oldWatch);
          }
          syncChanged = true;
        }
        for (const def of this.#deferred.values()) {
          if (def.convKey === oldConvKey) {
            def.convKey = nextConvKey;
            def.threadId = threadId ?? null;
            def.replyInThread = Boolean(replyInThread);
            if (def.target && typeof def.target === 'object') {
              def.target.threadId = threadId ?? null;
            }
            syncChanged = true;
          }
        }
        if (syncChanged) {
          await this.#persistSyncState();
        }
      }

      // 7. Remember target under canonical convKey
      if (chatId) {
        await this.#state.rememberTarget?.(
          nextConvKey,
          normalizeTargetRecord({
            chatId,
            chatType,
            threadId: threadId ?? null,
            senderOpenId,
            ...(replyInThread && replyTo ? { replyToMessageId: replyTo } : {}),
          }),
        )?.catch?.(() => {});
      }

      // 8. Re-remember any cards already created under this session or oldConvKey
      const cardIdsToUpdate = new Set(session.sentCardMessageIds);
      if (oldConvKey && oldConvKey !== nextConvKey) {
        for (const [msgId, ctx] of this.#cardContexts.entries()) {
          if (ctx?.convKey === oldConvKey) {
            cardIdsToUpdate.add(msgId);
          }
        }
      }
      for (const msgId of cardIdsToUpdate) {
        await this.#rememberCardContext(msgId, convContext);
      }
    };

    if (typeof withBindingLock === 'function') {
      await withBindingLock(applyMigration);
    } else {
      await applyMigration();
    }
  }

  async #changePresentationMode(nextMode) {
    const normalized = normalizeFeishuStepPushMode(nextMode);
    this.#presentationMode = normalized;
    if (this.#onPresentationModeChange) {
      try {
        await this.#onPresentationModeChange(normalized);
      } catch (error) {
        this.#emitDiagnostic('warn', `Failed to persist presentation mode ${normalized}: ${error?.message || error}`);
      }
    }
    return normalized;
  }

  isAuthorizedCardAction(event) {
    if (this.#allowedSenderOpenIds.has('*')) return true;
    const operatorOpenId = strictCardOperatorOpenId(event);
    return Boolean(operatorOpenId && this.#allowedSenderOpenIds.has(operatorOpenId));
  }

  isDuplicateCardAction(event, { record = true } = {}) {
    const key = extractCardActionDedupKey(event);
    if (!key) return false;
    const nowMs = this.#now();
    if (this.#cardActionDedupTtlMs > 0) {
      for (const [k, ts] of this.#seenCardActions) {
        if (nowMs - ts > this.#cardActionDedupTtlMs) {
          this.#seenCardActions.delete(k);
        }
      }
    }
    if (this.#seenCardActions.has(key)) {
      return true;
    }
    if (record) {
      this.#seenCardActions.set(key, nowMs);
      while (this.#seenCardActions.size > this.#maxSeenCardActions) {
        const oldest = this.#seenCardActions.keys().next().value;
        this.#seenCardActions.delete(oldest);
      }
    }
    return false;
  }

  async accept(event) {
    try {
      await this.#acceptInner(event);
    } catch (error) {
      if (this.#signal?.aborted || error?.name === 'AbortError') return;
      this.#logger?.error?.('[orca-feishu-im] accept error:', error);
      this.#emitDiagnostic('error', `Inbound accept error: ${error?.message || String(error)}`);
    }
  }

  async #acceptInner(event) {
    if (this.#signal?.aborted) return;
    if (!event?.message) return;
    if (isBotSender(event)) return;

    const senderOpenId = nonEmpty(event.sender?.sender_id?.open_id);
    if (this.#botOpenId && senderOpenId && senderOpenId === this.#botOpenId) return;

    // Filter irrelevant group messages BEFORE dedup and BEFORE metrics so noisy
    // active groups cannot evict handled @bot message IDs or inflate counters.
    const chatType = event.message.chat_type;
    if (chatType !== 'p2p'
      && this.#groupResponseMode === FEISHU_GROUP_RESPONSE_MODES.MENTION
      && !isBotMentioned(event, this.#botOpenId)) {
      return;
    }

    const messageId = nonEmpty(event.message.message_id);

    // Guard against replayed stale messages on worker restart or WS reconnect.
    // Never drop future-skewed timestamps; ignore malformed/missing create_time safely.
    const parsedCreateTime = parseFeishuCreateTimeMs(event.message.create_time);
    if (parsedCreateTime?.invalid) {
      this.#logger?.debug?.('[orca-feishu-im] ignoring malformed message create_time:', event.message.create_time);
    } else if (parsedCreateTime && this.#maxMessageAgeMs > 0) {
      const ageMs = this.#now() - parsedCreateTime.ms;
      if (ageMs > this.#maxMessageAgeMs) {
        this.#emitDiagnostic(
          'info',
          `Skipped stale Feishu message (${Math.round(ageMs / 60_000)}m old)`,
          { messageId, chatId: event.message.chat_id },
        );
        return;
      }
    }

    await this.#ensureSeenLoaded();
    if (this.#signal?.aborted) return;
    if (this.#rememberMessageId(messageId)) return;

    this.#status.messagesReceived = (this.#status.messagesReceived ?? 0) + 1;
    this.#status.lastMessageAt = new Date().toISOString();

    if (!isAllowedSender(event, this.#allowedSenderOpenIds)) {
      this.#status.messagesRejected = (this.#status.messagesRejected ?? 0) + 1;
      this.#status.lastRejectedAt = new Date().toISOString();
      this.#emitDiagnostic('warn', 'Rejected inbound Feishu message from non-allowlisted sender', {
        chatId: event.message.chat_id,
      });
      return;
    }

    const chatId = nonEmpty(event.message.chat_id);
    const eventSenderName = nonEmpty(event.sender?.sender_name) ?? nonEmpty(event.sender?.name);
    if (senderOpenId && eventSenderName) {
      this.#userNameCache.set(senderOpenId, eventSenderName);
    }

    const resolveAndSchedule = async () => {
      let threadId = nonEmpty(event.message.thread_id);
      let chatMode = null;
      let replyInThread = Boolean(threadId && chatType !== 'p2p');

      // Topic groups: the first topic message may omit `thread_id` in the event payload.
      // Check chat_mode and resolve via `im.v1.message.get` (falling back to `root_id` /
      // `message_id` when `chat_mode === 'topic'`) so root and replies share one session.
      // Regular group chats:
      // - When `groupReplyInThread === 'always'` (default): auto-open a thread with
      //   `replyInThread = true` and isolate concurrent top-level `@Bot` messages under
      //   a root-scoped provisional `convKey` until `im.v1.message.reply` returns `thread_id`.
      // - When `groupReplyInThread === 'topic_only'`: keep `replyInThread = false` and
      //   shared `group:<chat_id>` (even for quote replies carrying `root_id`).
      if (chatType !== 'p2p' && !threadId && chatId && messageId) {
        chatMode = await this.#chatModeCache.getMode(chatId, this.#client, { signal: this.#signal });
        if (chatMode === 'topic') {
          replyInThread = true;
          const resolvedThreadId = await lookupMessageThreadId(messageId, this.#client, { signal: this.#signal });
          threadId = resolvedThreadId ?? nonEmpty(event.message.root_id) ?? messageId;
        } else if (this.#groupReplyInThread === FEISHU_GROUP_REPLY_IN_THREAD.ALWAYS) {
          replyInThread = true;
        }
      }

      const effectiveEvent = threadId && threadId !== event.message.thread_id
        ? { ...event, message: { ...event.message, thread_id: threadId } }
        : event;
      const convKey = conversationKey(effectiveEvent, { chatMode, replyInThread });
      const inbound = extractInboundMessage(effectiveEvent, this.#client, { botOpenId: this.#botOpenId });
      const nowMs = this.#now();

      this.#prunePendingMenus(nowMs);
      await this.#ensureInteractionsLoaded();
      this.#prunePendingInteractions(nowMs);

      const cmd = parseCommand(inbound.content);

      // Fast-path lightweight read-only / control slash commands bypass the long-turn queue
      // AND debounce so `/status`, `/menu`, `/help`, `/chats`, `/bots`, `/mode`, `/watch`,
      // `/stop`, `/cancel`, and `/steer` respond immediately during an active turn!
      if (cmd && FAST_PATH_COMMANDS.has(cmd.name)) {
        if (cmd.name === 'cancel') {
          return {
            mode: 'direct',
            run: () => this.#trackInFlight(() => this.#handleCancelCommand({
              convKey, chatId, chatType, threadId, senderOpenId, replyTo: messageId, replyInThread,
            })),
          };
        }
        if (cmd.name === 'steer') {
          return {
            mode: 'direct',
            run: () => this.#trackInFlight(() => this.#handleSteerCommand({
              convKey, chatId, chatType, threadId, senderOpenId, replyTo: messageId, replyInThread, text: cmd.args,
            })),
          };
        }
        if (cmd.name === 'stop') {
          return {
            mode: 'direct',
            run: () => this.#trackInFlight(() => this.#handleStopCommand({
              convKey, chatId, chatType, threadId, senderOpenId, replyTo: messageId, replyInThread,
            })),
          };
        }
        return {
          mode: 'direct',
          run: () => this.#trackInFlight(() => this.#runFastPathCommand({
            cmd, convKey, chatId, chatType, threadId, replyInThread, senderOpenId, replyTo: messageId,
          })),
        };
      }

      // If the user clicked "Other answer..." on a Needs you card, verify the entry is NOT
      // expired AND its referenced interaction is still valid/active before intercepting.
      const pendingCustom = this.#pendingCustomAnswer.get(convKey);
      if (pendingCustom) {
        const expiresAt = Number.isFinite(Number(pendingCustom.expiresAt))
          ? Number(pendingCustom.expiresAt)
          : (Number(pendingCustom.createdAt) || 0) + this.#pendingCustomAnswerTtlMs;
        const targetInteraction = this.#pendingInteractions.get(pendingCustom.interactionId);
        const isValidCustom = nowMs < expiresAt && this.#isInteractionValid(targetInteraction, nowMs);
        if (!isValidCustom) {
          this.#pendingCustomAnswer.delete(convKey);
          await this.#state.savePendingCustomAnswer?.(convKey, null, { now: nowMs })?.catch?.(() => {});
        } else if (inbound.content?.trim() && !cmd) {
          this.#pendingCustomAnswer.delete(convKey);
          await this.#state.savePendingCustomAnswer?.(convKey, null, { now: nowMs })?.catch?.(() => {});
          return {
            mode: 'direct',
            run: () => this.#trackInFlight(() => this.#submitInteractionAnswer({
              interactionId: pendingCustom.interactionId,
              questionIndex: pendingCustom.questionIndex,
              answerText: inbound.content.trim(),
              chatId,
              replyTo: messageId,
              replyInThread,
            })),
          };
        }
      }

      // If a Needs you interaction is active and the user replies with option number(s) (1..N),
      // answer it immediately without queueing behind an active turn.
      const activeInteraction = this.#findActiveInteractionForConv(convKey);
      const rawReplyText = (inbound.content ?? '').trim();
      if (activeInteraction && !cmd && rawReplyText) {
        const q = activeInteraction.questions[activeInteraction.currentIndex];
        if (q && Array.isArray(q.options) && q.options.length > 0) {
          if (q.multi === true && /^\d+(?:[\s,，、]+\d+)*$/u.test(rawReplyText)) {
            const pickedIndices = [...new Set(
              rawReplyText.split(/[\s,，、]+/u).map((n) => Number(n) - 1),
            )].filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < q.options.length)
              .sort((a, b) => a - b);
            if (pickedIndices.length > 0) {
              const chosenLabels = pickedIndices.map((idx) => q.options[idx].label);
              return {
                mode: 'direct',
                run: () => this.#trackInFlight(() => this.#submitInteractionAnswer({
                  interactionId: activeInteraction.id,
                  questionIndex: activeInteraction.currentIndex,
                  answerText: chosenLabels.join('、'),
                  chosenLabels,
                  chatId,
                  replyTo: messageId,
                  replyInThread,
                })),
              };
            }
          } else if (/^\d+$/.test(rawReplyText)) {
            const idx = Number(rawReplyText) - 1;
            if (idx >= 0 && idx < q.options.length) {
              return {
                mode: 'direct',
                run: () => this.#trackInFlight(() => this.#submitInteractionAnswer({
                  interactionId: activeInteraction.id,
                  questionIndex: activeInteraction.currentIndex,
                  answerText: q.options[idx].label,
                  chatId,
                  replyTo: messageId,
                  replyInThread,
                })),
              };
            }
          }
        }
      }

      const payload = {
        event: effectiveEvent,
        convKey,
        chatId,
        chatType,
        threadId,
        replyInThread,
        senderOpenId,
        senderName: eventSenderName,
        messageId,
        inbound,
      };

      const isPendingMenuNumeric = Boolean(/^[1-9]\d*$/.test(rawReplyText) && this.#pendingMenus.has(convKey));
      const canDebounce = this.#inboundDebounceMs > 0
        && !cmd
        && !inbound.replyTo
        && !inbound.card
        && !isPendingMenuNumeric;

      if (canDebounce) {
        const promise = this.#scheduleDebouncedInbound(payload);
        return { mode: 'queued', promise };
      }

      // If this message bypasses debounce (e.g. quoted reply or non-fast-path command),
      // flush any prior pending debounce bucket for the same sender so arrival order is preserved.
      const debounceSender = nonEmpty(senderOpenId)
        || nonEmpty(event?.sender?.sender_id?.user_id)
        || nonEmpty(event?.sender?.sender_id?.union_id)
        || '';
      const bucketKey = `${convKey}\u0000${debounceSender}`;
      if (this.#debounceBuckets.has(bucketKey)) {
        this.#flushDebounceBucket(bucketKey);
      }

      if (!cmd && !isPendingMenuNumeric) {
        void this.#maybeSendQueuedNotice({ convKey, chatId, replyTo: messageId, replyInThread }).catch(() => {});
      }

      // Enqueue synchronously while holding the per-chat ingress lock so arrival
      // order is strictly preserved without awaiting the long turn inside the lock.
      const promise = this.#enqueue(convKey, () => this.#handleInbound(payload));
      return { mode: 'queued', promise };
    };

    const scheduled = chatId
      ? await this.#withIngressOrder(chatId, resolveAndSchedule)
      : await resolveAndSchedule();

    if (scheduled.mode === 'direct') {
      await scheduled.run();
    } else if (scheduled.mode === 'queued') {
      await scheduled.promise;
    }
  }

  #withIngressOrder(chatId, fn) {
    const prev = this.#ingressChains.get(chatId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined);
    this.#ingressChains.set(chatId, tail);
    void tail.finally(() => {
      if (this.#ingressChains.get(chatId) === tail) {
        this.#ingressChains.delete(chatId);
      }
    });
    return run;
  }

  #withChatLock(lockKey, fn, { signal: callSignal = null } = {}) {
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

    const signal = (this.#signal && callSignal && callSignal !== this.#signal)
      ? AbortSignal.any([this.#signal, callSignal])
      : (callSignal ?? this.#signal ?? null);

    return (async () => {
      try {
        if (signal) {
          await new Promise((resolve, reject) => {
            if (signal.aborted) {
              reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
              return;
            }
            let settled = false;
            const onAbort = () => {
              if (settled) return;
              settled = true;
              reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
            };
            signal.addEventListener('abort', onAbort, { once: true });
            prev.catch(() => undefined).then(() => {
              if (settled) return;
              settled = true;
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

  async #setBindingIfRevision(convKey, patch, expectedRevision) {
    if (typeof this.#state.setBindingIfRevision === 'function') {
      return this.#state.setBindingIfRevision(convKey, patch, expectedRevision);
    }
    const current = await this.#state.getBinding(convKey);
    const currentRev = current ? (Number.isInteger(current.revision) ? current.revision : 0) : null;
    const expected = expectedRevision === undefined ? null : expectedRevision;
    if (currentRev !== expected) {
      return { updated: false, binding: current, revision: currentRev };
    }
    const saved = await this.#state.setBinding(convKey, {
      ...(current ?? {}),
      ...patch,
      revision: (currentRev ?? 0) + 1,
    });
    const nextRev = Number.isInteger(saved?.revision) ? saved.revision : (currentRev ?? 0) + 1;
    return { updated: true, binding: saved, revision: nextRev };
  }

  async #trackInFlight(fn) {
    this.#inFlightCount += 1;
    try {
      return await fn();
    } finally {
      this.#inFlightCount -= 1;
      if (this.#inFlightCount === 0) {
        for (const resolve of this.#idleResolvers.splice(0)) resolve();
      }
    }
  }

  #enqueue(convKey, fn) {
    const prevEntry = this.#queues.get(convKey);
    const prev = prevEntry ? prevEntry.promise : Promise.resolve();
    const run = prev
      .catch(() => undefined)
      .then(() => this.#trackInFlight(fn));
    const entry = { promise: run, key: convKey };
    this.#queues.set(convKey, entry);
    void run.catch(() => undefined).finally(() => {
      if (this.#queues.get(entry.key) === entry) {
        this.#queues.delete(entry.key);
      }
    });
    return run;
  }

  #migrateQueue(oldConvKey, nextConvKey) {
    if (!oldConvKey || !nextConvKey || oldConvKey === nextConvKey) return;
    const oldEntry = this.#queues.get(oldConvKey);
    if (!oldEntry) return;
    this.#queues.delete(oldConvKey);

    const existingNext = this.#queues.get(nextConvKey);
    if (!existingNext) {
      oldEntry.key = nextConvKey;
      this.#queues.set(nextConvKey, oldEntry);
      return;
    }

    const combinedPromise = Promise.allSettled([existingNext.promise, oldEntry.promise]).then(() => undefined);
    const combinedEntry = { promise: combinedPromise, key: nextConvKey };
    this.#queues.set(nextConvKey, combinedEntry);
    void combinedPromise.finally(() => {
      if (this.#queues.get(combinedEntry.key) === combinedEntry) {
        this.#queues.delete(combinedEntry.key);
      }
    });
  }

  async #maybeSendQueuedNotice({ convKey, chatId, replyTo, replyInThread }) {
    if (!chatId || this.#disposed || this.#signal?.aborted) return;
    const activeTurn = this.#activeTurns.get(convKey);
    let isBusy = Boolean(activeTurn);
    let queueLabel = activeTurn?.botLabel ?? '';
    if (!isBusy) {
      const binding = await this.#getEffectiveBinding(convKey).catch(() => null);
      if (binding?.botName && binding?.chatId && this.#isChatBusy(binding.botName, binding.chatId)) {
        isBusy = true;
        queueLabel = formatOrcaBotLabel(binding.botName, binding.title || (binding.isHomeChat === true ? 'Home' : ''));
      }
    }
    if (!isBusy) return;
    const targetPrefix = queueLabel ? `${queueLabel} ` : '';
    try {
      await this.#sendText(
        chatId,
        `⏳ 已收到，${targetPrefix}当前有任务处理中，已加入排队（发 \`/steer <内容>\` 可直接插话，发 \`/stop\` 可停止等待）。`,
        { replyTo, replyInThread },
      );
    } catch {
      // Never block or fail the queued turn when notice delivery fails
    }
  }

  #scheduleDebouncedInbound(payload) {
    const debounceSender = nonEmpty(payload.senderOpenId)
      || nonEmpty(payload.event?.sender?.sender_id?.user_id)
      || nonEmpty(payload.event?.sender?.sender_id?.union_id)
      || '';
    const bucketKey = `${payload.convKey}\u0000${debounceSender}`;
    let bucket = this.#debounceBuckets.get(bucketKey);

    const attachmentCountOf = (item) => (
      (Array.isArray(item?.inbound?.images) ? item.inbound.images.length : 0)
      + (Array.isArray(item?.inbound?.files) ? item.inbound.files.length : 0)
    );

    if (bucket) {
      const nextMsgCount = bucket.items.length + 1;
      const nextAttCount = bucket.attachmentCount + attachmentCountOf(payload);
      if (nextMsgCount > MAX_DEBOUNCE_MESSAGES || nextAttCount > MAX_DEBOUNCE_ATTACHMENTS) {
        this.#flushDebounceBucket(bucketKey);
        bucket = null;
      }
    }

    if (!bucket) {
      bucket = {
        key: bucketKey,
        items: [],
        attachmentCount: 0,
        timer: null,
        resolvers: [],
      };
      this.#debounceBuckets.set(bucketKey, bucket);
    }

    bucket.items.push(payload);
    bucket.attachmentCount += attachmentCountOf(payload);

    const waitPromise = new Promise((resolve) => {
      bucket.resolvers.push(resolve);
    });

    if (bucket.timer != null) {
      this.#clearTimeoutFn(bucket.timer);
      bucket.timer = null;
    }

    if (bucket.items.length >= MAX_DEBOUNCE_MESSAGES || bucket.attachmentCount >= MAX_DEBOUNCE_ATTACHMENTS) {
      this.#flushDebounceBucket(bucketKey);
    } else {
      bucket.timer = this.#setTimeoutFn(() => {
        this.#flushDebounceBucket(bucketKey);
      }, this.#inboundDebounceMs);
    }

    return waitPromise;
  }

  #flushDebounceBucket(bucketKey) {
    const bucket = this.#debounceBuckets.get(bucketKey);
    if (!bucket) return;
    this.#debounceBuckets.delete(bucketKey);
    if (bucket.timer != null) {
      this.#clearTimeoutFn(bucket.timer);
      bucket.timer = null;
    }
    const resolvers = bucket.resolvers.splice(0);
    const finishAll = () => {
      for (const resolve of resolvers) resolve();
    };
    if (this.#disposed || this.#signal?.aborted || bucket.items.length === 0) {
      finishAll();
      return;
    }

    const first = bucket.items[0];
    const last = bucket.items.at(-1);
    const mergedText = bucket.items
      .map((item) => (item.inbound?.content ?? '').trim())
      .filter(Boolean)
      .join('\n');
    const mergedImages = bucket.items.flatMap((item) => (Array.isArray(item.inbound?.images) ? item.inbound.images : []));
    const mergedFiles = bucket.items.flatMap((item) => (Array.isArray(item.inbound?.files) ? item.inbound.files : []));
    const mergedPayload = {
      ...last,
      senderName: last.senderName || first.senderName || null,
      inbound: {
        content: mergedText,
        images: mergedImages,
        files: mergedFiles,
      },
    };

    void this.#maybeSendQueuedNotice({
      convKey: mergedPayload.convKey,
      chatId: mergedPayload.chatId,
      replyTo: mergedPayload.messageId,
      replyInThread: mergedPayload.replyInThread,
    }).catch(() => {});

    const queued = this.#enqueue(mergedPayload.convKey, () => this.#handleInbound(mergedPayload));
    void queued.catch(() => undefined).finally(finishAll);
  }

  async #runFastPathCommand({ cmd, convKey, chatId, chatType, threadId, replyInThread, senderOpenId, replyTo }) {
    try {
      if (chatId && !isProvisionalRootKey(convKey)) {
        await this.#state.rememberTarget?.(
          convKey,
          normalizeTargetRecord({
            chatId,
            chatType,
            threadId,
            senderOpenId,
            ...(replyInThread && replyTo ? { replyToMessageId: replyTo } : {}),
          }),
        )?.catch?.((err) => {
          this.#logger?.warn?.(`[orca-feishu-im] failed to remember target for fast-path command: ${err?.message || err}`);
        });
      }
      await this.#handleCommand({
        cmd,
        convKey,
        chatId,
        chatType,
        threadId,
        replyInThread,
        senderOpenId,
        replyTo,
      });
    } catch (error) {
      if (isProvisionalRootKey(convKey)) {
        await this.#state.deleteBinding?.(convKey)?.catch?.(() => {});
      }
      if (this.#signal?.aborted || error?.name === 'AbortError') return;
      this.#logger?.error?.(`[orca-feishu-im] fast-path command /${cmd.name} error:`, error);
      this.#emitDiagnostic('error', `Fast-path command /${cmd.name} failed: ${error?.message || String(error)}`, { convKey });
      await this.#sendText(
        chatId,
        `⚠️ 执行命令 \`/${cmd.name}\` 时发生错误：${error?.message || '未知错误'}`,
        { replyTo, replyInThread },
      ).catch(() => {});
    }
  }

  async #handleCancelCommand({ convKey, chatId, chatType = null, threadId = null, senderOpenId = null, replyTo, replyInThread, threadSession = null }) {
    try {
      const session = threadSession ?? this.#createThreadSession({
        convKey, chatId, chatType, threadId, senderOpenId, replyInThread, replyTo,
      });
      await this.#ensureInteractionsLoaded();
      const hadPending = this.#pendingCustomAnswer.delete(session.convKey);
      await this.#state.savePendingCustomAnswer?.(session.convKey, null, { now: this.#now() })?.catch?.(() => {});
      await this.#sendText(
        chatId,
        hadPending ? '已取消自定义回答。' : '当前没有等待中的自定义回答。',
        { replyTo, replyInThread: session.replyInThread, onReplyThreadId: session.onReplyThreadId },
      );
    } catch (error) {
      this.#logger?.warn?.(`[orca-feishu-im] /cancel failed: ${error?.message || error}`);
    }
  }

  async #handleStopCommand({ convKey, turnId = null, chatId, chatType = null, threadId = null, senderOpenId = null, replyTo, replyInThread, fromCard = false, threadSession = null }) {
    try {
      const session = threadSession ?? (replyTo
        ? this.#createThreadSession({ convKey, chatId, chatType, threadId, senderOpenId, replyInThread, replyTo })
        : null);
      const effectiveConvKey = session?.convKey ?? convKey;
      let activeTurn = effectiveConvKey ? this.#activeTurns.get(effectiveConvKey) : null;
      if (!activeTurn && turnId) {
        for (const turn of this.#activeTurns.values()) {
          if (turn?.turnId === turnId) {
            activeTurn = turn;
            break;
          }
        }
      }
      if (!activeTurn || (turnId && activeTurn.turnId && activeTurn.turnId !== turnId)) {
        await this.#sendText(
          chatId,
          fromCard ? '该任务已结束。' : '当前没有正在进行的任务。',
          {
            replyTo,
            replyInThread: session ? session.replyInThread : replyInThread,
            onReplyThreadId: session?.onReplyThreadId,
          },
        ).catch(() => {});
        return;
      }
      if (activeTurn.stoppedByUser) {
        return;
      }
      activeTurn.stoppedByUser = true;
      activeTurn.abortController?.abort(
        Object.assign(new Error('Stopped by user'), { code: 'user_stopped', name: 'AbortError' }),
      );
      this.#emitDiagnostic('info', `User stopped active turn wait for ${activeTurn.botName || 'bot'}`, { convKey: effectiveConvKey });
    } catch (error) {
      this.#logger?.warn?.(`[orca-feishu-im] /stop failed: ${error?.message || error}`);
    }
  }

  async #handleInbound({ event, convKey, chatId, chatType, threadId, replyInThread, senderOpenId, senderName = null, messageId, inbound }) {
    try {
      if (chatId && !isProvisionalRootKey(convKey)) {
        await this.#state.rememberTarget?.(
          convKey,
          normalizeTargetRecord({
            chatId,
            chatType,
            threadId,
            senderOpenId,
            ...(replyInThread && messageId ? { replyToMessageId: messageId } : {}),
          }),
        )?.catch?.((err) => {
          this.#logger?.warn?.(`[orca-feishu-im] failed to remember inbound target: ${err?.message || err}`);
          this.#emitDiagnostic('warn', `Failed to remember inbound target: ${err?.message || String(err)}`, { convKey });
        });
      }

      // Always fetch full forwarded card body via raw_card_content (falling back to event header text)
      let content = inbound.content ?? '';
      if (inbound.card) {
        const loadedCard = await inbound.card.load({ signal: this.#signal }).catch(() => null);
        if (loadedCard?.content) content = loadedCard.content;
      }

      const trimmed = content.trim();
      const cmd = parseCommand(trimmed);
      if (cmd) {
        this.#pendingMenus.delete(convKey);
        await this.#handleCommand({
          cmd,
          convKey,
          chatId,
          chatType,
          threadId,
          replyInThread,
          senderOpenId,
          replyTo: messageId,
        });
        return;
      }

      // Number-reply fallback for interactive menu / bot list / chat list
      if (/^[1-9]\d*$/.test(trimmed)) {
        const handled = await this.#handleNumberFallback({
          number: Number(trimmed),
          convKey,
          chatId,
          chatType,
          threadId,
          replyInThread,
          senderOpenId,
          replyTo: messageId,
        });
        if (handled) return;
      }

      // Clear any stale menu once the user moves on to an ordinary message
      this.#pendingMenus.delete(convKey);

      // Build complete prompt including quoted reply, merge_forward transcript, group sender name, and downloaded attachments
      const { prompt, downloadErrors } = await this.#buildPromptWithContext({
        text: trimmed,
        inbound,
        messageId,
        chatType,
        senderOpenId,
        senderName,
      });

      if (!prompt) {
        if (downloadErrors.length > 0) {
          await this.#sendText(
            chatId,
            `⚠️ 无法读取附件内容：\n${downloadErrors.join('\n')}`,
            { replyTo: messageId, replyInThread },
          );
          return;
        }
        await this.#sendText(
          chatId,
          '目前支持文本、富文本、图片、文件、语音、视频、表情包、合并转发及引用卡片消息。发送 `/help` 查看可用命令。',
          { replyTo: messageId, replyInThread },
        );
        return;
      }

      await this.#runBotTurn({
        convKey,
        chatId,
        chatType,
        threadId,
        senderOpenId,
        replyTo: messageId,
        replyInThread,
        prompt,
      });
    } catch (error) {
      if (isProvisionalRootKey(convKey)) {
        await this.#state.deleteBinding?.(convKey)?.catch?.(() => {});
      }
      if (this.#signal?.aborted || error?.name === 'AbortError') return;
      this.#logger?.error?.('[orca-feishu-im] inbound handling error:', error);
      this.#emitDiagnostic('error', `Inbound message failed: ${error?.message || String(error)}`, { convKey });
      await this.#sendText(
        chatId,
        `⚠️ 处理消息时发生错误：${error?.message || '未知错误'}`,
        { replyTo: messageId, replyInThread },
      ).catch(() => {});
    }
  }

  async #downloadAttachments({ images = [], files = [], mediaDir, prefix = '' }) {
    const downloaded = [];
    const errors = [];
    const annotations = new Map();
    if (images.length === 0 && files.length === 0) return { downloaded, errors, annotations };

    maybeScheduleInboundCleanup();
    await mkdir(INBOUND_TMP_ROOT, { recursive: true, mode: 0o700 }).catch(() => {});
    await chmod(INBOUND_TMP_ROOT, 0o700).catch(() => {});
    await mkdir(mediaDir, { recursive: true, mode: 0o700 });
    await chmod(mediaDir, 0o700).catch(() => {});

    const usedNames = new Set();
    const reserveName = (candidate, idx) => {
      if (!usedNames.has(candidate)) {
        usedNames.add(candidate);
        return candidate;
      }
      const unique = `${prefix}${String(idx + 1).padStart(2, '0')}-${candidate}`;
      usedNames.add(unique);
      return unique;
    };

    for (const [idx, imageSrc] of images.entries()) {
      try {
        const buf = await imageSrc.load({ signal: this.#signal, maxBytes: DEFAULT_MAX_IMAGE_BYTES });
        const mediaType = detectedImageMediaType(buf) ?? 'image/png';
        const baseName = `${prefix}${imageStorageName(imageSrc.name, mediaType, idx)}`;
        const fileName = reserveName(baseName, idx);
        const filePath = join(mediaDir, fileName);
        await writeFile(filePath, buf, { mode: 0o600 });
        await chmod(filePath, 0o600).catch(() => {});
        downloaded.push({ kind: 'image', path: filePath, name: fileName });
        if (imageSrc.annotationKey) {
          annotations.set(imageSrc.annotationKey, { status: 'downloaded', path: filePath });
        }
      } catch (error) {
        const msg = error?.userMessage || error?.message || '图片下载失败';
        errors.push(msg);
        if (imageSrc.annotationKey) {
          annotations.set(imageSrc.annotationKey, { status: 'failed', reason: msg });
        }
        this.#emitDiagnostic('warn', `Failed to download inbound image: ${error?.message}`);
      }
    }

    for (const [idx, fileSrc] of files.entries()) {
      try {
        const loaded = await fileSrc.load({ signal: this.#signal, maxBytes: MAX_DOWNLOAD_FILE_BYTES });
        const idxPrefix = String(idx + 1).padStart(2, '0');
        const cleanedBase = safeFileName(fileSrc.name, 'attachment.bin');
        const fileName = reserveName(`${prefix}${idxPrefix}-${cleanedBase}`, idx);
        const filePath = join(mediaDir, fileName);
        await writeStreamBounded(loaded.stream, filePath, MAX_DOWNLOAD_FILE_BYTES, this.#signal);
        const item = {
          kind: fileSrc.kind || 'file',
          path: filePath,
          name: fileName,
          ...(Number.isFinite(fileSrc.durationMs) && fileSrc.durationMs > 0 ? { durationMs: fileSrc.durationMs } : {}),
        };
        downloaded.push(item);
        if (fileSrc.annotationKey) {
          annotations.set(fileSrc.annotationKey, { status: 'downloaded', path: filePath });
        }
      } catch (error) {
        const msg = error?.userMessage || error?.message || `文件 ${fileSrc.name || ''} 下载失败`;
        errors.push(msg);
        if (fileSrc.annotationKey) {
          annotations.set(fileSrc.annotationKey, { status: 'failed', reason: msg });
        }
        this.#emitDiagnostic('warn', `Failed to download inbound file: ${error?.message}`);
      }
    }

    return { downloaded, errors, annotations };
  }

  async #buildPromptWithContext({ text, inbound, messageId, chatType = 'p2p', senderOpenId = null, senderName = null }) {
    const sections = [];
    const downloadErrors = [];
    const downloadedPaths = [];
    const mediaDir = join(INBOUND_TMP_ROOT, safeFileName(this.#botId, 'bot'), safeFileName(messageId || randomUUID(), 'msg'));

    if (inbound.replyTo) {
      let quoted = null;
      try {
        quoted = await inbound.replyTo.load({ signal: this.#signal });
      } catch (error) {
        quoted = { unavailableReason: error?.message || 'load-failed' };
      }

      if (quoted) {
        const author = quoted.authorName ? ` (${quoted.authorName})` : '';
        let quotedContent = quoted.content ?? '';
        if ((quoted.images?.length > 0) || (quoted.files?.length > 0)) {
          const qMedia = await this.#downloadAttachments({
            images: quoted.images ?? [],
            files: quoted.files ?? [],
            mediaDir,
            prefix: quoted.isMergeForward ? 'fwd-' : 'quoted-',
          });
          downloadedPaths.push(...qMedia.downloaded);
          // For merge_forward, failed embedded downloads are annotated directly inside
          // the transcript instead of failing or polluting normal error banners unnecessarily.
          if (!quoted.isMergeForward) {
            downloadErrors.push(...qMedia.errors);
          }
          if (quoted.isMergeForward && typeof quoted.formatMergeForwardWithAnnotations === 'function') {
            const annotations = new Map(qMedia.annotations);
            for (const skipped of quoted.skippedAttachments ?? []) {
              if (skipped?.annotationKey && !annotations.has(skipped.annotationKey)) {
                annotations.set(skipped.annotationKey, { status: 'skipped', reason: 'cap 10 reached' });
              }
            }
            quotedContent = quoted.formatMergeForwardWithAnnotations(annotations);
          }
        } else if (Array.isArray(quoted.attachments) && quoted.attachments.length > 0) {
          const summary = quoted.attachments
            .map((a) => (a?.name ? `${a.kind}(${a.name})` : String(a?.kind || 'attachment')))
            .join(', ');
          sections.push(`[引用消息附件${author}] ${summary}`);
        }
        if (quotedContent) {
          sections.push(`[引用消息${author}]\n${quotedContent}`);
        }
        if (quoted.unavailableReason && !quotedContent) {
          const reasonLabel = {
            'permission-denied': '机器人缺少读取消息权限（im:message:readonly），请私聊执行 /repair 补全权限',
            deleted: '该消息已被撤回或删除',
            'not-found': '找不到该引用消息',
            'not-delivered': '消息暂不可读',
            unsupported: '暂不支持解析该消息类型',
          }[quoted.unavailableReason] ?? quoted.unavailableReason;
          if (!text) {
            downloadErrors.push(`无法读取引用/合并转发消息：${reasonLabel}`);
          } else {
            sections.push(`[引用消息不可用：${reasonLabel}]`);
          }
        }
      }
    }

    const ownMedia = await this.#downloadAttachments({
      images: Array.isArray(inbound.images) ? inbound.images : [],
      files: Array.isArray(inbound.files) ? inbound.files : [],
      mediaDir,
    });
    downloadedPaths.push(...ownMedia.downloaded);
    downloadErrors.push(...ownMedia.errors);

    if (text) sections.push(text);
    if (downloadedPaths.length > 0) {
      const fileList = downloadedPaths
        .map((item) => {
          const durSec = Number.isFinite(item.durationMs) && item.durationMs > 0
            ? ` (duration: ${Math.round((item.durationMs / 1000) * 10) / 10}s)`
            : '';
          return `- [${item.kind}] ${item.name}${durSec}: ${item.path}`;
        })
        .join('\n');
      sections.push(`[飞书附件已保存到本地路径，可直接读取]\n${fileList}`);
      if (!text) {
        sections.push('请查看并分析上述飞书附件内容。');
      }
    }
    if (downloadErrors.length > 0 && sections.length > 0) {
      sections.push(`[部分附件下载失败]\n${downloadErrors.map((e) => `- ${e}`).join('\n')}`);
    }

    // Group / topic sender identity enrichment (non-p2p chats only, never blocking on lookup failure)
    if (sections.length > 0 && chatType && chatType !== 'p2p') {
      let resolvedName = nonEmpty(senderName);
      if (!resolvedName && senderOpenId) {
        resolvedName = await this.#userNameCache.getName(senderOpenId, this.#client, { signal: this.#signal }).catch(() => null);
      }
      if (resolvedName && senderOpenId) {
        sections.unshift(`[发言人: ${resolvedName} (${senderOpenId})]`);
      } else if (resolvedName) {
        sections.unshift(`[发言人: ${resolvedName}]`);
      } else if (senderOpenId) {
        sections.unshift(`[发言人: ${senderOpenId}]`);
      }
    }

    return {
      prompt: sections.join('\n\n').trim(),
      downloadErrors,
    };
  }

  async #getEffectiveBinding(convKey) {
    const binding = await this.#state.getBinding(convKey);
    if (!binding) return null;
    const configuredDefault = this.effectiveDefaultOrcaBot;
    // Auto-reconcile stale auto/legacy bindings when a default Orca Bot is configured
    // and differs from the stored binding (unless the user explicitly switched in chat via /bots).
    if (configuredDefault && binding.source !== 'manual' && binding.botName && binding.botName !== configuredDefault) {
      await this.#state.deleteBinding?.(convKey).catch(() => {});
      this.#emitDiagnostic(
        'info',
        `Auto-migrated stale session binding ${convKey} from ${binding.botName} to configured Orca Bot ${configuredDefault}`,
        { convKey },
      );
      return null;
    }
    return binding;
  }

  async #resolveBotInfo(convKey, existingBinding = undefined) {
    const binding = existingBinding === undefined ? await this.#getEffectiveBinding(convKey) : existingBinding;
    if (binding?.botName) {
      return { botName: binding.botName, inheritedManual: false };
    }
    const parentGroupKey = groupScopeFromConvKey(convKey);
    if (parentGroupKey) {
      const groupBinding = await this.#getEffectiveBinding(parentGroupKey);
      if (groupBinding?.source === 'manual' && groupBinding?.botName) {
        return { botName: groupBinding.botName, inheritedManual: true };
      }
    }
    const configuredDefault = this.effectiveDefaultOrcaBot;
    if (configuredDefault) {
      return { botName: configuredDefault, inheritedManual: false };
    }
    const bots = await this.#harness.listBots({ signal: this.#signal });
    const first = bots.find((b) => !b.paused) ?? bots[0];
    if (!first) {
      throw new Error('当前 Orca 上没有可用的 Bot，请先在 Orca 中创建一个 Bot。');
    }
    return { botName: first.name, inheritedManual: false };
  }

  async #resolveBotName(convKey, existingBinding = undefined) {
    const { botName } = await this.#resolveBotInfo(convKey, existingBinding);
    return botName;
  }

  async #resolveDisplayBotName(convKey, existingBinding = undefined) {
    const binding = existingBinding === undefined ? await this.#getEffectiveBinding(convKey) : existingBinding;
    if (binding?.botName) return binding.botName;
    const parentGroupKey = groupScopeFromConvKey(convKey);
    if (parentGroupKey) {
      const groupBinding = await this.#getEffectiveBinding(parentGroupKey);
      if (groupBinding?.source === 'manual' && groupBinding?.botName) {
        return groupBinding.botName;
      }
    }
    return this.effectiveDefaultOrcaBot || null;
  }

  #formatAbnormalWaitResult(botName, result) {
    if (!result || result.timedOut || result.noReply) return null;
    const status = result.waitStatus;
    const outcome = result.outcome;
    const isHardFailure = Boolean(status && HARD_WAIT_FAILURE_STATUSES.has(status));
    const isNonAuthoritative = Boolean(status && NON_AUTHORITATIVE_WAIT_STATUSES.has(status));

    // Non-authoritative wait statuses (`unproven`, `shared`, transient wait errors) are
    // NEVER surfaced as errors once fallback polling succeeded or a real reply arrived.
    if (!isHardFailure && (outcome === 'success' || (isNonAuthoritative && Boolean(result.text)))) {
      return null;
    }

    const isAbnormalStatus = Boolean(status && status !== 'done' && status !== 'shared');
    const isAbnormalOutcome = Boolean(outcome && outcome !== 'success');
    if (!isHardFailure && !isAbnormalStatus && !isAbnormalOutcome) return null;

    const detail = result.waitMessage ? `（${result.waitMessage}）` : '';
    if (status === 'refused') {
      return `⚠️ **${botName}** 拒绝接收该消息${detail}。请检查 Bot 状态或稍后重试。`;
    }
    if (status === 'fenced') {
      return `⚠️ **${botName}** 当前绑定的会话已被替换或关闭（fenced）${detail}。已自动清除旧会话绑定，请重新发送消息或使用 \`/chats\` 选择会话。`;
    }
    if (status === 'not_found' || status === 'agent_unknown' || status === 'session_not_found') {
      return `⚠️ 找不到 **${botName}** 当前绑定的会话（${status}）${detail}。已自动清除旧会话绑定，请重新发送消息或使用 \`/chats\` 选择会话。`;
    }
    if (status === 'unproven') {
      return `⚠️ 暂未收到 **${botName}** 的回复（等待回执无法确认且超时内未检测到新输出，unproven）${detail}。请在 Orca 中确认会话状态或重新发送。`;
    }
    return `⚠️ **${botName}** 回合未正常完成（状态：${status || 'unknown'}，结果：${outcome || 'failure'}）${detail}。`;
  }

  async #runBotTurn({ convKey, chatId, chatType, threadId, senderOpenId = null, replyTo, replyInThread, prompt }) {
    const initialBinding = await this.#getEffectiveBinding(convKey);
    const binding = initialBinding ?? {};
    let expectedRevision = initialBinding
      ? (Number.isInteger(initialBinding.revision) ? initialBinding.revision : 0)
      : null;
    const { botName, inheritedManual } = await this.#resolveBotInfo(convKey, binding);
    // Never reuse a chatId that belonged to a different Orca Bot!
    const sameBotBinding = binding.botName === botName ? binding : {};
    const bindingSource = sameBotBinding.source === 'manual' || inheritedManual ? 'manual' : 'default';
    let targetChatId = sameBotBinding.chatId ?? null;
    let resolvedTitle = sameBotBinding.title || '';
    // Fail-closed: unknown/legacy bindings (`isHomeChat === undefined`) are NOT treated as
    // dedicated non-Home chats so groups can never silently auto-watch Home Chat.
    let isHomeChat = sameBotBinding.isHomeChat === false
      ? false
      : (sameBotBinding.isHomeChat === true || (!sameBotBinding.chatId && this.#useHomeChat) ? true : undefined);
    let createNewChat = false;
    let newChatTitle = 'Feishu Chat';

    if (sameBotBinding.pendingNewChat) {
      createNewChat = true;
      isHomeChat = false;
      newChatTitle = sameBotBinding.pendingNewChat.title || prompt.slice(0, 40) || 'Feishu Chat';
    } else if (!targetChatId) {
      if (this.#useHomeChat) {
        const home = await this.#harness.getHomeChat(botName, { signal: this.#signal });
        if (home) {
          targetChatId = home.id;
          resolvedTitle = home.title || 'Home';
          isHomeChat = Boolean(home.home ?? true);
          // Defer Home Chat persistence for provisional `:root:` keys until Feishu returns
          // a canonical `thread_id` (or explicit non-thread fallback), preventing orphaned
          // `:root:` leaks on `NO_REPLY`, `ask()` errors, or `230011` withdrawn replies.
          if (!isProvisionalRootKey(convKey)) {
            const cas = await this.#setBindingIfRevision(convKey, {
              botName,
              chatId: home.id,
              title: resolvedTitle,
              isHomeChat,
              pendingNewChat: null,
              source: bindingSource,
            }, expectedRevision);
            if (cas.updated) {
              expectedRevision = cas.revision;
            }
          }
        } else {
          createNewChat = true;
          isHomeChat = false;
          newChatTitle = prompt.slice(0, 40) || 'Feishu Chat';
        }
      } else {
        createNewChat = true;
        isHomeChat = false;
        newChatTitle = prompt.slice(0, 40) || 'Feishu Chat';
      }
    }

    const pendingTitleRaw = typeof sameBotBinding.pendingNewChat?.title === 'string'
      ? sameBotBinding.pendingNewChat.title.trim()
      : '';
    const hasExplicitNewTitle = Boolean(
      pendingTitleRaw
      && sameBotBinding.pendingNewChat?.explicitTitle !== false
      && (sameBotBinding.pendingNewChat?.explicitTitle === true || pendingTitleRaw !== 'Feishu Chat'),
    );
    const displayChatTitle = createNewChat
      ? (hasExplicitNewTitle ? pendingTitleRaw : '新会话')
      : (resolvedTitle || (isHomeChat === true ? 'Home' : ''));
    const botLabel = formatOrcaBotLabel(botName, displayChatTitle);
    const initialThinkingText = formatConnectingThinkingText(botName, displayChatTitle);

    // Best-effort reaction on inbound message
    let reactionId = null;
    if (replyTo) {
      reactionId = await this.#channel.addReaction(replyTo, 'OnIt').catch(() => null);
      if (reactionId) this.#status.reactionsAdded = (this.#status.reactionsAdded ?? 0) + 1;
    }

    let bindingChain = Promise.resolve();
    const withTurnBindingLock = (fn) => {
      const run = bindingChain.catch(() => undefined).then(fn);
      bindingChain = run.catch(() => undefined);
      return run;
    };

    const threadSession = this.#createThreadSession({
      convKey,
      chatId,
      chatType,
      threadId,
      senderOpenId,
      replyInThread,
      replyTo,
      withBindingLock: withTurnBindingLock,
      onConvKeyChanged: ({ migratedRevision, targetExisted }) => {
        // When the target key already had an independent binding, poison expectedRevision (-1)
        // so our post-reply CAS skips instead of overwriting that concurrent binding.
        expectedRevision = targetExisted ? -1 : migratedRevision;
      },
    });

    const mode = this.#presentationMode;
    const turnId = `turn_${randomUUID().replaceAll('-', '').slice(0, 8)}`;
    const turnAbortController = new AbortController();
    const turnSignal = this.#signal
      ? AbortSignal.any([this.#signal, turnAbortController.signal])
      : turnAbortController.signal;
    const stopAction = `stop_turn:${turnId}`;
    const turnState = {
      turnId,
      convKey,
      botName,
      chatTitle: displayChatTitle,
      botLabel,
      chatId: targetChatId,
      startedAt: Date.now(),
      abortController: turnAbortController,
      stoppedByUser: false,
    };
    this.#activeTurns.set(convKey, turnState);

    const onChatResolved = async (resolvedChatId) => {
      if (!resolvedChatId) return;
      await withTurnBindingLock(async () => {
        const currentKey = threadSession.convKey;
        const active = this.#activeTurns.get(currentKey) ?? this.#activeTurns.get(convKey);
        if (active) active.chatId = resolvedChatId;
        if (createNewChat || !targetChatId) {
          const nextIsHomeChat = createNewChat ? false : isHomeChat;
          const cas = await this.#setBindingIfRevision(currentKey, {
            botName,
            chatId: resolvedChatId,
            title: createNewChat ? newChatTitle : (resolvedTitle || 'Home'),
            ...(typeof nextIsHomeChat === 'boolean' ? { isHomeChat: nextIsHomeChat } : {}),
            pendingNewChat: null,
            source: bindingSource,
          }, expectedRevision).catch(() => ({ updated: false }));
          if (cas?.updated) {
            expectedRevision = cas.revision;
          }
        }
      });
    };

    const convContext = threadSession.convContext;
    const runTurnBody = async () => {
      if (turnState.stoppedByUser) {
        throw turnSignal.reason ?? Object.assign(new Error('Stopped by user'), { code: 'user_stopped', name: 'AbortError' });
      }
      const lockChatKey = (!createNewChat && targetChatId) ? `${botName}:${targetChatId}` : null;
      if (lockChatKey) this.#activeChatKeys.add(lockChatKey);
      try {
        let turnResult;
        const turnArgs = {
          convKey,
          chatId,
          convContext,
          threadSession,
          replyTo,
          replyInThread,
          botName,
          chatTitle: displayChatTitle,
          botLabel,
          initialThinkingText,
          targetChatId,
          createNewChat,
          newChatTitle,
          prompt,
          onChatResolved,
          turnSignal,
          turnState,
          stopAction,
        };
        if (mode === FEISHU_STEP_PUSH_MODES.STREAMING_CARD) {
          turnResult = await this.#executeStreamingCardTurn(turnArgs);
        } else if (mode === FEISHU_STEP_PUSH_MODES.STEP_PUSH) {
          turnResult = await this.#executeStepPushCardTurn(turnArgs);
        } else if (mode === FEISHU_STEP_PUSH_MODES.LIVE_COT) {
          turnResult = await this.#executeLiveCotTurn(turnArgs);
        } else {
          turnResult = await this.#executePostTurn(turnArgs);
        }

        // Wait for any in-flight thread backfill before snapshotting sync state
        await threadSession.migrationChain.catch(() => undefined);

        // Advance watch watermark, record delivered text hash, and enqueue deferred
        // delivery (on timeout) BEFORE releasing the per-chat lock so the background
        // watcher can NEVER double-send an interactive reply!
        const finalOrcaChatId = turnResult?.chatId ?? targetChatId;
        const effectiveConvKey = threadSession.convKey;
        const effectiveThreadId = threadSession.threadId;
        const effectiveReplyInThread = threadSession.replyInThread;
        if (finalOrcaChatId && turnResult && !turnState.stoppedByUser) {
          await this.#recordTurnCompletionSync({
            convKey: effectiveConvKey,
            botName,
            orcaChatId: finalOrcaChatId,
            isHomeChat: createNewChat ? false : isHomeChat,
            target: normalizeTargetRecord({
              chatId,
              chatType,
              threadId: effectiveThreadId,
              senderOpenId,
              ...(effectiveReplyInThread && replyTo ? { replyToMessageId: replyTo } : {}),
            }),
            replyToMessageId: replyTo ?? null,
            threadId: effectiveThreadId ?? null,
            replyInThread: Boolean(effectiveReplyInThread),
            prompt: turnResult.effectivePrompt || prompt,
            askResult: turnResult,
          }).catch((err) => {
            this.#logger?.warn?.(`[orca-feishu-im] failed to update sync watermark after turn: ${err?.message || err}`);
            this.#emitDiagnostic('warn', `Failed to update sync watermark after turn: ${err?.message || String(err)}`, { convKey: effectiveConvKey });
          });
        }
        return turnResult;
      } finally {
        if (lockChatKey) this.#activeChatKeys.delete(lockChatKey);
      }
    };

    try {
      // Serialize concurrent turns across different Feishu convKeys that target
      // the same Orca chat (e.g. shared Home Chat). Brand-new chats do not wait.
      let result = null;
      try {
        result = (!createNewChat && targetChatId)
          ? await this.#withChatLock(`${botName}:${targetChatId}`, runTurnBody, { signal: turnSignal })
          : await runTurnBody();
      } catch (error) {
        if (turnState.stoppedByUser) {
          await this.#sendText(chatId, formatStopTurnNotice(botLabel), {
            replyTo,
            replyInThread: threadSession.replyInThread,
            onReplyThreadId: threadSession.onReplyThreadId,
          }).catch(() => {});
          return;
        }
        throw error;
      }

      await threadSession.migrationChain.catch(() => undefined);

      // Reply delivery has already succeeded inside `runTurnBody()`; isolate
      // secondary post-reply binding persistence so storage failures log cleanly
      // and NEVER send a false error message back to the user.
      try {
        await withTurnBindingLock(async () => {
          const finalConvKey = threadSession.convKey;
          if (isProvisionalRootKey(finalConvKey)) {
            await this.#state.deleteBinding?.(finalConvKey)?.catch?.(() => {});
            return;
          }
          if (result?.waitStatus === 'fenced'
            || result?.waitStatus === 'not_found'
            || result?.waitStatus === 'agent_unknown'
            || result?.waitStatus === 'session_not_found') {
            // Clear stale chatId only if binding revision has not been concurrently updated
            const cas = await this.#setBindingIfRevision(finalConvKey, {
              botName,
              chatId: null,
              title: null,
              isHomeChat: false,
              pendingNewChat: null,
              source: bindingSource,
            }, expectedRevision);
            if (!cas.updated) {
              this.#emitDiagnostic('info', `Skipped stale binding clear for ${finalConvKey}; binding was updated concurrently`, { convKey: finalConvKey });
            }
          } else if (result?.chatId) {
            const nextIsHomeChat = createNewChat ? false : isHomeChat;
            const cas = await this.#setBindingIfRevision(finalConvKey, {
              botName,
              chatId: result.chatId,
              title: createNewChat ? newChatTitle : (resolvedTitle || 'Home'),
              ...(typeof nextIsHomeChat === 'boolean' ? { isHomeChat: nextIsHomeChat } : {}),
              pendingNewChat: null,
              source: bindingSource,
            }, expectedRevision);
            if (!cas.updated) {
              this.#emitDiagnostic('info', `Skipped stale binding writeback for ${finalConvKey}; binding was updated concurrently`, { convKey: finalConvKey });
            }
          }
        });
      } catch (persistError) {
        this.#logger?.warn?.(`[orca-feishu-im] post-reply binding persistence failed: ${persistError?.message || persistError}`);
        this.#emitDiagnostic('warn', `Post-reply binding persistence failed: ${persistError?.message || String(persistError)}`, { convKey: threadSession.convKey });
      }
      this.#status.messagesReplied = (this.#status.messagesReplied ?? 0) + 1;
      this.#status.lastReplyAt = new Date().toISOString();
    } finally {
      await threadSession.migrationChain.catch(() => undefined);
      if (isProvisionalRootKey(threadSession.convKey)) {
        await withTurnBindingLock(async () => {
          if (isProvisionalRootKey(threadSession.convKey)) {
            await this.#state.deleteBinding?.(threadSession.convKey)?.catch?.(() => {});
          }
        }).catch(() => {});
      }
      if (this.#activeTurns.get(convKey) === turnState) {
        this.#activeTurns.delete(convKey);
      }
      if (turnState.convKey && this.#activeTurns.get(turnState.convKey) === turnState) {
        this.#activeTurns.delete(turnState.convKey);
      }
      if (reactionId && replyTo) {
        await this.#channel.removeReaction(replyTo, reactionId).catch(() => {});
        this.#status.reactionsRemoved = (this.#status.reactionsRemoved ?? 0) + 1;
      }
    }
  }

  async #executeStreamingCardTurn({
    convKey, chatId, convContext, threadSession = null, replyTo, replyInThread, botName, chatTitle = '', botLabel = formatOrcaBotLabel(botName, chatTitle), initialThinkingText = formatConnectingThinkingText(botName, chatTitle), targetChatId, createNewChat, newChatTitle, prompt, onChatResolved, turnSignal, turnState, stopAction,
  }) {
    let askResult = null;
    const toolMap = new Map();
    const formatToolLines = () => [...toolMap.values()].map((entry) => `- \`${entry.name}\` (${entry.state || 'running'})`);
    let latestMarkdown = '';
    let suppressCard = false;
    let pendingFilesToSend = [];
    let pendingImagesToSend = [];
    let preparedFinalMedia = null;
    const getReplyInThread = () => (threadSession ? threadSession.replyInThread : Boolean(replyInThread));
    const onReplyThreadId = threadSession?.onReplyThreadId;
    const trackCardMessageId = threadSession?.trackCardMessageId;

    const applyProgressUpdate = async (controller, { tools = [], assistantText = null }) => {
      if (turnState?.stoppedByUser) return;
      let changed = false;
      for (const tool of tools) {
        const key = tool.callId || `tool-${toolMap.size}-${tool.name}`;
        toolMap.set(key, { name: tool.name, state: tool.state || 'running' });
        changed = true;
      }
      if (typeof assistantText === 'string' && assistantText) {
        latestMarkdown = stripLocalImageMarkdown(assistantText);
        changed = true;
      }
      if (!changed) return;
      if (latestMarkdown) {
        const lines = formatToolLines();
        const preview = tools.length > 0 && !assistantText
          ? `${latestMarkdown}\n\n---\n🛠️ 已执行工具：${lines.length} 次`
          : latestMarkdown;
        await controller.setContent(preview, { transient: false });
      } else {
        const lines = formatToolLines();
        const preview = `🤖 **${botLabel}** 正在调用工具：\n${lines.slice(-6).join('\n')}`;
        await controller.setContent(stripLocalImageMarkdown(preview), { transient: true });
      }
      this.#status.streamUpdates = (this.#status.streamUpdates ?? 0) + 1;
    };

    try {
      await this.#channel.stream(chatId, {
        markdown: async (controller) => {
          try {
            askResult = await this.#harness.ask(targetChatId, prompt, {
              botName,
              createNewChat,
              newChatTitle,
              onChatResolved,
              needsYouSync: this.#needsYouSync,
              pollIntervalMs: this.#cardRefreshIntervalMs,
              timeoutMs: this.#replyTimeoutMs,
              signal: turnSignal ?? this.#signal,
              onProgressBatch: async (batch) => {
                await applyProgressUpdate(controller, batch);
              },
              onProgress: async (update) => {
                if (update.type === 'tool') {
                  await applyProgressUpdate(controller, { tools: [update] });
                } else if (update.type === 'assistant-message' && update.text) {
                  await applyProgressUpdate(controller, { assistantText: update.text });
                }
              },
              onNeedsYou: async (item) => {
                await controller.rotate();
                await this.#presentNeedsYouItem({
                  convKey: threadSession?.convKey ?? convKey,
                  chatId,
                  convContext,
                  replyTo,
                  replyInThread: getReplyInThread(),
                  threadSession,
                  item,
                });
                controller.interactionPresented();
              },
            });
          } catch (error) {
            if (turnState?.stoppedByUser) {
              await controller.setContent(formatStopTurnNotice(botLabel), { final: true });
              return;
            }
            throw error;
          }

          if (turnState?.stoppedByUser) {
            await controller.setContent(formatStopTurnNotice(botLabel), { final: true });
            return;
          }

          if (askResult.noReply) {
            suppressCard = true;
            throw Object.assign(new Error('NO_REPLY'), { code: 'no_reply_suppress' });
          }

          const abnormalWaitMsg = this.#formatAbnormalWaitResult(botLabel, askResult);
          if (askResult.timedOut) {
            const note = `⏳ **${botLabel}** 仍在 Orca 后台处理中（已超过当前等待上限），任务完成后会自动推送最终结果。你也可以继续对话或使用 \`/steer <指令>\` 追加引导。`;
            let body = note;
            if (askResult.text) {
              preparedFinalMedia = await this.#prepareOutboundMedia(askResult.text, { mode: 'card', allowUpload: true });
              pendingFilesToSend = preparedFinalMedia.filesToSend;
              pendingImagesToSend = preparedFinalMedia.imagesToSend;
              body = preparedFinalMedia.markdown ? `${preparedFinalMedia.markdown}\n\n---\n${note}` : note;
            }
            await controller.setContent(body, { final: true });
          } else if (abnormalWaitMsg && !askResult.text) {
            await controller.setContent(abnormalWaitMsg, { final: true });
          } else if (askResult.text) {
            preparedFinalMedia = await this.#prepareOutboundMedia(askResult.text, { mode: 'card', allowUpload: true });
            pendingFilesToSend = preparedFinalMedia.filesToSend;
            pendingImagesToSend = preparedFinalMedia.imagesToSend;
            const visibleText = preparedFinalMedia.markdown || (pendingFilesToSend.length > 0 ? '📎 已附上相关文件，请查收。' : '');
            const body = abnormalWaitMsg
              ? `${visibleText}\n\n---\n${abnormalWaitMsg}`
              : visibleText;
            await controller.setContent(body, { final: true });
          } else if (askResult.needsYouItems?.length > 0) {
            // If the card was rotated before the question card, avoid creating a
            // redundant footer card below the question card.
            if (controller.rotated) {
              controller.skipFinalCard();
            } else {
              await controller.setContent(`✅ **${botLabel}** 已发起确认请求，请在**上方**卡片中选择回复。`, { final: true });
            }
          } else {
            await controller.setContent(`✅ **${botLabel}** 已完成当前回合。`, { final: true });
          }
        },
      }, {
        replyTo,
        replyInThread: getReplyInThread(),
        getReplyInThread,
        onReplyThreadId,
        signal: this.#signal,
        stopAction,
        initialText: initialThinkingText,
        summary: initialThinkingText,
        onCardCreated: async (card) => {
          if (card?.messageId) {
            trackCardMessageId?.(card.messageId);
            if (convContext?.convKey) {
              await this.#rememberCardContext(card.messageId, convContext);
            }
          }
        },
      });
      this.#status.streamResponses = (this.#status.streamResponses ?? 0) + 1;
      await this.#deliverOutboundAttachments(chatId, {
        files: pendingFilesToSend,
        images: pendingImagesToSend,
        replyTo,
        replyInThread: getReplyInThread(),
        onReplyThreadId,
      });
    } catch (error) {
      if (turnState?.stoppedByUser) {
        await this.#sendText(chatId, formatStopTurnNotice(botLabel), {
          replyTo,
          replyInThread: getReplyInThread(),
          onReplyThreadId,
        }).catch(() => {});
        return askResult;
      }
      if (suppressCard || error?.code === 'no_reply_suppress') {
        return askResult;
      }
      if (error?.code === 'channel-delivery-uncertain') {
        // Card may already be visible to the user; do NOT resend and duplicate it!
        this.#emitDiagnostic('warn', `Streaming card delivery uncertain; skipped duplicate resend: ${error?.message}`, { convKey: threadSession?.convKey ?? convKey });
        return askResult;
      }
      // Graceful fallback to standard interactive Markdown card if CardKit streaming fails
      this.#status.streamFallbacks = (this.#status.streamFallbacks ?? 0) + 1;
      const abnormalWaitMsg = this.#formatAbnormalWaitResult(botLabel, askResult);
      if (askResult && !askResult.noReply && (askResult.text || abnormalWaitMsg)) {
        let fallbackBody = abnormalWaitMsg;
        let fallbackFiles = pendingFilesToSend;
        let fallbackImages = pendingImagesToSend;
        if (askResult.text) {
          const prepared = preparedFinalMedia
            ?? await this.#prepareOutboundMedia(askResult.text, { mode: 'card', allowUpload: true });
          fallbackFiles = prepared.filesToSend;
          fallbackImages = prepared.imagesToSend;
          fallbackBody = prepared.markdown || '📎 已附上相关文件，请查收。';
        }
        await this.#sendMarkdownCards(chatId, fallbackBody, {
          replyTo,
          replyInThread: getReplyInThread(),
          convContext,
          onReplyThreadId,
          trackCardMessageId,
        });
        await this.#deliverOutboundAttachments(chatId, {
          files: fallbackFiles,
          images: fallbackImages,
          replyTo,
          replyInThread: getReplyInThread(),
          onReplyThreadId,
        });
        return askResult;
      }
      throw error;
    }

    return askResult;
  }

  async #executeStepPushCardTurn({
    convKey, chatId, convContext, threadSession = null, replyTo, replyInThread, botName, chatTitle = '', botLabel = formatOrcaBotLabel(botName, chatTitle), targetChatId, createNewChat, newChatTitle, prompt, onChatResolved, turnSignal, turnState, stopAction,
  }) {
    const blocks = [];
    let toolBlock = null;
    let notesBlock = null;
    let messageBlock = null;
    const toolIndexByCallId = new Map();
    let liveMessageId = null;
    let sealedCount = 0;
    const getReplyInThread = () => (threadSession ? threadSession.replyInThread : Boolean(replyInThread));
    const onReplyThreadId = threadSession?.onReplyThreadId;
    const trackCardMessageId = threadSession?.trackCardMessageId;

    const stepCardTitle = `⚙️ ${botLabel} 任务过程`;
    const performFlushStepCards = async (status = 'running') => {
      const chunks = splitStepStreamCardBlocks(
        blocks,
        undefined,
        undefined,
        this.#stepCardPanels,
        { title: stepCardTitle },
      );
      if (chunks.length === 0) return;

      // Seal overflow chunks first (handles >2 chunks cleanly by patching liveMessageId)
      while (sealedCount < chunks.length - 1) {
        const chunkCard = stepStreamCard(chunks[sealedCount], {
          status: 'sealed',
          stepCardPanels: this.#stepCardPanels,
          title: stepCardTitle,
        });
        if (liveMessageId) {
          await this.#patchCard(liveMessageId, chunkCard);
          liveMessageId = null;
        } else {
          await this.#sendCard(chatId, chunkCard, {
            replyTo,
            replyInThread: getReplyInThread(),
            convContext,
            onReplyThreadId,
            trackCardMessageId,
          });
        }
        sealedCount += 1;
      }

      const activeChunk = chunks[chunks.length - 1];
      const activeCard = stepStreamCard(activeChunk, {
        status,
        stepCardPanels: this.#stepCardPanels,
        title: stepCardTitle,
        stopAction: status === 'running' ? stopAction : null,
      });
      if (!liveMessageId) {
        liveMessageId = await this.#sendCard(chatId, activeCard, {
          replyTo,
          replyInThread: getReplyInThread(),
          convContext,
          onReplyThreadId,
          trackCardMessageId,
        });
      } else {
        await this.#patchCard(liveMessageId, activeCard);
      }
    };

    const flushController = new FlushController({
      minIntervalMs: this.#stepPatchMinIntervalMs,
      maxBackoffMs: 4_000,
      finalMaxRetries: 3,
      finalRetryBaseMs: 500,
      isRateLimitError: isCardRateLimitError,
      now: this.#now,
      setTimeoutFn: this.#setTimeoutFn,
      clearTimeoutFn: this.#clearTimeoutFn,
      onIntermediateError: (err, { rateLimited, nextIntervalMs }) => {
        if (rateLimited) {
          this.#emitDiagnostic('warn', `Step-push card patch rate-limited (230020); backing off to ${nextIntervalMs}ms`, { convKey });
        } else {
          this.#logger?.warn?.('[orca-feishu-im] transient step card patch failed:', err?.message || err);
        }
      },
      flush: async (job) => {
        if (this.#signal?.aborted) return;
        if (job?.kind === 'heartbeat') {
          if (!heartbeatActive || blocks.length > 0 || !liveMessageId) return;
          await this.#patchCard(
            liveMessageId,
            thinkingHeartbeatCard({ botName, chatTitle, elapsedSeconds: job.elapsedSeconds, stopAction }),
          );
          return;
        }
        await performFlushStepCards(job?.status ?? 'running');
      },
    });

    const appendToolsAndText = ({ reasoning = null, tools = [], assistantText = null }) => {
      if (turnState?.stoppedByUser) return;
      let changed = false;
      if (typeof reasoning === 'string' && reasoning.trim()) {
        stopHeartbeat();
        if (!notesBlock) {
          notesBlock = { kind: 'notes', lines: [], omitted: 0 };
          blocks.push(notesBlock);
        }
        notesBlock.lines.push(reasoning.trim());
        const prunedNotes = pruneStepPanelLines(notesBlock.lines, {
          maxBytes: STEP_STREAM_PANEL_MAX_BYTES,
          omitted: notesBlock.omitted || 0,
          kind: 'notes',
        });
        notesBlock.lines = prunedNotes.keptLines;
        notesBlock.omitted = prunedNotes.omitted;
        changed = true;
      }
      for (const tool of tools) {
        stopHeartbeat();
        if (!toolBlock) {
          toolBlock = { kind: 'tools', lines: [], omitted: 0 };
          blocks.push(toolBlock);
        }
        const line = `- \`${tool.name}\` (${tool.state || 'completed'})`;
        const key = tool.callId;
        if (key && toolIndexByCallId.has(key)) {
          const existingIdx = toolIndexByCallId.get(key);
          if (existingIdx >= 0 && existingIdx < toolBlock.lines.length) {
            toolBlock.lines[existingIdx] = line;
          } else {
            toolIndexByCallId.set(key, toolBlock.lines.length);
            toolBlock.lines.push(line);
          }
        } else {
          if (key) toolIndexByCallId.set(key, toolBlock.lines.length);
          toolBlock.lines.push(line);
        }
        // Keep toolBlock bounded to STEP_STREAM_PANEL_MAX_BYTES by pruning oldest lines
        const prevOmitted = toolBlock.omitted || 0;
        const pruned = pruneStepPanelLines(toolBlock.lines, {
          maxBytes: STEP_STREAM_PANEL_MAX_BYTES,
          omitted: prevOmitted,
          kind: 'tools',
        });
        const removed = Math.max(0, pruned.omitted - prevOmitted);
        toolBlock.lines = pruned.keptLines;
        toolBlock.omitted = pruned.omitted;
        if (removed > 0) {
          for (const [k, idx] of toolIndexByCallId.entries()) {
            if (idx < removed) toolIndexByCallId.delete(k);
            else toolIndexByCallId.set(k, idx - removed);
          }
        }
        changed = true;
      }

      if (typeof assistantText === 'string' && assistantText) {
        stopHeartbeat();
        const safe = stripLocalImageMarkdown(assistantText);
        if (messageBlock) {
          messageBlock.text = safe;
        } else {
          messageBlock = { kind: 'message', text: safe };
          blocks.push(messageBlock);
        }
        changed = true;
      }

      if (changed) {
        flushController.schedule({ kind: 'steps', status: 'running' });
      }
    };

    const startedAt = Date.now();
    liveMessageId = await this.#sendCard(
      chatId,
      thinkingHeartbeatCard({ botName, chatTitle, elapsedSeconds: 0, stopAction }),
      { replyTo, replyInThread: getReplyInThread(), convContext, onReplyThreadId, trackCardMessageId },
    );

    let heartbeatActive = true;
    const stopHeartbeat = () => {
      heartbeatActive = false;
      clearInterval(heartbeat);
    };

    const heartbeat = setInterval(() => {
      if (!heartbeatActive || blocks.length > 0 || !liveMessageId) return;
      const elapsed = Math.floor((Date.now() - startedAt) / 1000);
      flushController.schedule({ kind: 'heartbeat', elapsedSeconds: elapsed });
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref?.();

    let completedNormally = false;
    let pendingFilesToSend = [];
    let pendingImagesToSend = [];
    try {
      let result;
      try {
        result = await this.#harness.ask(targetChatId, prompt, {
          botName,
          createNewChat,
          newChatTitle,
          onChatResolved,
          needsYouSync: this.#needsYouSync,
          pollIntervalMs: this.#cardRefreshIntervalMs,
          timeoutMs: this.#replyTimeoutMs,
          signal: turnSignal ?? this.#signal,
          onProgressBatch: async (batch) => {
            appendToolsAndText(batch);
          },
          onProgress: async (update) => {
            if (update.type === 'reasoning' && update.text) {
              appendToolsAndText({ reasoning: update.text });
            } else if (update.type === 'tool') {
              appendToolsAndText({ tools: [update] });
            } else if (update.type === 'assistant-message' && update.text) {
              appendToolsAndText({ assistantText: update.text });
            }
          },
          onNeedsYou: async (item) => {
            stopHeartbeat();
            if (blocks.length > 0) {
              await flushController.flushFinal({ kind: 'steps', status: 'completed' });
              liveMessageId = null;
            }
            await this.#presentNeedsYouItem({
              convKey: threadSession?.convKey ?? convKey,
              chatId,
              convContext,
              replyTo,
              replyInThread: getReplyInThread(),
              threadSession,
              item,
            });
          },
        });
      } catch (error) {
        if (turnState?.stoppedByUser) {
          stopHeartbeat();
          await flushController.waitForInFlight();
          blocks.push({ kind: 'message', text: formatStopTurnNotice(botLabel) });
          await flushController.flushFinal({ kind: 'steps', status: 'stopped' });
          completedNormally = true;
          return null;
        }
        throw error;
      }

      stopHeartbeat();
      await flushController.waitForInFlight();

      if (turnState?.stoppedByUser) {
        blocks.push({ kind: 'message', text: formatStopTurnNotice(botLabel) });
        await flushController.flushFinal({ kind: 'steps', status: 'stopped' });
        completedNormally = true;
        return result;
      }

      if (result.noReply) {
        if (liveMessageId && blocks.length === 0) {
          await this.#channel.recallMessage(liveMessageId);
        }
        completedNormally = true;
        return result;
      }

      const abnormalWaitMsg = this.#formatAbnormalWaitResult(botLabel, result);
      if (result.text) {
        const prepared = await this.#prepareOutboundMedia(result.text, { mode: 'card', allowUpload: true });
        pendingFilesToSend = prepared.filesToSend;
        pendingImagesToSend = prepared.imagesToSend;
        const safe = prepared.markdown || (pendingFilesToSend.length > 0 ? '📎 已附上相关文件，请查收。' : '');
        const timeoutNote = result.timedOut
          ? `\n\n---\n⏳ **${botLabel}** 仍在 Orca 后台运行中，完成后将自动推送最终结果。可用 \`/steer <指令>\` 追加引导。`
          : '';
        const finalBody = `${safe}${timeoutNote}${abnormalWaitMsg ? `\n\n---\n${abnormalWaitMsg}` : ''}`;
        if (messageBlock) {
          messageBlock.text = finalBody;
        } else {
          messageBlock = { kind: 'message', text: finalBody };
          blocks.push(messageBlock);
        }
      } else if (result.timedOut) {
        blocks.push({ kind: 'message', text: `⏳ **${botLabel}** 仍在 Orca 后台运行中，完成后将自动推送最终结果。可用 \`/steer <指令>\` 追加引导。` });
      } else if (abnormalWaitMsg) {
        blocks.push({ kind: 'message', text: abnormalWaitMsg });
      } else if (result.needsYouItems?.length > 0 && blocks.length === 0) {
        if (liveMessageId) {
          await this.#channel.recallMessage(liveMessageId).catch(() => {});
          liveMessageId = null;
        }
        completedNormally = true;
        return result;
      } else if (blocks.length === 0) {
        blocks.push({ kind: 'message', text: `✅ **${botLabel}** 已完成当前回合。` });
      }

      await flushController.flushFinal({ kind: 'steps', status: result.timedOut || abnormalWaitMsg ? 'stopped' : 'completed' });
      await this.#deliverOutboundAttachments(chatId, {
        files: pendingFilesToSend,
        images: pendingImagesToSend,
        replyTo,
        replyInThread: getReplyInThread(),
        onReplyThreadId,
      });
      completedNormally = true;
      return result;
    } finally {
      stopHeartbeat();
      flushController.dispose();
      if (!completedNormally && liveMessageId && blocks.length === 0) {
        await this.#channel.recallMessage(liveMessageId).catch(() => {});
      }
    }
  }

  async #executeLiveCotTurn({
    convKey, chatId, convContext, threadSession = null, replyTo, replyInThread, botName, chatTitle = '', botLabel = formatOrcaBotLabel(botName, chatTitle), initialThinkingText = formatConnectingThinkingText(botName, chatTitle), targetChatId, createNewChat, newChatTitle, prompt, onChatResolved, turnSignal, turnState,
  }) {
    const getReplyInThread = () => (threadSession ? threadSession.replyInThread : Boolean(replyInThread));
    const onReplyThreadId = threadSession?.onReplyThreadId;
    const trackCardMessageId = threadSession?.trackCardMessageId;
    const cot = new FeishuLiveCot(this.#channel, chatId, {
      replyTo,
      initialText: initialThinkingText,
      onFailure: (error) => this.#emitDiagnostic('warn', `Live CoT failed: ${error?.message}`),
    });
    await cot.handle({ type: 'turn-start', turn: 0 });

    let result;
    try {
      result = await this.#harness.ask(targetChatId, prompt, {
        botName,
        createNewChat,
        newChatTitle,
        onChatResolved,
        needsYouSync: this.#needsYouSync,
        pollIntervalMs: this.#cardRefreshIntervalMs,
        timeoutMs: this.#replyTimeoutMs,
        signal: turnSignal ?? this.#signal,
        onProgress: (update) => cot.handle(update),
        onNeedsYou: async (item) => {
          await this.#presentNeedsYouItem({
            convKey: threadSession?.convKey ?? convKey,
            chatId,
            convContext,
            replyTo,
            replyInThread: getReplyInThread(),
            threadSession,
            item,
          });
        },
      });
    } catch (error) {
      if (turnState?.stoppedByUser) {
        await cot.finish({ kind: 'stopped' }).catch(() => {});
        await this.#sendText(chatId, formatStopTurnNotice(botLabel), {
          replyTo,
          replyInThread: getReplyInThread(),
          onReplyThreadId,
        }).catch(() => {});
        return null;
      }
      await cot.finish({ kind: 'error', error }).catch(() => {});
      throw error;
    }

    if (turnState?.stoppedByUser) {
      await cot.finish({ kind: 'stopped' }).catch(() => {});
      await this.#sendText(chatId, formatStopTurnNotice(botLabel), {
        replyTo,
        replyInThread: getReplyInThread(),
        onReplyThreadId,
      }).catch(() => {});
      return result;
    }

    await cot.finish(result.timedOut ? { kind: 'timeout' } : { kind: 'completed' });

    const abnormalWaitMsg = this.#formatAbnormalWaitResult(botLabel, result);
    if (!result.noReply && result.text) {
      const prepared = await this.#prepareOutboundMedia(result.text, { mode: 'card', allowUpload: true });
      const visible = prepared.markdown || (prepared.filesToSend.length > 0 ? '📎 已附上相关文件，请查收。' : '');
      const timeoutNote = result.timedOut
        ? `\n\n---\n⏳ **${botLabel}** 仍在 Orca 后台处理中，完成后将自动推送最终结果。可用 \`/steer <指令>\` 追加引导。`
        : '';
      const body = `${visible}${timeoutNote}${abnormalWaitMsg ? `\n\n---\n${abnormalWaitMsg}` : ''}`;
      await this.#sendMarkdownCards(chatId, body, {
        replyTo,
        replyInThread: getReplyInThread(),
        convContext,
        onReplyThreadId,
        trackCardMessageId,
      });
      await this.#deliverOutboundAttachments(chatId, {
        files: prepared.filesToSend,
        images: prepared.imagesToSend,
        replyTo,
        replyInThread: getReplyInThread(),
        onReplyThreadId,
      });
    } else if (result.timedOut) {
      await this.#sendText(
        chatId,
        `⏳ ${botLabel} 仍在后台处理中，任务完成后会自动推送最终结果，也可用 /steer 追加指令。`,
        { replyTo, replyInThread: getReplyInThread(), onReplyThreadId },
      );
    } else if (abnormalWaitMsg) {
      await this.#sendText(chatId, abnormalWaitMsg, {
        replyTo,
        replyInThread: getReplyInThread(),
        onReplyThreadId,
      });
    }
    return result;
  }

  async #executePostTurn({
    convKey, chatId, convContext, threadSession = null, replyTo, replyInThread, botName, chatTitle = '', botLabel = formatOrcaBotLabel(botName, chatTitle), targetChatId, createNewChat, newChatTitle, prompt, onChatResolved, turnSignal, turnState, stopAction,
  }) {
    const getReplyInThread = () => (threadSession ? threadSession.replyInThread : Boolean(replyInThread));
    const onReplyThreadId = threadSession?.onReplyThreadId;
    const trackCardMessageId = threadSession?.trackCardMessageId;
    const startedAt = Date.now();
    const heartbeatMessageId = await this.#sendCard(
      chatId,
      thinkingHeartbeatCard({ botName, chatTitle, elapsedSeconds: 0, stopAction }),
      { replyTo, replyInThread: getReplyInThread(), convContext, onReplyThreadId, trackCardMessageId },
    ).catch(() => null);

    let lastToolName = '';
    const heartbeat = setInterval(() => {
      if (!heartbeatMessageId) return;
      const elapsed = Math.floor((Date.now() - startedAt) / 1000);
      const detail = lastToolName ? `最近调用工具：\`${lastToolName}\`` : '';
      void this.#patchCard(
        heartbeatMessageId,
        thinkingHeartbeatCard({ botName, chatTitle, elapsedSeconds: elapsed, detail, stopAction }),
      ).catch(() => {});
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref?.();

    let heartbeatRecalled = false;
    const recallHeartbeat = async () => {
      if (heartbeatMessageId && !heartbeatRecalled) {
        heartbeatRecalled = true;
        await this.#channel.recallMessage(heartbeatMessageId).catch(() => {});
      }
    };

    try {
      let result;
      try {
        result = await this.#harness.ask(targetChatId, prompt, {
          botName,
          createNewChat,
          newChatTitle,
          onChatResolved,
          needsYouSync: this.#needsYouSync,
          pollIntervalMs: this.#cardRefreshIntervalMs,
          timeoutMs: this.#replyTimeoutMs,
          signal: turnSignal ?? this.#signal,
          onProgress: async (update) => {
            if (update.type === 'tool') lastToolName = update.name || '';
          },
          onNeedsYou: async (item) => {
            await this.#presentNeedsYouItem({
              convKey: threadSession?.convKey ?? convKey,
              chatId,
              convContext,
              replyTo,
              replyInThread: getReplyInThread(),
              threadSession,
              item,
            });
          },
        });
      } catch (error) {
        if (turnState?.stoppedByUser) {
          clearInterval(heartbeat);
          await recallHeartbeat();
          await this.#sendText(chatId, formatStopTurnNotice(botLabel), {
            replyTo,
            replyInThread: getReplyInThread(),
            onReplyThreadId,
          }).catch(() => {});
          return null;
        }
        throw error;
      }

      clearInterval(heartbeat);
      await recallHeartbeat();

      if (turnState?.stoppedByUser) {
        await this.#sendText(chatId, formatStopTurnNotice(botLabel), {
          replyTo,
          replyInThread: getReplyInThread(),
          onReplyThreadId,
        }).catch(() => {});
        return result;
      }

      if (result.noReply) return result;
      const abnormalWaitMsg = this.#formatAbnormalWaitResult(botLabel, result);
      if (result.text) {
        const prepared = await this.#prepareOutboundMedia(result.text, { mode: 'card', allowUpload: true });
        const visible = prepared.markdown || (prepared.filesToSend.length > 0 ? '📎 已附上相关文件，请查收。' : '');
        const timeoutNote = result.timedOut
          ? `\n\n---\n⏳ **${botLabel}** 仍在 Orca 后台运行中，完成后将自动推送最终结果。可用 \`/steer <指令>\` 追加引导。`
          : '';
        const body = `${visible}${timeoutNote}${abnormalWaitMsg ? `\n\n---\n${abnormalWaitMsg}` : ''}`;
        await this.#sendMarkdownCards(chatId, body, {
          replyTo,
          replyInThread: getReplyInThread(),
          convContext,
          onReplyThreadId,
          trackCardMessageId,
        });
        await this.#deliverOutboundAttachments(chatId, {
          files: prepared.filesToSend,
          images: prepared.imagesToSend,
          replyTo,
          replyInThread: getReplyInThread(),
          onReplyThreadId,
        });
      } else if (result.timedOut) {
        await this.#sendText(
          chatId,
          `⏳ ${botLabel} 仍在 Orca 后台运行中，任务完成后会自动推送最终结果，也可用 /steer 追加引导。`,
          { replyTo, replyInThread: getReplyInThread(), onReplyThreadId },
        );
      } else if (abnormalWaitMsg) {
        await this.#sendText(chatId, abnormalWaitMsg, {
          replyTo,
          replyInThread: getReplyInThread(),
          onReplyThreadId,
        });
      }
      return result;
    } finally {
      clearInterval(heartbeat);
      await recallHeartbeat();
    }
  }

  // ── Outbound Local Media & Explicit File Artifact Delivery (P0-3) ──────

  async #prepareOutboundMedia(rawText, { mode = 'card', allowUpload = true } = {}) {
    const input = String(rawText ?? '');
    if (!input) return { markdown: '', filesToSend: [], imagesToSend: [] };

    const { text: templateText, files, localImages } = extractOutboundMediaDirectives(input);
    const filesToSend = [];
    const imagesToSend = [];
    let resolvedText = templateText;

    for (const [idx, fileRef] of files.entries()) {
      if (idx >= MAX_AUTO_OUTBOUND_FILES) break;
      filesToSend.push({ rawPath: fileRef.rawPath, label: basename(fileRef.rawPath) || fileRef.rawPath });
    }

    let uploadedImageCount = 0;
    for (const img of localImages) {
      const altLabel = img.alt.trim() || basename(img.target) || img.target;
      let replacement = altLabel;

      if (allowUpload && uploadedImageCount < MAX_AUTO_OUTBOUND_IMAGES) {
        const lowerTarget = img.target.toLowerCase();
        if (isFeishuSupportedImageExt(img.target)) {
          try {
            const info = await assertSafeOutboundFilePath(img.target, {
              kind: 'image',
              allowedDirs: this.#allowedOutboundDirs,
            });
            if (mode === 'card' && typeof this.#channel.uploadImage === 'function') {
              const bytes = await readFile(info.realPath);
              const imageKey = await this.#channel.uploadImage(bytes, { signal: this.#signal });
              uploadedImageCount += 1;
              replacement = `![${img.alt}](${imageKey})`;
            } else {
              uploadedImageCount += 1;
              imagesToSend.push({ rawPath: info.realPath, info, label: info.fileName });
              replacement = altLabel;
            }
          } catch (error) {
            const reason = conciseMediaFailureReason(error);
            this.#emitDiagnostic('warn', `Skipped outbound local image (${img.target}): ${reason}`);
            replacement = `${altLabel}（图片未上传：${reason}）`;
          }
        } else if (lowerTarget.endsWith('.svg')) {
          if (filesToSend.length < MAX_AUTO_OUTBOUND_FILES) {
            try {
              const info = await assertSafeOutboundFilePath(img.target, {
                kind: 'file',
                allowedDirs: this.#allowedOutboundDirs,
              });
              filesToSend.push({ rawPath: info.realPath, info, label: info.fileName });
              replacement = `${altLabel}（SVG 已作为附件发送）`;
            } catch (error) {
              const reason = conciseMediaFailureReason(error);
              this.#emitDiagnostic('warn', `Skipped outbound SVG image (${img.target}): ${reason}`);
              replacement = `${altLabel}（图片未上传：${reason}）`;
            }
          }
        }
      }

      resolvedText = resolvedText.replace(img.token, () => replacement);
    }

    // CRITICAL ordering invariant (P2-3): sanitize invalid hrefs & style Markdown ONLY
    // AFTER local image directives have been uploaded to `img_v3_...`!
    const formattedMarkdown = mode === 'card'
      ? formatFeishuCardMarkdown(resolvedText)
      : resolvedText;

    return {
      markdown: formattedMarkdown,
      filesToSend,
      imagesToSend,
    };
  }

  async #deliverOutboundAttachments(chatId, { files = [], images = [], replyTo, replyInThread = false, onReplyThreadId = null } = {}) {
    if ((!files || files.length === 0) && (!images || images.length === 0)) return;
    const notices = [];
    let effectiveReplyInThread = Boolean(replyInThread);
    const handleReplyThreadId = async (tid, meta = {}) => {
      if (meta?.fallbackNonThread === true) {
        effectiveReplyInThread = false;
      }
      if (typeof onReplyThreadId === 'function') {
        await onReplyThreadId(tid, meta);
      }
    };

    for (const item of images) {
      try {
        const info = item.info ?? await assertSafeOutboundFilePath(item.rawPath, {
          kind: 'image',
          allowedDirs: this.#allowedOutboundDirs,
        });
        const bytes = await readFile(info.realPath);
        await this.#channel.sendImage(chatId, {
          artifactId: `img_${randomUUID().slice(0, 12)}`,
          deliveryKey: `img_${randomUUID()}`,
          fileName: info.fileName,
          bytes,
        }, { replyTo, replyInThread: effectiveReplyInThread, onReplyThreadId: handleReplyThreadId, signal: this.#signal });
      } catch (error) {
        const reason = conciseMediaFailureReason(error);
        this.#emitDiagnostic('warn', `Failed to send outbound image (${item.label || item.rawPath}): ${reason}`);
        notices.push(`- 图片 ${item.label || item.rawPath}：${reason}`);
      }
    }

    for (const item of files) {
      try {
        const info = item.info ?? await assertSafeOutboundFilePath(item.rawPath, {
          kind: 'file',
          allowedDirs: this.#allowedOutboundDirs,
        });
        const bytes = await readFile(info.realPath);
        await this.#channel.sendFile(chatId, {
          artifactId: `file_${randomUUID().slice(0, 12)}`,
          deliveryKey: `file_${randomUUID()}`,
          fileName: info.fileName,
          fileType: info.fileType,
          bytes,
        }, { replyTo, replyInThread: effectiveReplyInThread, onReplyThreadId: handleReplyThreadId, signal: this.#signal });
      } catch (error) {
        const reason = conciseMediaFailureReason(error);
        this.#emitDiagnostic('warn', `Failed to send outbound file (${item.label || item.rawPath}): ${reason}`);
        notices.push(`- 文件 ${item.label || item.rawPath}：${reason}`);
      }
    }

    if (notices.length > 0) {
      await this.#sendText(
        chatId,
        `⚠️ 部分附件未能自动发送：\n${notices.join('\n')}`,
        { replyTo, replyInThread: effectiveReplyInThread, onReplyThreadId: handleReplyThreadId },
      ).catch(() => {});
    }
  }

  async #deliverProactiveReply(chatId, rawText, { replyTo, replyInThread = false, convContext = null, onReplyThreadId = null } = {}) {
    const prepared = await this.#prepareOutboundMedia(rawText, { mode: 'card', allowUpload: true });
    const visible = prepared.markdown || (prepared.filesToSend.length > 0 ? '📎 已附上相关文件，请查收。' : '');
    if (visible) {
      await this.#sendMarkdownCards(chatId, visible, { replyTo, replyInThread, convContext, onReplyThreadId });
    }
    await this.#deliverOutboundAttachments(chatId, {
      files: prepared.filesToSend,
      images: prepared.imagesToSend,
      replyTo,
      replyInThread,
      onReplyThreadId,
    });
  }

  // ── Session Watcher, Deferred Delivery & Async Needs-You Push (P0-2) ───

  #isChatBusy(botName, orcaChatId) {
    if (!orcaChatId) return false;
    if (botName && this.#activeChatKeys.has(`${botName}:${orcaChatId}`)) return true;
    for (const turn of this.#activeTurns.values()) {
      if (turn?.chatId === orcaChatId && (!botName || turn.botName === botName)) return true;
    }
    if (typeof this.#harness.isChatLocked === 'function' && this.#harness.isChatLocked(orcaChatId)) {
      return true;
    }
    return false;
  }

  #addDeliveredHashToWatch(watch, text, nowMs) {
    const hash = hashAssistantText(text);
    if (!hash) return;
    const prev = Array.isArray(watch.recentDeliveredHashes) ? watch.recentDeliveredHashes : [];
    const filtered = prev.filter((item) => item?.hash && item.hash !== hash && nowMs - (item.at ?? nowMs) <= WATCH_HASH_TTL_MS);
    filtered.push({ hash, at: nowMs });
    if (filtered.length > MAX_WATCH_HASHES) {
      filtered.splice(0, filtered.length - MAX_WATCH_HASHES);
    }
    watch.recentDeliveredHashes = filtered;
  }

  #watchHasDeliveredHash(watch, text, nowMs) {
    const hash = hashAssistantText(text);
    if (!hash) return false;
    const list = Array.isArray(watch.recentDeliveredHashes) ? watch.recentDeliveredHashes : [];
    return list.some((item) => item?.hash === hash && nowMs - (item.at ?? nowMs) <= WATCH_HASH_TTL_MS);
  }

  #addPushedItemEventToWatch(watch, eventKey) {
    if (!eventKey) return;
    const set = new Set(Array.isArray(watch.lastPushedItemEvents) ? watch.lastPushedItemEvents : []);
    set.add(eventKey);
    watch.lastPushedItemEvents = [...set].slice(-MAX_WATCH_PUSHED_ITEMS);
  }

  async #isSoleOwnerOfChat(convKey, botName, orcaChatId) {
    const bindings = await this.#state.listBindings?.().catch(() => []) ?? [];
    const others = bindings.filter((b) => b.convKey !== convKey && b.botName === botName && b.chatId === orcaChatId);
    return others.length === 0;
  }

  async #recordTurnCompletionSync({
    convKey,
    botName,
    orcaChatId,
    isHomeChat,
    target,
    replyToMessageId,
    threadId,
    replyInThread,
    prompt,
    askResult,
  }) {
    await this.#ensureSyncLoaded();
    const nowMs = this.#now();
    const finalEntries = Array.isArray(askResult.finalSnapshotEntries) ? askResult.finalSnapshotEntries : null;
    let tailSigs = finalEntries !== null
      ? extractEntriesSignature(finalEntries)
      : null;

    if (tailSigs === null && orcaChatId && typeof this.#harness.readSession === 'function') {
      const snap = await this.#harness.readSession(orcaChatId, { limit: 100, signal: this.#signal }).catch(() => null);
      if (Array.isArray(snap?.entries)) {
        tailSigs = extractEntriesSignature(snap.entries);
      }
    }

    // 1. Update / create watch record respecting privacy & anti-leak invariant:
    //    - Private p2p DM auto-watches (and claims auto-ownership over prior auto p2p watches for same Home Chat)
    //    - Group/topic on Home Chat, unknown/legacy binding (`isHomeChat !== false`), or shared chat NEVER
    //      auto-watches unless explicitly `/watch on`
    //    - Dedicated non-Home chat (`isHomeChat === false`) owned solely by a group/topic may auto-watch
    const existing = this.#watches.get(convKey);
    const isPrivate = isPrivateConversation(convKey, target?.chatType);
    const soleOwner = isHomeChat === false && await this.#isSoleOwnerOfChat(convKey, botName, orcaChatId);
    const autoWatchEligible = this.#autoPushAsyncReplies && (isPrivate || soleOwner);

    if (existing) {
      const nextEnabled = existing.explicit
        ? existing.enabled
        : autoWatchEligible;
      existing.botName = botName;
      existing.chatId = orcaChatId;
      existing.isHomeChat = isHomeChat !== false;
      existing.target = normalizeTargetRecord({
        chatId: target?.chatId ?? existing.target?.chatId ?? null,
        chatType: target?.chatType ?? existing.target?.chatType ?? null,
        threadId: target?.threadId ?? existing.target?.threadId ?? null,
        senderOpenId: target?.senderOpenId ?? existing.target?.senderOpenId ?? null,
        replyToMessageId: replyInThread
          ? (target?.replyToMessageId ?? replyToMessageId ?? existing.target?.replyToMessageId ?? null)
          : (existing.target?.replyToMessageId ?? null),
      });
      existing.enabled = nextEnabled;
      existing.updatedAt = nowMs;
      if (tailSigs !== null) {
        existing.tailSignatures = tailSigs;
        existing.seeded = true;
      }
      if (askResult.text && !askResult.noReply) {
        this.#addDeliveredHashToWatch(existing, askResult.text, nowMs);
      }
      if (Array.isArray(askResult.needsYouItems)) {
        for (const item of askResult.needsYouItems) {
          this.#addPushedItemEventToWatch(existing, `${item.itemNumber}:${item.eventId}`);
        }
      }
    } else if (autoWatchEligible) {
      const created = {
        convKey,
        botName,
        chatId: orcaChatId,
        isHomeChat: isHomeChat !== false,
        target: normalizeTargetRecord({
          chatId: target?.chatId ?? null,
          chatType: target?.chatType ?? null,
          threadId: target?.threadId ?? null,
          senderOpenId: target?.senderOpenId ?? null,
          replyToMessageId: replyInThread ? (target?.replyToMessageId ?? replyToMessageId ?? null) : null,
        }),
        enabled: true,
        explicit: false,
        seeded: tailSigs !== null,
        tailSignatures: tailSigs ?? [],
        recentDeliveredHashes: [],
        lastPushedItemEvents: [],
        updatedAt: nowMs,
      };
      if (askResult.text && !askResult.noReply) {
        this.#addDeliveredHashToWatch(created, askResult.text, nowMs);
      }
      if (Array.isArray(askResult.needsYouItems)) {
        for (const item of askResult.needsYouItems) {
          this.#addPushedItemEventToWatch(created, `${item.itemNumber}:${item.eventId}`);
        }
      }
      this.#watches.set(convKey, created);
    }

    // Enforce anti-leak ownership whenever another convKey shares `(botName, orcaChatId)`:
    // - ALWAYS disable any non-explicit group/topic auto-watch (chat is no longer sole-owned!)
    // - When a private DM becomes active, transfer auto-watch DM ownership from older auto p2p DMs
    const currWatch = this.#watches.get(convKey);
    for (const [otherKey, otherWatch] of this.#watches.entries()) {
      if (otherKey === convKey) continue;
      if (otherWatch.botName !== botName || otherWatch.chatId !== orcaChatId || otherWatch.explicit) {
        continue;
      }
      const otherIsPrivate = isPrivateConversation(otherKey, otherWatch.target?.chatType);
      if (!otherIsPrivate) {
        if (otherWatch.enabled) {
          otherWatch.enabled = false;
          otherWatch.updatedAt = nowMs;
        }
      } else if (isPrivate && autoWatchEligible && currWatch?.enabled && otherWatch.enabled) {
        otherWatch.enabled = false;
        otherWatch.updatedAt = nowMs;
      }
    }

    // Advance watermarks & delivered hashes for ALL watches sharing (botName, orcaChatId)
    // so an interactive reply delivered here is NEVER echoed as an unprompted push!
    for (const watch of this.#watches.values()) {
      if (watch.botName !== botName || watch.chatId !== orcaChatId) continue;
      if (tailSigs !== null) {
        watch.tailSignatures = tailSigs;
        watch.seeded = true;
      }
      if (askResult.text && !askResult.noReply) {
        this.#addDeliveredHashToWatch(watch, askResult.text, nowMs);
      }
      if (Array.isArray(askResult.needsYouItems)) {
        for (const item of askResult.needsYouItems) {
          this.#addPushedItemEventToWatch(watch, `${item.itemNumber}:${item.eventId}`);
        }
      }
      watch.updatedAt = nowMs;
    }

    // Retire any earlier pending deferred deliveries on `(botName, orcaChatId)` now that a
    // newer interactive turn has executed on this chat, preventing cross-turn privacy leaks!
    for (const [defId, oldDef] of [...this.#deferred.entries()]) {
      if (oldDef.botName === botName && oldDef.chatId === orcaChatId) {
        this.#deferred.delete(defId);
      }
    }

    // 2. On ask() timeout: persist a deferred delivery targeting strictly the originating convKey/target/thread
    if (askResult.timedOut && orcaChatId && target?.chatId) {
      const baselineSigs = Array.isArray(askResult.baselineEntries) && askResult.baselineEntries.length > 0
        ? extractEntriesSignature(askResult.baselineEntries)
        : (tailSigs ?? []);
      const deferredId = `def_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
      const deferredRecord = {
        id: deferredId,
        convKey,
        botName,
        chatId: orcaChatId,
        target: {
          chatId: target.chatId,
          chatType: target.chatType ?? null,
          threadId: threadId ?? target.threadId ?? null,
          senderOpenId: target.senderOpenId ?? null,
        },
        replyToMessageId: replyToMessageId ?? null,
        threadId: threadId ?? null,
        replyInThread: Boolean(replyInThread),
        prompt: String(prompt ?? ''),
        baselineTailSignatures: baselineSigs,
        lastAnchoredTail: tailSigs ?? [],
        partialDeliveredHash: askResult.text ? hashAssistantText(askResult.text) : null,
        createdAt: nowMs,
        expiresAt: nowMs + this.#deferredTtlMs,
      };
      this.#deferred.set(deferredId, deferredRecord);
      this.#emitDiagnostic('info', `Queued deferred delivery ${deferredId} for timed-out turn on ${botName}:${orcaChatId}`, { convKey });
    }

    await this.#persistSyncState();
  }

  async runWatcherTick({ forceNeedsYou = false, reason = 'poll' } = {}) {
    if (this.#disposed || this.#signal?.aborted) return;
    if (this.#watcherInFlight) {
      this.#watcherPendingRescan = true;
      return this.#watcherInFlight;
    }

    const run = (async () => {
      do {
        this.#watcherPendingRescan = false;
        if (this.#disposed || this.#signal?.aborted) break;
        await this.#runWatcherTickOnce({ forceNeedsYou, reason });
      } while (this.#watcherPendingRescan && !this.#disposed && !this.#signal?.aborted);
    })();

    this.#watcherInFlight = run;
    try {
      await run;
    } finally {
      if (this.#watcherInFlight === run) {
        this.#watcherInFlight = null;
      }
    }
  }

  async #runWatcherTickOnce({ forceNeedsYou = false } = {}) {
    await this.#ensureSyncLoaded();
    await this.#ensureInteractionsLoaded();
    if (this.#disposed || this.#signal?.aborted) return;

    const nowMs = this.#now();
    let syncDirty = false;
    const snapshotCache = new Map();

    const readCachedSession = async (orcaChatId) => {
      if (snapshotCache.has(orcaChatId)) return snapshotCache.get(orcaChatId);
      if (typeof this.#harness.readSession !== 'function') return null;
      const snap = await this.#harness.readSession(orcaChatId, { limit: 100, signal: this.#signal }).catch(() => null);
      snapshotCache.set(orcaChatId, snap);
      return snap;
    };

    // 1. Prune expired deferred deliveries and deliver completed ones strictly to their originating target/thread
    for (const [id, def] of [...this.#deferred.entries()]) {
      if (this.#disposed || this.#signal?.aborted) return;
      if (nowMs > (def.expiresAt ?? 0)) {
        this.#deferred.delete(id);
        syncDirty = true;
        continue;
      }
      if (!def.chatId || !def.target?.chatId) {
        this.#deferred.delete(id);
        syncDirty = true;
        continue;
      }
      if (this.#isChatBusy(def.botName, def.chatId)) continue;

      const snapshot = await readCachedSession(def.chatId);
      if (!snapshot || !WATCH_SETTLED_STATES.has(snapshot.state)) continue;

      let diff = diffEntriesFromSignatures(def.baselineTailSignatures, snapshot.entries, {
        sentPrompt: def.prompt,
        turnStartedAt: def.createdAt,
      });
      if ((!diff.matched || diff.entries.length === 0) && Array.isArray(def.lastAnchoredTail) && def.lastAnchoredTail.length > 0) {
        const anchoredDiff = diffEntriesFromSignatures(def.lastAnchoredTail, snapshot.entries, {
          sentPrompt: def.prompt,
          turnStartedAt: def.createdAt,
        });
        if (anchoredDiff.matched && anchoredDiff.entries.length > 0) {
          diff = anchoredDiff;
        }
      }

      // Strictly bound deferred diff to the originating turn: NEVER cross past a subsequent user prompt!
      const { entries: turnScopedEntries, truncatedAtNextUser } = sliceEntriesForDeferredTurn(diff.entries, def.prompt);
      const rawAssistant = extractLatestAssistantText(turnScopedEntries);
      if (!rawAssistant) {
        if (truncatedAtNextUser) {
          // A subsequent turn already started and this deferred turn emitted nothing before it -> retire!
          this.#deferred.delete(id);
          syncDirty = true;
        }
        continue;
      }
      if (isNoReplyText(rawAssistant)) {
        this.#deferred.delete(id);
        syncDirty = true;
        continue;
      }
      const textHash = hashAssistantText(rawAssistant);
      if (def.partialDeliveredHash && textHash === def.partialDeliveredHash) {
        // Session is settled (or a newer turn already followed) and no new text beyond partial reply appeared -> retire!
        this.#deferred.delete(id);
        syncDirty = true;
        continue;
      }

      try {
        await this.#deliverProactiveReply(def.target.chatId, rawAssistant, {
          replyTo: def.replyToMessageId || undefined,
          replyInThread: Boolean(def.replyInThread),
          convContext: {
            convKey: def.convKey,
            chatId: def.target.chatId,
            chatType: def.target.chatType,
            threadId: def.threadId,
          },
        });
        this.#deferred.delete(id);
        const currSigs = extractEntriesSignature(snapshot.entries);
        for (const watch of this.#watches.values()) {
          if (watch.botName === def.botName && watch.chatId === def.chatId) {
            if (!truncatedAtNextUser) {
              watch.tailSignatures = currSigs;
              watch.seeded = true;
            }
            this.#addDeliveredHashToWatch(watch, rawAssistant, nowMs);
            watch.updatedAt = nowMs;
          }
        }
        this.#status.messagesReplied = (this.#status.messagesReplied ?? 0) + 1;
        this.#status.lastReplyAt = new Date().toISOString();
        this.#emitDiagnostic('info', `Delivered deferred reply ${id} to ${def.convKey}`, { convKey: def.convKey });
        syncDirty = true;
      } catch (error) {
        this.#emitDiagnostic('warn', `Deferred delivery ${id} failed: ${error?.message || error}`, { convKey: def.convKey });
      }
    }

    // Track chats that STILL have pending deferred deliveries after Section 1 (e.g. unsettled
    // or transient send failure) so Section 2 does NOT race and double-send the same reply!
    const pendingDeferredChatKeys = new Set();
    for (const def of this.#deferred.values()) {
      if (def.botName && def.chatId) {
        pendingDeferredChatKeys.add(`${def.botName}:${def.chatId}`);
      }
    }

    // 2. Process enabled watched sessions (grouped by unique Orca botName:chatId)
    const groups = new Map();
    for (const watch of this.#watches.values()) {
      if (!watch.enabled || !watch.botName || !watch.chatId || !watch.target?.chatId) continue;
      const key = `${watch.botName}:${watch.chatId}`;
      if (!groups.has(key)) groups.set(key, { botName: watch.botName, orcaChatId: watch.chatId, watches: [] });
      groups.get(key).watches.push(watch);
    }

    for (const group of groups.values()) {
      if (this.#disposed || this.#signal?.aborted) return;
      const groupKey = `${group.botName}:${group.orcaChatId}`;
      if (this.#isChatBusy(group.botName, group.orcaChatId)) continue;
      if (pendingDeferredChatKeys.has(groupKey)) continue;

      const snapshot = await readCachedSession(group.orcaChatId);
      if (!snapshot) continue;
      // Wait until the session is idle/done before pushing unprompted replies
      if (!WATCH_SETTLED_STATES.has(snapshot.state)) continue;

      const currSigs = extractEntriesSignature(snapshot.entries);
      for (const watch of group.watches) {
        if (!watch.seeded) {
          // Cold-start silence: seed watermark silently on first successful read, NEVER replay old history!
          watch.tailSignatures = currSigs;
          watch.seeded = true;
          watch.updatedAt = nowMs;
          syncDirty = true;
          continue;
        }

        // When watch was seeded on an initially empty session (`tailSignatures.length === 0`),
        // all current entries are genuinely new — do NOT swallow the first real reply!
        const hasEmptySeedWatermark = !Array.isArray(watch.tailSignatures) || watch.tailSignatures.length === 0;
        const diff = hasEmptySeedWatermark
          ? { entries: snapshot.entries, matched: true, mode: 'empty_seeded' }
          : diffEntriesFromSignatures(watch.tailSignatures, snapshot.entries);

        if (diff.mode === 'compacted') {
          // Compaction safety: zero overlap -> advance watermark silently without dumping history!
          watch.tailSignatures = currSigs;
          watch.updatedAt = nowMs;
          syncDirty = true;
          continue;
        }

        if (!diff.matched || diff.entries.length === 0) continue;

        const rawAssistant = extractLatestAssistantText(diff.entries);
        if (!rawAssistant || isNoReplyText(rawAssistant) || this.#watchHasDeliveredHash(watch, rawAssistant, nowMs)) {
          // Nothing needs to be pushed -> safe to advance watermark immediately
          watch.tailSignatures = currSigs;
          watch.updatedAt = nowMs;
          syncDirty = true;
          continue;
        }

        try {
          const replyInThread = Boolean(watch.target.threadId && watch.target.chatType !== 'p2p');
          await this.#deliverProactiveReply(watch.target.chatId, rawAssistant, {
            replyTo: replyInThread ? (watch.target.replyToMessageId || undefined) : undefined,
            replyInThread,
            convContext: {
              convKey: watch.convKey,
              chatId: watch.target.chatId,
              chatType: watch.target.chatType,
              threadId: watch.target.threadId,
            },
          });
          // Advance watermark ONLY AFTER Feishu delivery succeeds so transient errors retry cleanly!
          watch.tailSignatures = currSigs;
          this.#addDeliveredHashToWatch(watch, rawAssistant, nowMs);
          watch.updatedAt = nowMs;
          syncDirty = true;
          this.#status.messagesReplied = (this.#status.messagesReplied ?? 0) + 1;
          this.#status.lastReplyAt = new Date().toISOString();
          this.#emitDiagnostic('info', `Pushed async reply from ${watch.botName}:${watch.chatId} to ${watch.convKey}`, { convKey: watch.convKey });
        } catch (error) {
          this.#emitDiagnostic('warn', `Failed to push async reply to ${watch.convKey}: ${error?.message || error}`, { convKey: watch.convKey });
        }
      }
    }

    // 3. Async `Needs you` auto-push (rate-limited unless event-woken or forced)
    const shouldCheckNeedsYou = this.#needsYouSync
      && typeof this.#harness.listNeedsYouItems === 'function'
      && groups.size > 0
      && (forceNeedsYou || nowMs - this.#watcherLastNeedsYouAt >= this.#needsYouWatchMinIntervalMs);

    if (shouldCheckNeedsYou) {
      this.#watcherLastNeedsYouAt = nowMs;
      const botsWithWatches = new Set([...groups.values()].map((g) => g.botName));
      for (const botName of botsWithWatches) {
        if (this.#disposed || this.#signal?.aborted) return;
        const items = await this.#harness.listNeedsYouItems(botName, { signal: this.#signal }).catch(() => []);
        for (const item of items) {
          const eventKey = `${item.itemNumber}:${item.eventId}`;
          const targetWatches = [...this.#watches.values()].filter((w) => {
            if (!w.enabled || w.botName !== botName || !w.target?.chatId) return false;
            if (item.chatId) return w.chatId === item.chatId;
            return isPrivateConversation(w.convKey, w.target?.chatType);
          });

          for (const watch of targetWatches) {
            if (this.#isChatBusy(botName, watch.chatId)) continue;
            if (Array.isArray(watch.lastPushedItemEvents) && watch.lastPushedItemEvents.includes(eventKey)) {
              continue;
            }
            const alreadyPending = [...this.#pendingInteractions.values()].some(
              (p) => !p.completed && p.convKey === watch.convKey && p.itemNumber === item.itemNumber && p.itemEventId === item.eventId,
            );
            if (alreadyPending) {
              this.#addPushedItemEventToWatch(watch, eventKey);
              syncDirty = true;
              continue;
            }
            try {
              const replyInThread = Boolean(watch.target.threadId && watch.target.chatType !== 'p2p');
              await this.#presentNeedsYouItem({
                convKey: watch.convKey,
                chatId: watch.target.chatId,
                convContext: {
                  convKey: watch.convKey,
                  chatId: watch.target.chatId,
                  chatType: watch.target.chatType,
                  threadId: watch.target.threadId,
                },
                replyTo: replyInThread ? (watch.target.replyToMessageId || undefined) : undefined,
                replyInThread,
                item,
              });
              this.#addPushedItemEventToWatch(watch, eventKey);
              watch.updatedAt = nowMs;
              syncDirty = true;
            } catch (error) {
              this.#emitDiagnostic('warn', `Failed to auto-push Needs you item #${item.itemNumber}: ${error?.message || error}`, { convKey: watch.convKey });
            }
          }
        }
      }
    }

    if (syncDirty) {
      await this.#persistSyncState();
    }
  }

  async #handleWatchCommand({ args, convKey, chatId, chatType, threadId, senderOpenId, replyTo, replyInThread, threadSession = null }) {
    await this.#ensureSyncLoaded();
    const session = threadSession ?? this.#createThreadSession({
      convKey, chatId, chatType, threadId, senderOpenId, replyInThread, replyTo,
    });
    const sendOpts = () => ({
      replyTo,
      replyInThread: session.replyInThread,
      onReplyThreadId: session.onReplyThreadId,
    });
    const sub = String(args ?? '').trim().toLowerCase();
    if (sub && !['on', 'off', 'status'].includes(sub)) {
      await this.#sendText(chatId, '用法：`/watch`、`/watch on`、`/watch off` 或 `/watch status`', sendOpts());
      return;
    }

    if (!sub || sub === 'status') {
      const watch = this.#watches.get(session.convKey);
      const pendingDeferred = [...this.#deferred.values()].filter((d) => d.convKey === session.convKey).length;
      const modeText = watch?.enabled
        ? (watch.explicit ? '已开启（手动 `/watch on`）' : '已开启（自动）')
        : (watch?.explicit ? '已关闭（手动 `/watch off`）' : '未开启');
      const boundText = watch?.botName && watch?.chatId
        ? `\`${watch.botName}\` / \`${watch.chatId.slice(0, 8)}…\``
        : '尚未绑定会话';
      const lines = [
        `👁️ **后台异步推送状态**：${modeText}`,
        `- 监听目标：${boundText}`,
        `- 待补推超时任务：${pendingDeferred} 个`,
        '使用 `/watch on` 开启，`/watch off` 关闭。',
      ];
      await this.#sendText(chatId, lines.join('\n'), sendOpts());
      return;
    }

    const nowMs = this.#now();
    if (sub === 'off') {
      const existing = this.#watches.get(session.convKey);
      const updated = {
        ...(existing ?? {
          convKey: session.convKey,
          botName: '',
          chatId: null,
          isHomeChat: false,
          target: normalizeTargetRecord({
            chatId,
            chatType,
            threadId: session.threadId,
            senderOpenId,
            ...(session.replyInThread && replyTo ? { replyToMessageId: replyTo } : {}),
          }),
          seeded: false,
          tailSignatures: [],
          recentDeliveredHashes: [],
          lastPushedItemEvents: [],
        }),
        enabled: false,
        explicit: true,
        updatedAt: nowMs,
      };
      this.#watches.set(session.convKey, updated);
      await this.#persistSyncState();
      await this.#sendText(chatId, '🔕 已关闭当前聊天的异步任务自动推送（`/watch off`）。', sendOpts());
      return;
    }

    // `/watch on`
    const binding = (await this.#getEffectiveBinding(session.convKey)) ?? {};
    const botName = await this.#resolveBotName(session.convKey, binding);
    let orcaChatId = binding.botName === botName ? binding.chatId : null;
    let isHomeChat = binding.isHomeChat === true;
    if (!orcaChatId && this.#useHomeChat) {
      const home = await this.#harness.getHomeChat(botName, { signal: this.#signal }).catch(() => null);
      if (home?.id) {
        orcaChatId = home.id;
        isHomeChat = Boolean(home.home ?? true);
      }
    }
    if (!orcaChatId) {
      await this.#sendText(chatId, '当前聊天尚未绑定具体 Orca Bot 会话，请先发送一条消息或用 `/chats` 选择会话后再开启 `/watch on`。', sendOpts());
      return;
    }

    // Cold-start silence: seed watermark from current session tail so enabling `/watch on` never dumps history!
    const existing = this.#watches.get(session.convKey);
    let tailSignatures = existing?.chatId === orcaChatId && existing?.seeded && Array.isArray(existing.tailSignatures)
      ? existing.tailSignatures
      : null;
    let seeded = Boolean(existing?.chatId === orcaChatId && existing?.seeded);
    if (!seeded && typeof this.#harness.readSession === 'function') {
      const snap = await this.#harness.readSession(orcaChatId, { limit: 100, signal: this.#signal }).catch(() => null);
      if (Array.isArray(snap?.entries)) {
        tailSignatures = extractEntriesSignature(snap.entries);
        seeded = true;
      }
    }

    const nextWatch = {
      convKey: session.convKey,
      botName,
      chatId: orcaChatId,
      isHomeChat: Boolean(isHomeChat),
      target: normalizeTargetRecord({
        chatId,
        chatType,
        threadId: session.threadId,
        senderOpenId,
        ...(session.replyInThread && replyTo ? { replyToMessageId: replyTo } : {}),
      }),
      enabled: true,
      explicit: true,
      seeded,
      tailSignatures: tailSignatures ?? [],
      recentDeliveredHashes: existing?.recentDeliveredHashes ?? [],
      lastPushedItemEvents: existing?.lastPushedItemEvents ?? [],
      updatedAt: nowMs,
    };
    this.#watches.set(session.convKey, nextWatch);
    await this.#persistSyncState();
    await this.#sendText(
      chatId,
      `✅ 已开启当前聊天的后台异步推送（\`${botName}\` / \`${orcaChatId.slice(0, 8)}…\`）。后续后台任务完成或新增 Needs you 确认时将自动推送到此聊天。`,
      sendOpts(),
    );
  }

  // ── Needs You Interactive Question Sync (Persistent + Multi-Select) ────

  #findActiveInteractionForConv(convKey) {
    for (const entry of this.#pendingInteractions.values()) {
      if (entry.convKey === convKey && !entry.completed) return entry;
    }
    return null;
  }

  async #persistInteraction(state) {
    if (!state?.id || typeof this.#state.saveInteraction !== 'function') return;
    state.updatedAt = this.#now();
    await this.#state.saveInteraction(serializeInteractionState(state), { now: state.updatedAt }).catch((error) => {
      this.#logger?.warn?.(`[orca-feishu-im] failed to persist interaction ${state.id}: ${error?.message || error}`);
    });
  }

  async #deletePersistedInteraction(interactionId) {
    if (!interactionId || typeof this.#state.deleteInteraction !== 'function') return;
    await this.#state.deleteInteraction(interactionId, { now: this.#now() }).catch((error) => {
      this.#logger?.warn?.(`[orca-feishu-im] failed to delete persisted interaction ${interactionId}: ${error?.message || error}`);
    });
  }

  async #presentNeedsYouItem({ convKey, chatId, convContext, replyTo, replyInThread, threadSession = null, item }) {
    await this.#ensureInteractionsLoaded();
    const interactionId = `ny_${item.itemNumber}_${randomUUID().replaceAll('-', '').slice(0, 8)}`;
    const questions = Array.isArray(item.questions) && item.questions.length > 0
      ? item.questions
      : [{
          prompt: item.fallbackText || `事项 #${item.itemNumber}「${item.title}」需要你的确认或回复。`,
          options: [],
          multi: false,
        }];
    const nowMs = this.#now();
    const effectiveConvKey = threadSession?.convKey ?? convContext?.convKey ?? convKey;
    const effectiveConvContext = threadSession?.convContext ?? normalizeConvContext(convContext, { convKey: effectiveConvKey, chatId });

    const state = {
      id: interactionId,
      convKey: effectiveConvKey,
      chatId,
      convContext: normalizeConvContext(effectiveConvContext, { convKey: effectiveConvKey, chatId }),
      replyInThread: Boolean(threadSession ? threadSession.replyInThread : replyInThread),
      itemNumber: item.itemNumber,
      itemEventId: item.eventId ?? null,
      itemChatId: item.chatId ?? null,
      botName: item.botName ?? null,
      title: typeof item.title === 'string' ? item.title : String(item.title ?? ''),
      context: typeof item.context === 'string' ? item.context : '',
      questions,
      answers: [],
      currentIndex: 0,
      messageIds: new Map(),
      selectedMulti: {},
      submitting: false,
      completed: false,
      answered: false,
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    this.#pendingInteractions.set(interactionId, state);
    threadSession?.trackInteraction(interactionId);
    await this.#sendQuestionStep(state, 0, {
      replyTo,
      replyInThread: state.replyInThread,
      convContextOverride: threadSession?.convContext ?? state.convContext,
      onReplyThreadId: threadSession?.onReplyThreadId,
      trackCardMessageId: threadSession?.trackCardMessageId,
    });
    if (threadSession) {
      state.convKey = threadSession.convKey;
      state.convContext = normalizeConvContext(threadSession.convContext, { convKey: threadSession.convKey, chatId });
      state.replyInThread = Boolean(threadSession.replyInThread);
    }
    await this.#persistInteraction(state);
    return interactionId;
  }

  async #sendQuestionStep(state, qIndex, {
    replyTo,
    replyInThread = state.replyInThread,
    convContextOverride = null,
    onReplyThreadId = null,
    trackCardMessageId = null,
  } = {}) {
    const q = state.questions[qIndex];
    if (!q) return;
    const itemBotLabel = formatOrcaBotLabel(state.botName);
    const header = qIndex === 0
      ? `**${itemBotLabel} 事项 #${state.itemNumber}：${state.title}**${state.context ? `\n${state.context}` : ''}`
      : `**事项 #${state.itemNumber}：${state.title}**`;

    const selectedIndices = Array.isArray(state.selectedMulti?.[qIndex]) ? state.selectedMulti[qIndex] : [];
    const card = questionCard({
      interactionId: state.id,
      header,
      question: q.prompt,
      options: q.options,
      index: qIndex,
      total: state.questions.length,
      multi: q.multi === true,
      selectedIndices,
    });
    const messageId = await this.#sendCard(state.chatId, card, {
      replyTo,
      replyInThread,
      convContext: convContextOverride ?? state.convContext,
      onReplyThreadId,
      trackCardMessageId,
    });
    if (typeof messageId === 'string' && messageId) {
      state.messageIds.set(qIndex, messageId);
    }
  }

  async #toggleInteractionOption({ interactionId, questionIndex, optionIndex, chatId, replyTo, replyInThread = false }) {
    await this.#ensureInteractionsLoaded();
    if (this.#interactionInFlight.has(interactionId)) return;
    const state = this.#pendingInteractions.get(interactionId);
    if (!state || state.completed) {
      await this.#sendText(chatId, '该确认请求已处理完成或已过期。', { replyTo, replyInThread }).catch(() => {});
      return;
    }
    if (questionIndex !== state.currentIndex || state.submitting) return;
    const q = state.questions[questionIndex];
    if (!q || q.multi !== true || !Array.isArray(q.options)) return;
    if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= q.options.length) return;

    this.#interactionInFlight.add(interactionId);
    try {
      const current = new Set(Array.isArray(state.selectedMulti?.[questionIndex]) ? state.selectedMulti[questionIndex] : []);
      if (current.has(optionIndex)) current.delete(optionIndex);
      else current.add(optionIndex);
      const sorted = [...current].sort((a, b) => a - b);
      state.selectedMulti = { ...(state.selectedMulti ?? {}), [questionIndex]: sorted };
      await this.#persistInteraction(state);

      const cardMsgId = state.messageIds.get(questionIndex);
      const itemBotLabel = formatOrcaBotLabel(state.botName);
      const header = questionIndex === 0
        ? `**${itemBotLabel} 事项 #${state.itemNumber}：${state.title}**${state.context ? `\n${state.context}` : ''}`
        : `**事项 #${state.itemNumber}：${state.title}**`;
      const updatedCard = questionCard({
        interactionId: state.id,
        header,
        question: q.prompt,
        options: q.options,
        index: questionIndex,
        total: state.questions.length,
        multi: true,
        selectedIndices: sorted,
      });
      if (cardMsgId) {
        await this.#patchCard(cardMsgId, updatedCard).catch(() => {});
      }
    } finally {
      this.#interactionInFlight.delete(interactionId);
    }
  }

  async #submitMultiSelectAnswer({ interactionId, questionIndex, chatId, replyTo, replyInThread = false }) {
    await this.#ensureInteractionsLoaded();
    const state = this.#pendingInteractions.get(interactionId);
    if (!state || state.completed) {
      await this.#sendText(chatId, '该确认请求已处理完成或已过期。', { replyTo, replyInThread }).catch(() => {});
      return;
    }
    if (questionIndex !== state.currentIndex || state.submitting || this.#interactionInFlight.has(interactionId)) return;
    const q = state.questions[questionIndex];
    if (!q || !Array.isArray(q.options)) return;

    const selectedIndices = (Array.isArray(state.selectedMulti?.[questionIndex]) ? state.selectedMulti[questionIndex] : [])
      .filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < q.options.length)
      .sort((a, b) => a - b);

    if (selectedIndices.length === 0) {
      await this.#sendText(
        chatId,
        '⚠️ 请至少勾选 1 个选项后再点击「确认提交」（或点击「✏️ 其他答案…」输入自定义回复）。',
        { replyTo, replyInThread: replyInThread || state.replyInThread },
      ).catch(() => {});
      return;
    }

    const chosenLabels = selectedIndices.map((idx) => q.options[idx].label);
    await this.#submitInteractionAnswer({
      interactionId,
      questionIndex,
      answerText: chosenLabels.join('、'),
      chosenLabels,
      chatId,
      replyTo,
      replyInThread,
    });
  }

  async #submitInteractionAnswer({
    interactionId,
    questionIndex,
    answerText,
    chosenLabels = null,
    chatId,
    replyTo,
    replyInThread = false,
  }) {
    await this.#ensureInteractionsLoaded();
    const state = this.#pendingInteractions.get(interactionId);
    if (!state || state.completed) {
      await this.#sendText(chatId, '该确认请求已处理完成或已过期。', { replyTo, replyInThread }).catch(() => {});
      return;
    }
    if (questionIndex !== state.currentIndex || state.submitting || this.#interactionInFlight.has(interactionId)) return;

    const q = state.questions[questionIndex];
    const nextAnswers = [...state.answers, { prompt: q.prompt, answer: answerText }];
    const isFinalQuestion = questionIndex + 1 >= state.questions.length;
    const cardMsgId = state.messageIds.get(questionIndex);

    this.#interactionInFlight.add(interactionId);
    state.submitting = true;
    try {
      if (!isFinalQuestion) {
        state.answers = nextAnswers;
        state.currentIndex = questionIndex + 1;
        if (cardMsgId) {
          const receipt = answeredQuestionCard({
            header: `**${formatOrcaBotLabel(state.botName)} 事项 #${state.itemNumber}：${state.title}**`,
            question: q.prompt,
            options: q.options,
            chosen: answerText,
            chosenLabels,
            index: questionIndex,
            total: state.questions.length,
          });
          await this.#patchCard(cardMsgId, receipt).catch(() => {});
        }
        await this.#sendQuestionStep(state, state.currentIndex, {
          replyTo: (replyInThread || state.replyInThread) ? (cardMsgId ?? replyTo) : undefined,
          replyInThread: replyInThread || state.replyInThread,
        });
        await this.#persistInteraction(state);
        return;
      }

      // Final step: deliver to Orca FIRST; only mutate state and patch card to
      // "Answered" AFTER delivery succeeds so failed deliveries remain retryable!
      const formattedComment = nextAnswers.length === 1
        ? nextAnswers[0].answer
        : nextAnswers.map((a, i) => `${i + 1}. ${a.prompt}\n答：${a.answer}`).join('\n\n');

      const binding = await this.#getEffectiveBinding(state.convKey).catch(() => null);
      const targetOrcaChatId = state.itemChatId ?? binding?.chatId ?? null;
      const targetBotName = state.botName ?? binding?.botName ?? this.effectiveDefaultOrcaBot ?? null;

      await this.#harness.answerNeedsYouItem(state.itemNumber, formattedComment, {
        chatId: targetOrcaChatId,
        botName: targetBotName,
        title: state.title,
        questionPrompt: q.prompt,
        signal: this.#signal,
      });

      state.answers = nextAnswers;
      state.completed = true;
      state.answered = true;
      this.#pendingInteractions.delete(interactionId);
      await this.#deletePersistedInteraction(interactionId);

      if (cardMsgId) {
        const receipt = answeredQuestionCard({
          header: `**${formatOrcaBotLabel(state.botName)} 事项 #${state.itemNumber}：${state.title}**`,
          question: q.prompt,
          options: q.options,
          chosen: answerText,
          chosenLabels,
          index: questionIndex,
          total: state.questions.length,
        });
        await this.#patchCard(cardMsgId, receipt).catch(() => {});
      }
      this.#emitDiagnostic('info', `Submitted Feishu answer to Orca Bot item #${state.itemNumber}`);
    } catch (error) {
      state.completed = false;
      state.answered = false;
      this.#emitDiagnostic('error', `Failed to submit answer to item #${state.itemNumber}: ${error?.message}`);
      await this.#sendText(
        chatId,
        `⚠️ 回传答案到 Orca 事项 #${state.itemNumber} 失败（卡片仍保留可重试）：${error?.message || '未知错误'}`,
        { replyTo, replyInThread: replyInThread || state.replyInThread },
      ).catch(() => {});
    } finally {
      state.submitting = false;
      this.#interactionInFlight.delete(interactionId);
    }
  }

  // ── Slash Commands ─────────────────────────────────────────────────────

  async #retargetWatchIfPresent(convKey, botName, orcaChatId, { isHomeChat = true } = {}) {
    await this.#ensureSyncLoaded();
    const watch = this.#watches.get(convKey);
    const nowMs = this.#now();
    let changed = false;

    // If any OTHER non-explicit group/topic watch was sole-owning `(botName, orcaChatId)`,
    // binding this second `convKey` to that chat makes it shared -> disable that auto-watch!
    if (orcaChatId) {
      for (const [otherKey, otherWatch] of this.#watches.entries()) {
        if (otherKey === convKey) continue;
        if (
          otherWatch.botName === botName
          && otherWatch.chatId === orcaChatId
          && !otherWatch.explicit
          && otherWatch.enabled
          && !isPrivateConversation(otherKey, otherWatch.target?.chatType)
        ) {
          otherWatch.enabled = false;
          otherWatch.updatedAt = nowMs;
          changed = true;
        }
      }
    }

    if (watch && (watch.botName !== botName || watch.chatId !== orcaChatId)) {
      watch.botName = botName;
      watch.chatId = orcaChatId;
      watch.isHomeChat = isHomeChat !== false;
      watch.seeded = false;
      watch.tailSignatures = [];
      watch.updatedAt = nowMs;
      // Never carry a non-explicit group/topic auto-watch onto Home Chat or an unknown/shared chat
      if (!watch.explicit && !isPrivateConversation(convKey, watch.target?.chatType)) {
        const stillSole = isHomeChat === false && orcaChatId
          && await this.#isSoleOwnerOfChat(convKey, botName, orcaChatId);
        if (!stillSole) {
          watch.enabled = false;
        }
      }
      if (watch.enabled && orcaChatId && typeof this.#harness.readSession === 'function') {
        const snap = await this.#harness.readSession(orcaChatId, { limit: 100, signal: this.#signal }).catch(() => null);
        if (Array.isArray(snap?.entries)) {
          watch.tailSignatures = extractEntriesSignature(snap.entries);
          watch.seeded = true;
        }
      }
      changed = true;
    }

    if (changed) {
      await this.#persistSyncState();
    }
  }

  async #bindChat(convKey, botName, chatId, title, { isHomeChat } = {}) {
    const prev = await this.#getEffectiveBinding(convKey);
    const resolvedIsHome = typeof isHomeChat === 'boolean' ? isHomeChat : undefined;
    const binding = {
      botName,
      chatId,
      title: title || chatId,
      ...(resolvedIsHome !== undefined ? { isHomeChat: resolvedIsHome } : {}),
      pendingNewChat: null,
      source: prev?.source === 'manual' ? 'manual' : 'default',
    };
    await this.#state.setBinding(convKey, binding);
    await this.#retargetWatchIfPresent(convKey, botName, chatId, { isHomeChat: resolvedIsHome !== false }).catch(() => {});
    return binding;
  }

  async #handleCommand({ cmd, convKey, chatId, chatType, threadId, replyInThread, senderOpenId, replyTo }) {
    const { name, args } = cmd;
    const threadSession = this.#createThreadSession({
      convKey,
      chatId,
      chatType,
      threadId,
      senderOpenId,
      replyInThread,
      replyTo,
    });
    try {
      await this.#handleCommandBody({ cmd: { name, args }, convKey, chatId, chatType, senderOpenId, replyTo, threadSession });
    } finally {
      await threadSession.migrationChain.catch(() => undefined);
      if (isProvisionalRootKey(threadSession.convKey)) {
        await this.#state.deleteBinding?.(threadSession.convKey)?.catch?.(() => {});
      }
    }
  }

  async #handleCommandBody({ cmd, convKey, chatId, chatType, senderOpenId, replyTo, threadSession }) {
    const { name, args } = cmd;
    const convContext = threadSession.convContext;
    const sendTextOpts = () => ({
      replyTo,
      replyInThread: threadSession.replyInThread,
      onReplyThreadId: threadSession.onReplyThreadId,
    });
    const sendCardOpts = () => ({
      replyTo,
      replyInThread: threadSession.replyInThread,
      convContext,
      onReplyThreadId: threadSession.onReplyThreadId,
      trackCardMessageId: threadSession.trackCardMessageId,
    });
    this.#pendingMenus.delete(convKey);

    if (name === 'menu' || name === 'm') {
      await this.#sendMenuCard({
        convKey: threadSession.convKey,
        chatId,
        convContext,
        replyTo,
        replyInThread: threadSession.replyInThread,
        threadSession,
      });
      return;
    }

    if (name === 'help') {
      await this.#sendCard(chatId, orcaHelpCard(), sendCardOpts()).catch(async () => {
        await this.#sendText(chatId, orcaHelpText(), sendTextOpts());
      });
      return;
    }

    if (name === 'bots' || name === 'bot') {
      const bots = await this.#harness.listBots({ signal: this.#signal });
      if (args) {
        const picked = this.#resolveBotArg(bots, args);
        if (!picked) {
          await this.#sendText(chatId, `未找到匹配的 Orca Bot：\`${args}\`。发送 \`/bots\` 查看列表。`, sendTextOpts());
          return;
        }
        await this.#bindBot(threadSession.convKey, picked.name, chatId, replyTo, threadSession.replyInThread, {
          onReplyThreadId: threadSession.onReplyThreadId,
        });
        return;
      }
      const currentBot = await this.#resolveDisplayBotName(threadSession.convKey);
      this.#setPendingMenu(threadSession.convKey, { kind: 'bots', items: bots.slice(0, 10) });
      await this.#sendCard(chatId, orcaBotListCard(bots, currentBot), sendCardOpts());
      return;
    }

    if (name === 'chats' || name === 'chat' || name === 'sessions') {
      const botName = await this.#resolveBotName(threadSession.convKey);
      const chats = await this.#harness.listBotChats(botName, { signal: this.#signal });
      if (args) {
        const picked = this.#resolveChatArg(chats, args);
        if (!picked) {
          await this.#sendText(chatId, `未找到匹配的会话：\`${args}\`。发送 \`/chats\` 查看列表。`, sendTextOpts());
          return;
        }
        await this.#bindChat(threadSession.convKey, botName, picked.id, picked.title, {
          isHomeChat: typeof picked.home === 'boolean' ? picked.home : undefined,
        });
        await this.#sendText(chatId, `✅ 已切换到 **${botName}** 的会话：${picked.title} (\`${picked.id}\`)`, sendTextOpts());
        return;
      }
      const binding = await this.#getEffectiveBinding(threadSession.convKey);
      this.#setPendingMenu(threadSession.convKey, { kind: 'chats', botName, items: chats.slice(0, 10) });
      await this.#sendCard(chatId, orcaChatListCard(botName, chats, binding?.chatId ?? null, 0), sendCardOpts());
      return;
    }

    if (name === 'new') {
      const prev = await this.#getEffectiveBinding(threadSession.convKey);
      const { botName, inheritedManual } = await this.#resolveBotInfo(threadSession.convKey, prev);
      const customTitle = args.trim();
      const title = customTitle || 'Feishu Chat';
      await this.#state.setBinding(threadSession.convKey, {
        botName,
        chatId: null,
        title,
        pendingNewChat: { title, explicitTitle: Boolean(customTitle), requestedAt: Date.now() },
        source: prev?.source === 'manual' || inheritedManual ? 'manual' : 'default',
      });
      await this.#sendText(
        chatId,
        `🆕 已准备在 **${botName}** 上开启全新会话「${customTitle || '新会话'}」。直接发送你的下一条消息即可创建并开始对话。`,
        sendTextOpts(),
      );
      return;
    }

    if (name === 'status') {
      const binding = (await this.#getEffectiveBinding(threadSession.convKey)) ?? {};
      const botName = await this.#resolveDisplayBotName(threadSession.convKey, binding);
      await this.#sendCard(chatId, orcaStatusCard({
        connected: this.#status.ready !== false,
        connectionState: this.#status.feishuLongConnectionState,
        botName,
        chatId: binding.chatId ?? null,
        chatTitle: binding.title ?? null,
        pendingNewChat: Boolean(binding.pendingNewChat),
        presentationMode: this.#presentationMode,
        needsYouSync: this.#needsYouSync,
        groupResponseMode: this.#groupResponseMode,
        groupReplyInThread: this.#groupReplyInThread,
      }), sendCardOpts());
      return;
    }

    if (name === 'watch') {
      await this.#handleWatchCommand({
        args,
        convKey: threadSession.convKey,
        chatId,
        chatType,
        threadId: threadSession.threadId,
        senderOpenId,
        replyTo,
        replyInThread: threadSession.replyInThread,
        threadSession,
      });
      return;
    }

    if (name === 'mode') {
      if (!args) {
        this.#setPendingMenu(threadSession.convKey, {
          kind: 'mode',
          items: [
            FEISHU_STEP_PUSH_MODES.STREAMING_CARD,
            FEISHU_STEP_PUSH_MODES.STEP_PUSH,
            FEISHU_STEP_PUSH_MODES.POST,
            FEISHU_STEP_PUSH_MODES.LIVE_COT,
          ],
        });
        await this.#sendCard(chatId, modePickerCard(this.#presentationMode), sendCardOpts());
        return;
      }
      const next = await this.#changePresentationMode(args);
      await this.#sendText(chatId, `✅ 已切换消息展示模式为：${formatPresentationModeLabel(next)}`, sendTextOpts());
      return;
    }

    if (name === 'stop') {
      await this.#handleStopCommand({
        convKey: threadSession.convKey,
        chatId,
        chatType,
        threadId: threadSession.threadId,
        senderOpenId,
        replyTo,
        replyInThread: threadSession.replyInThread,
        threadSession,
      });
      return;
    }

    if (name === 'cancel') {
      await this.#handleCancelCommand({
        convKey: threadSession.convKey,
        chatId,
        chatType,
        threadId: threadSession.threadId,
        senderOpenId,
        replyTo,
        replyInThread: threadSession.replyInThread,
        threadSession,
      });
      return;
    }

    if (name === 'repair') {
      if (chatType !== 'p2p') {
        await this.#sendText(chatId, '为避免授权链接暴露，请私聊机器人执行 `/repair`。', sendTextOpts());
        return;
      }
      if (typeof this.#repair?.startFromChat === 'function') {
        await this.#repair.startFromChat({ chatId, operatorOpenId: senderOpenId, replyTo, args });
      } else {
        await this.#sendText(chatId, '请在 Orca 侧边栏 Feishu IM 面板中点击「补全权限与回调 (QR)」并扫码确认。', { replyTo });
      }
      return;
    }

    // Explicit fallbacks for DSH-only commands unsupported on Orca Bots
    if (name === 'model' || name === 'models') {
      await this.#sendText(chatId, this.#harness.unsupportedFeatureMessage('model'), sendTextOpts());
      return;
    }
    if (name === 'fork') {
      await this.#sendText(chatId, this.#harness.unsupportedFeatureMessage('fork'), sendTextOpts());
      return;
    }
    if (name === 'compact') {
      await this.#sendText(chatId, this.#harness.unsupportedFeatureMessage('compact'), sendTextOpts());
      return;
    }
    if (name === 'preset' || name === 'presets') {
      await this.#sendText(chatId, this.#harness.unsupportedFeatureMessage('preset'), sendTextOpts());
      return;
    }

    await this.#sendText(chatId, `未知命令 \`/${name}\`。发送 \`/help\` 查看支持的命令列表。`, sendTextOpts());
  }

  async #handleSteerCommand({ convKey, chatId, chatType, threadId, senderOpenId = null, replyTo, replyInThread, text }) {
    const threadSession = this.#createThreadSession({
      convKey, chatId, chatType, threadId, senderOpenId, replyInThread, replyTo,
    });
    const binding = await this.#getEffectiveBinding(threadSession.convKey);
    const activeTurn = this.#activeTurns.get(threadSession.convKey);
    const targetChatId = activeTurn?.chatId ?? binding?.chatId ?? null;
    const convContext = threadSession.convContext;
    if (!text) {
      await this.#sendCard(chatId, steerCard({ hasSession: Boolean(targetChatId) }), {
        replyTo,
        replyInThread: threadSession.replyInThread,
        convContext,
        onReplyThreadId: threadSession.onReplyThreadId,
        trackCardMessageId: threadSession.trackCardMessageId,
      });
      return;
    }
    if (!targetChatId) {
      await this.#sendText(chatId, '当前聊天尚未绑定 Orca Bot 会话，请先发送消息或用 `/chats` 选择会话。', {
        replyTo,
        replyInThread: threadSession.replyInThread,
        onReplyThreadId: threadSession.onReplyThreadId,
      });
      return;
    }
    try {
      await this.#harness.steerActiveTurn(targetChatId, text, { signal: this.#signal });
      await this.#sendText(chatId, `⚡ 已发送转向指令到当前会话：${text}`, {
        replyTo,
        replyInThread: threadSession.replyInThread,
        onReplyThreadId: threadSession.onReplyThreadId,
      });
    } catch (error) {
      await this.#sendText(chatId, `⚠️ 发送转向指令失败：${error?.message || '未知错误'}`, {
        replyTo,
        replyInThread: threadSession.replyInThread,
        onReplyThreadId: threadSession.onReplyThreadId,
      });
    }
  }

  async #handleNumberFallback({ number, convKey, chatId, chatType, threadId, replyInThread, senderOpenId, replyTo }) {
    const menu = this.#pendingMenus.get(convKey);
    if (!menu) return false;
    this.#pendingMenus.delete(convKey);
    if (menu.createdAt && this.#now() - menu.createdAt > PENDING_MENU_TTL_MS) {
      return false;
    }

    if (menu.kind === 'hub') {
      const mapping = { 1: 'bots', 2: 'new', 3: 'chats', 4: 'status', 5: 'mode', 6: 'help' };
      const mapped = mapping[number];
      if (!mapped) return false;
      await this.#handleCommand({
        cmd: { name: mapped, args: '' },
        convKey,
        chatId,
        chatType,
        threadId,
        replyInThread,
        senderOpenId,
        replyTo,
      });
      return true;
    }
    if (menu.kind === 'bots') {
      const picked = menu.items?.[number - 1];
      if (!picked) return false;
      await this.#bindBot(convKey, picked.name, chatId, replyTo, replyInThread);
      return true;
    }
    if (menu.kind === 'chats') {
      const picked = menu.items?.[number - 1];
      if (!picked) return false;
      await this.#bindChat(convKey, menu.botName, picked.id, picked.title, {
        isHomeChat: typeof picked.home === 'boolean' ? picked.home : undefined,
      });
      await this.#sendText(chatId, `✅ 已切换到 **${menu.botName}** 的会话：${picked.title}`, { replyTo, replyInThread });
      return true;
    }
    if (menu.kind === 'mode') {
      const mode = menu.items?.[number - 1];
      if (!mode) return false;
      const next = await this.#changePresentationMode(mode);
      await this.#sendText(chatId, `✅ 已切换展示模式为：${formatPresentationModeLabel(next)}`, { replyTo, replyInThread });
      return true;
    }
    return false;
  }

  #resolveBotArg(bots, arg) {
    if (/^\d+$/.test(arg)) return bots[Number(arg) - 1] ?? null;
    const lower = arg.toLowerCase();
    return bots.find((b) => b.name === arg || b.name.toLowerCase() === lower || b.id === arg) ?? null;
  }

  #resolveChatArg(chats, arg) {
    if (/^\d+$/.test(arg)) return chats[Number(arg) - 1] ?? null;
    const lower = arg.toLowerCase();
    return chats.find((c) => c.id === arg || c.id.startsWith(arg) || c.title.toLowerCase().includes(lower)) ?? null;
  }

  async #bindBot(convKey, botName, chatId, replyTo, replyInThread = false, { onReplyThreadId = null } = {}) {
    const home = await this.#harness.getHomeChat(botName, { signal: this.#signal }).catch(() => null);
    const boundChatId = this.#useHomeChat && home ? home.id : null;
    await this.#state.setBinding(convKey, {
      botName,
      chatId: boundChatId,
      title: this.#useHomeChat && home ? home.title : null,
      isHomeChat: Boolean(this.#useHomeChat && home?.home),
      pendingNewChat: null,
      source: 'manual',
    });
    await this.#retargetWatchIfPresent(convKey, botName, boundChatId, { isHomeChat: Boolean(home?.home) }).catch(() => {});
    const chatNote = this.#useHomeChat && home ? `（已绑定 Home 会话 \`${home.id.slice(0, 8)}…\`）` : '（下条消息将创建独立会话）';
    await this.#sendText(chatId, `✅ 当前聊天已切换到 Orca Bot：**${botName}** ${chatNote}`, {
      replyTo,
      replyInThread,
      onReplyThreadId,
    });
  }

  async #sendMenuCard({ convKey, chatId, convContext, replyTo, replyInThread = false, patchMessageId, threadSession = null }) {
    const binding = (await this.#getEffectiveBinding(convKey)) ?? {};
    const bots = await this.#harness.listBots({ signal: this.#signal }).catch(() => []);
    const currentBot = (await this.#resolveDisplayBotName(convKey, binding)) || bots[0]?.name || null;
    const chats = currentBot
      ? await this.#harness.listBotChats(currentBot, { signal: this.#signal }).catch(() => [])
      : [];
    this.#setPendingMenu(convKey, { kind: 'hub' });
    const card = orcaMenuCard({
      bots,
      currentBot,
      chats,
      currentChatId: binding.chatId ?? null,
      pendingNewChat: binding.pendingNewChat ?? null,
      presentationMode: this.#presentationMode,
      needsYouSync: this.#needsYouSync,
    });
    if (patchMessageId) {
      await this.#patchCard(patchMessageId, card);
    } else {
      await this.#sendCard(chatId, card, {
        replyTo,
        replyInThread: threadSession ? threadSession.replyInThread : replyInThread,
        convContext: convContext ?? { convKey, chatId },
        onReplyThreadId: threadSession?.onReplyThreadId,
        trackCardMessageId: threadSession?.trackCardMessageId,
      });
    }
  }

  // ── Interactive Card Callbacks (`card.action.trigger`) ────────────────

  async onCardAction(event, { skipDedup = false } = {}) {
    try {
      if (this.#signal?.aborted) return undefined;
      if (!this.isAuthorizedCardAction(event)) {
        this.#status.messagesRejected = (this.#status.messagesRejected ?? 0) + 1;
        this.#status.lastRejectedAt = new Date().toISOString();
        this.#emitDiagnostic('warn', 'Rejected unauthorized Feishu card action');
        return { toast: { type: 'error', content: '无权操作此卡片' } };
      }
      if (!skipDedup && this.isDuplicateCardAction(event, { record: true })) {
        return { toast: { type: 'info', content: '已收到，请勿重复点击' } };
      }

      const operatorOpenId = strictCardOperatorOpenId(event);
      const chatId = nonEmpty(event?.context?.open_chat_id) ?? nonEmpty(event?.open_chat_id);
      const messageId = nonEmpty(event?.context?.open_message_id) ?? nonEmpty(event?.open_message_id);
      const value = event?.action?.value && typeof event.action.value === 'object' ? event.action.value : {};
      const action = typeof value?.action === 'string' ? value.action : '';
      const option = typeof event?.action?.option === 'string' ? event.action.option : null;
      const formValue = event?.action?.form_value ?? null;
      if (!action || !chatId) return { toast: { type: 'info', content: '收到，处理中…' } };

      await this.#ensureInteractionsLoaded();

      // 1. Resolve exact conversation context by open_message_id first (in-memory, then persisted)
      const cardCtx = (messageId ? this.#cardContexts.get(messageId) : null)
        ?? (messageId ? await this.#state.getCardContext?.(messageId)?.catch?.(() => null) : null);

      // 2. For Needs-you question actions or stop_turn actions, also allow resolving directly
      let interactionConvKey = null;
      let matchedInteraction = null;
      if (
        action.startsWith('answer:')
        || action.startsWith('answerCustom:')
        || action.startsWith('answerToggle:')
        || action.startsWith('answerSubmitMulti:')
      ) {
        const interactionId = action.split(':')[1];
        matchedInteraction = this.#pendingInteractions.get(interactionId) ?? null;
        interactionConvKey = matchedInteraction?.convKey ?? null;
      } else if (action.startsWith('stop_turn:')) {
        const targetTurnId = action.slice('stop_turn:'.length);
        for (const [k, turn] of this.#activeTurns.entries()) {
          if (turn?.turnId === targetTurnId) {
            interactionConvKey = k;
            break;
          }
        }
      }

      // 3. Fallback to chatId-matched target/group binding (never hijacking group clicks to p2p)
      const resolvedConvKey = cardCtx?.convKey
        ?? interactionConvKey
        ?? (await this.#state.findConvKeyByChatId?.(chatId, operatorOpenId))
        ?? (event?.chat_type === 'p2p' && operatorOpenId ? `p2p:${operatorOpenId}` : null);

      if (!resolvedConvKey) {
        await this.#sendText(chatId, '菜单已过期，请重新发送 `/menu`。').catch(() => {});
        return { toast: { type: 'info', content: '收到，处理中…' } };
      }

      const resolvedChatType = cardCtx?.chatType
        ?? matchedInteraction?.convContext?.chatType
        ?? (resolvedConvKey.startsWith('p2p:') ? 'p2p' : 'group');
      const threadFromConvKey = /:thread:([^:]+)$/u.exec(resolvedConvKey)?.[1] ?? null;
      const resolvedThreadId = nonEmpty(cardCtx?.threadId)
        ?? nonEmpty(matchedInteraction?.convContext?.threadId)
        ?? nonEmpty(threadFromConvKey);
      const replyInThread = Boolean(
        (resolvedThreadId || matchedInteraction?.replyInThread)
        && resolvedChatType !== 'p2p',
      );
      const cardReplyTo = replyInThread ? (messageId ?? undefined) : undefined;
      const convContext = {
        convKey: resolvedConvKey,
        chatId,
        chatType: resolvedChatType,
        threadId: resolvedThreadId,
      };

      await this.#trackInFlight(async () => {
        try {
          if (action.startsWith('answer:')) {
            const parts = action.split(':');
            const interactionId = parts[1];
            const qIndex = Number(parts[2]);
            const chosenLabel = parts.slice(3).join(':');
            await this.#submitInteractionAnswer({
              interactionId,
              questionIndex: qIndex,
              answerText: chosenLabel,
              chatId,
              replyTo: cardReplyTo,
              replyInThread,
            });
            return;
          }

          if (action.startsWith('answerToggle:')) {
            const parts = action.split(':');
            const interactionId = parts[1];
            const qIndex = Number(parts[2]);
            const optIndex = Number(parts[3]);
            await this.#toggleInteractionOption({
              interactionId,
              questionIndex: qIndex,
              optionIndex: optIndex,
              chatId,
              replyTo: cardReplyTo,
              replyInThread,
            });
            return;
          }

          if (action.startsWith('answerSubmitMulti:')) {
            const parts = action.split(':');
            const interactionId = parts[1];
            const qIndex = Number(parts[2]);
            await this.#submitMultiSelectAnswer({
              interactionId,
              questionIndex: qIndex,
              chatId,
              replyTo: cardReplyTo,
              replyInThread,
            });
            return;
          }

          if (action.startsWith('stop_turn:')) {
            const targetTurnId = action.slice('stop_turn:'.length);
            await this.#handleStopCommand({
              convKey: resolvedConvKey,
              turnId: targetTurnId,
              chatId,
              chatType: resolvedChatType,
              threadId: resolvedThreadId,
              replyTo: cardReplyTo,
              replyInThread,
              fromCard: true,
            });
            return;
          }

          if (action.startsWith('answerCustom:')) {
            const [, interactionId, qIndexRaw] = action.split(':');
            const nowMs = this.#now();
            this.#prunePendingInteractions(nowMs);
            const targetInteraction = this.#pendingInteractions.get(interactionId);
            if (!this.#isInteractionValid(targetInteraction, nowMs)) {
              await this.#sendText(chatId, '该确认请求已处理完成或已过期。', { replyTo: cardReplyTo, replyInThread });
              return;
            }
            const entry = this.#setPendingCustomAnswer(resolvedConvKey, {
              interactionId,
              questionIndex: Number(qIndexRaw),
              createdAt: nowMs,
              expiresAt: nowMs + this.#pendingCustomAnswerTtlMs,
            });
            await this.#state.savePendingCustomAnswer?.(resolvedConvKey, entry, { now: nowMs })?.catch?.(() => {});
            await this.#sendText(chatId, '✏️ 请直接回复你的自定义答案文本（10 分钟内有效，发送 `/cancel` 可取消），我会立即提交给 Orca Bot。', { replyTo: cardReplyTo, replyInThread });
            return;
          }

          if (action === 'back_to_menu') {
            await this.#sendMenuCard({ convKey: resolvedConvKey, chatId, convContext, replyTo: cardReplyTo, replyInThread, patchMessageId: messageId });
            return;
          }

          if (action === 'bots') {
            const bots = await this.#harness.listBots({ signal: this.#signal });
            const currentBot = await this.#resolveDisplayBotName(resolvedConvKey);
            this.#setPendingMenu(resolvedConvKey, { kind: 'bots', items: bots.slice(0, 10) });
            await this.#patchOrSend(chatId, messageId, orcaBotListCard(bots, currentBot), { convContext, replyTo: cardReplyTo, replyInThread });
            return;
          }

          if (action === 'bot_pick' && option) {
            await this.#bindBot(resolvedConvKey, option, chatId, cardReplyTo, replyInThread);
            return;
          }

          if (action.startsWith('use_bot:')) {
            const botName = action.slice('use_bot:'.length);
            await this.#bindBot(resolvedConvKey, botName, chatId, cardReplyTo, replyInThread);
            return;
          }

          if (action === 'chats' || action.startsWith('chats:')) {
            const page = action.includes(':') ? Number(action.split(':')[1]) || 0 : 0;
            const botName = await this.#resolveBotName(resolvedConvKey);
            const chats = await this.#harness.listBotChats(botName, { signal: this.#signal });
            const binding = await this.#getEffectiveBinding(resolvedConvKey);
            this.#setPendingMenu(resolvedConvKey, { kind: 'chats', botName, items: chats.slice(page * 10, page * 10 + 10) });
            await this.#patchOrSend(chatId, messageId, orcaChatListCard(botName, chats, binding?.chatId ?? null, page), { convContext, replyTo: cardReplyTo, replyInThread });
            return;
          }

          if ((action === 'chat_pick' && option) || action.startsWith('use_chat:')) {
            const pickedChatId = action === 'chat_pick' ? option : action.slice('use_chat:'.length);
            const botName = await this.#resolveBotName(resolvedConvKey);
            const chats = await this.#harness.listBotChats(botName, { signal: this.#signal }).catch(() => []);
            const found = chats.find((c) => c.id === pickedChatId);
            await this.#bindChat(resolvedConvKey, botName, pickedChatId, found?.title || pickedChatId, {
              isHomeChat: found && typeof found.home === 'boolean' ? found.home : undefined,
            });
            await this.#sendText(chatId, `✅ 已切换到 **${botName}** 的会话：${found?.title || pickedChatId}`, { replyTo: cardReplyTo, replyInThread });
            return;
          }

          if (action === 'new') {
            await this.#handleCommand({
              cmd: { name: 'new', args: '' },
              convKey: resolvedConvKey,
              chatId,
              chatType: resolvedChatType,
              threadId: resolvedThreadId,
              replyTo: cardReplyTo,
              replyInThread,
              senderOpenId: operatorOpenId,
            });
            return;
          }

          if (action === 'mode_menu') {
            await this.#patchOrSend(chatId, messageId, modePickerCard(this.#presentationMode), { convContext, replyTo: cardReplyTo, replyInThread });
            return;
          }

          if (action.startsWith('set_mode:')) {
            const mode = await this.#changePresentationMode(action.slice('set_mode:'.length));
            await this.#patchOrSend(chatId, messageId, modePickerCard(mode), { convContext, replyTo: cardReplyTo, replyInThread });
            await this.#sendText(chatId, `✅ 已切换展示模式为：${formatPresentationModeLabel(mode)}`, { replyTo: cardReplyTo, replyInThread });
            return;
          }

          if (action === 'status') {
            const binding = (await this.#getEffectiveBinding(resolvedConvKey)) ?? {};
            const botName = await this.#resolveDisplayBotName(resolvedConvKey, binding);
            await this.#patchOrSend(chatId, messageId, orcaStatusCard({
              connected: this.#status.ready !== false,
              connectionState: this.#status.feishuLongConnectionState,
              botName,
              chatId: binding.chatId ?? null,
              chatTitle: binding.title ?? null,
              pendingNewChat: Boolean(binding.pendingNewChat),
              presentationMode: this.#presentationMode,
              needsYouSync: this.#needsYouSync,
              groupResponseMode: this.#groupResponseMode,
              groupReplyInThread: this.#groupReplyInThread,
            }), { convContext, replyTo: cardReplyTo, replyInThread });
            return;
          }

          if (action === 'help') {
            await this.#patchOrSend(chatId, messageId, orcaHelpCard(), { convContext, replyTo: cardReplyTo, replyInThread });
            return;
          }

          if (action === 'steer') {
            if (value.source === 'quick') {
              if (option === STEER_CUSTOM_SENTINEL) {
                await this.#patchOrSend(chatId, messageId, customSteerCard(), { convContext, replyTo: cardReplyTo, replyInThread });
                return;
              }
              if (option) {
                await this.#handleSteerCommand({
                  convKey: resolvedConvKey,
                  chatId,
                  chatType: resolvedChatType,
                  threadId: resolvedThreadId,
                  senderOpenId: operatorOpenId,
                  replyTo: cardReplyTo,
                  replyInThread,
                  text: option,
                });
              }
              return;
            }
            if (value.source === 'form') {
              const steerText = nonEmpty(formValue?.steer_text);
              if (steerText) {
                await this.#handleSteerCommand({
                  convKey: resolvedConvKey,
                  chatId,
                  chatType: resolvedChatType,
                  threadId: resolvedThreadId,
                  senderOpenId: operatorOpenId,
                  replyTo: cardReplyTo,
                  replyInThread,
                  text: steerText,
                });
              }
            }
          }
        } catch (error) {
          this.#emitDiagnostic('error', `Card action ${action} failed: ${error?.message}`);
        }
      });
      return { toast: { type: 'info', content: '收到，处理中…' } };
    } catch (error) {
      if (this.#signal?.aborted || error?.name === 'AbortError') return undefined;
      this.#logger?.error?.('[orca-feishu-im] card action error:', error);
      this.#emitDiagnostic('error', `Card action error: ${error?.message || String(error)}`);
      return { toast: { type: 'error', content: '操作处理失败，请稍后重试' } };
    }
  }

  // ── Low-Level Feishu Send / Patch Helpers ──────────────────────────────

  async #sendText(chatId, text, { replyTo, replyInThread = false, onReplyThreadId = null } = {}) {
    const chunks = splitText(String(text ?? ''), 8000);
    let lastId = null;
    let effectiveReplyInThread = Boolean(replyInThread);
    for (const chunk of chunks) {
      const sendChunk = async (body, inThread) => {
        const content = JSON.stringify({ text: body });
        const res = replyTo
          ? await this.#client.im.v1.message.reply({
              path: { message_id: replyTo },
              data: {
                msg_type: 'text',
                content,
                ...(inThread ? { reply_in_thread: true } : {}),
              },
            })
          : await this.#client.im.v1.message.create({
              params: { receive_id_type: 'chat_id' },
              data: { receive_id: chatId, msg_type: 'text', content },
            });
        if (res?.code && res.code !== 0) {
          throw Object.assign(new Error(`Feishu text send failed: ${res.msg || res.code}`), { response: { data: res } });
        }
        return res;
      };

      let res;
      let currentBody = chunk;
      let retriedEmail = false;
      let retriedWithoutThread = false;
      while (true) {
        try {
          res = await sendChunk(currentBody, effectiveReplyInThread);
          break;
        } catch (error) {
          if (replyTo && effectiveReplyInThread && !retriedWithoutThread && isReplyInThreadUnsupportedError(error)) {
            retriedWithoutThread = true;
            effectiveReplyInThread = false;
            continue;
          }
          if (!retriedEmail && isEmailAuditError(error)) {
            const masked = maskEmailsForFeishu(currentBody);
            if (masked !== currentBody) {
              retriedEmail = true;
              currentBody = masked;
              continue;
            }
          }
          throw error;
        }
      }
      const messageId = res?.data?.message_id ?? null;
      lastId = messageId ?? lastId;
      if (replyTo && typeof onReplyThreadId === 'function') {
        if (retriedWithoutThread) {
          await onReplyThreadId(null, { messageId, fallbackNonThread: true });
        } else if (effectiveReplyInThread) {
          await onReplyThreadId(nonEmpty(res?.data?.thread_id), { messageId, fallbackNonThread: false });
        }
      }
    }
    return lastId;
  }

  async #sendMarkdownCards(chatId, markdownText, {
    replyTo,
    replyInThread = false,
    title = null,
    convContext = null,
    onReplyThreadId = null,
    trackCardMessageId = null,
  } = {}) {
    const buildCard = (chunk) => JSON.stringify({
      schema: '2.0',
      ...(title ? { header: { title: { tag: 'plain_text', content: String(title) }, template: 'blue' } } : {}),
      body: { elements: [{ tag: 'markdown', content: chunk }] },
    });
    const measureCard = (chunk) => Buffer.byteLength(buildCard(chunk), 'utf8');
    const formattedMarkdown = formatFeishuCardMarkdown(String(markdownText ?? ''));
    const tableParts = splitMarkdownByTableLimit(formattedMarkdown, STEP_STREAM_CARD_MAX_TABLES);
    const messageIds = [];
    let effectiveReplyInThread = Boolean(replyInThread);
    const handleReplyThreadId = async (tid, meta = {}) => {
      if (meta?.fallbackNonThread === true) {
        effectiveReplyInThread = false;
      }
      if (typeof onReplyThreadId === 'function') {
        await onReplyThreadId(tid, meta);
      }
    };
    for (const part of tableParts) {
      const safePart = degradeExcessMarkdownTables(part, FEISHU_CARD_TABLE_LIMIT);
      const chunks = splitMarkdownByJsonBytes(safePart, FEISHU_CARD_MAX_BYTES, measureCard);
      for (const chunk of chunks) {
        const card = buildCard(chunk);
        const msgId = await this.#sendCard(chatId, card, {
          replyTo,
          replyInThread: effectiveReplyInThread,
          convContext,
          onReplyThreadId: handleReplyThreadId,
          trackCardMessageId,
        });
        if (msgId) messageIds.push(msgId);
      }
    }
    return messageIds;
  }

  async #sendCard(chatId, cardJson, {
    replyTo,
    replyInThread = false,
    convContext = null,
    onReplyThreadId = null,
    trackCardMessageId = null,
  } = {}) {
    let effectiveReplyInThread = Boolean(replyInThread);
    const sendRaw = async (payload, inThread) => {
      const res = replyTo
        ? await this.#client.im.v1.message.reply({
            path: { message_id: replyTo },
            data: {
              msg_type: 'interactive',
              content: payload,
              ...(inThread ? { reply_in_thread: true } : {}),
            },
          })
        : await this.#client.im.v1.message.create({
            params: { receive_id_type: 'chat_id' },
            data: { receive_id: chatId, msg_type: 'interactive', content: payload },
          });
      if (res?.code && res.code !== 0) {
        throw Object.assign(new Error(`Feishu card send failed: ${res.msg || res.code}`), { response: { data: res } });
      }
      return res;
    };

    let res;
    let currentPayload = cardJson;
    let retriedTable = false;
    let retriedEmail = false;
    let retriedWithoutThread = false;
    while (true) {
      try {
        res = await sendRaw(currentPayload, effectiveReplyInThread);
        break;
      } catch (error) {
        if (replyTo && effectiveReplyInThread && !retriedWithoutThread && isReplyInThreadUnsupportedError(error)) {
          retriedWithoutThread = true;
          effectiveReplyInThread = false;
          continue;
        }
        if (!retriedTable && isCardTableLimitError(error)) {
          const degraded = degradeAllTablesInCardJson(currentPayload);
          if (degraded !== currentPayload) {
            retriedTable = true;
            currentPayload = degraded;
            continue;
          }
        }
        if (!retriedEmail && isEmailAuditError(error)) {
          const masked = maskEmailsForFeishu(currentPayload);
          if (masked !== currentPayload) {
            retriedEmail = true;
            currentPayload = masked;
            continue;
          }
        }
        throw error;
      }
    }

    const messageId = res?.data?.message_id ?? null;
    if (replyTo && typeof onReplyThreadId === 'function') {
      if (retriedWithoutThread) {
        await onReplyThreadId(null, { messageId, fallbackNonThread: true });
      } else if (effectiveReplyInThread) {
        await onReplyThreadId(nonEmpty(res?.data?.thread_id), { messageId, fallbackNonThread: false });
      }
    }
    if (messageId) {
      trackCardMessageId?.(messageId);
      if (convContext?.convKey) {
        await this.#rememberCardContext(messageId, convContext);
      }
    }
    return messageId;
  }

  async #patchCard(messageId, cardJson) {
    if (!messageId) return;
    const patchRaw = async (payload) => {
      const res = await this.#client.im.v1.message.patch({
        path: { message_id: messageId },
        data: { content: payload },
      });
      if (res?.code && res.code !== 0) {
        throw Object.assign(new Error(`Feishu card patch failed: ${res.msg || res.code}`), { response: { data: res } });
      }
      return res;
    };

    let currentPayload = cardJson;
    let retriedTable = false;
    let retriedEmail = false;
    while (true) {
      try {
        await patchRaw(currentPayload);
        return;
      } catch (error) {
        if (!retriedTable && isCardTableLimitError(error)) {
          const degraded = degradeAllTablesInCardJson(currentPayload);
          if (degraded !== currentPayload) {
            retriedTable = true;
            currentPayload = degraded;
            continue;
          }
        }
        if (!retriedEmail && isEmailAuditError(error)) {
          const masked = maskEmailsForFeishu(currentPayload);
          if (masked !== currentPayload) {
            retriedEmail = true;
            currentPayload = masked;
            continue;
          }
        }
        throw error;
      }
    }
  }

  async #patchOrSend(chatId, messageId, cardJson, { convContext = null, replyTo, replyInThread = false } = {}) {
    if (messageId) {
      try {
        await this.#patchCard(messageId, cardJson);
        if (convContext?.convKey) {
          await this.#rememberCardContext(messageId, convContext);
        }
        return messageId;
      } catch {
        // Fallback to sending a fresh card if patching fails (e.g. message too old)
      }
    }
    return this.#sendCard(chatId, cardJson, { convContext, replyTo, replyInThread });
  }
}

export default OrcaFeishuBridge;
