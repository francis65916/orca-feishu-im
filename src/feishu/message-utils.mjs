import { addAbortSignal, Readable } from 'node:stream';
import {
  extractFeishuMergeForwardAttachments,
  formatFeishuMergeForward,
} from './merge-forward.mjs';
import { downloadFeishuResourceRanges } from './resource-download.mjs';
import { imageDownloadLimitMessage } from '../shared/image-prompt.mjs';
import { ImagePromptError } from '../shared/image-prompt.mjs';
import { t } from '../shared/i18n.mjs';

const FEISHU_MISSING_MESSAGE_SCOPE_CODE = 99991672;
const FEISHU_RESOURCE_SIZE_LIMIT_CODE = 234037;
const MESSAGE_LOOKUP_CODES = [FEISHU_MISSING_MESSAGE_SCOPE_CODE, 230027, 230050, 230110];
const DEFAULT_PROVIDER_CODES = [FEISHU_MISSING_MESSAGE_SCOPE_CODE, FEISHU_RESOURCE_SIZE_LIMIT_CODE];
const FEISHU_CARD_MESSAGE_CONTENT_TYPE = 'raw_card_content';
const FEISHU_ERROR_BODY_LIMIT = 64 * 1024;
const FEISHU_ERROR_BODY_TIMEOUT_MS = 1_000;
const FEISHU_CARD_TEXT_MAX_DEPTH = 12;
const FEISHU_CARD_TEXT_MAX_NODES = 1_000;
const FEISHU_CARD_UNAVAILABLE_TEXTS = new Set([
  '请升级至最新版本客户端，以查看内容',
]);
const FEISHU_IMAGE_PERMISSION_MESSAGE =
  '飞书机器人缺少图片读取权限 im:message:readonly（飞书显示为“获取单聊、群组消息”）。请私聊机器人执行 /repair 命令，或者在「IM机器人」设置页点击“补全权限”按钮并扫码。按飞书提示发布新版本、完成必要审批后，再重新发送图片。';

/**
 * Managed-topic key: one per Feishu topic the bot auto-rooted at a message.
 * `scope` is the conversation the topic belongs to (`group:<chat_id>` for a
 * group, `p2p:<open_id>` for a direct chat).
 */
export function managedTopicKey(scope, rootMessageId) {
  if (!scope) throw new Error('Feishu managed-topic key needs a conversation scope');
  if (!rootMessageId) throw new Error('Feishu managed-topic key needs a root message id');
  return `${scope}:managed:${rootMessageId}`;
}

/** Root message id encoded in a managed-topic key, or null for any other key. */
export function managedTopicRoot(key) {
  if (typeof key !== 'string') return null;
  const marker = ':managed:';
  const at = key.lastIndexOf(marker);
  if (at <= 0) return null;
  return key.slice(at + marker.length) || null;
}

/** Canonical group thread conversation key (`group:<chat_id>:thread:<thread_id>`). */
export function groupThreadKey(chatId, threadId) {
  const cleanChatId = nonEmptyString(chatId);
  const cleanThreadId = nonEmptyString(threadId);
  if (!cleanChatId) throw new Error('Feishu group thread key needs a chat id');
  if (!cleanThreadId) throw new Error('Feishu group thread key needs a thread id');
  return `group:${cleanChatId}:thread:${cleanThreadId}`;
}

/** Provisional top-level group root key (`group:<chat_id>:root:<root_or_message_id>`). */
export function provisionalGroupRootKey(chatId, rootOrMessageId) {
  const cleanChatId = nonEmptyString(chatId);
  const cleanRootId = nonEmptyString(rootOrMessageId);
  if (!cleanChatId) throw new Error('Feishu provisional group root key needs a chat id');
  if (!cleanRootId) throw new Error('Feishu provisional group root key needs a root message id');
  return `group:${cleanChatId}:root:${cleanRootId}`;
}

/** Whether a key is a provisional top-level group root key awaiting `thread_id` backfill. */
export function isProvisionalRootKey(key) {
  return typeof key === 'string' && key.startsWith('group:') && key.includes(':root:');
}

/**
 * Parent group scope (`group:<chat_id>`) for a group thread/root sub-key,
 * or null if the key is already a top-level scope (`group:<chat_id>` / `p2p:...`).
 */
export function groupScopeFromConvKey(key) {
  if (typeof key !== 'string' || !key.startsWith('group:')) return null;
  const match = /^group:([^:]+):(?:thread|root|managed):/u.exec(key);
  return match ? `group:${match[1]}` : null;
}

/**
 * Whether a key denotes a topic-isolated conversation: either a thread the
 * platform created (a topic group, a topic the reader opened, or the topic the
 * bot's own reply opened), a provisional group root, or a managed topic.
 */
export function isTopicKey(key) {
  return typeof key === 'string'
    && (key.startsWith('group:') || key.startsWith('p2p:'))
    && (key.includes(':thread:') || key.includes(':managed:') || key.includes(':root:'));
}

/**
 * The conversation a message belongs to, without the topic dimension: the
 * stable identity a managed-topic key is built on. Group events are identified
 * by chat id; a direct chat is identified by its peer.
 */
export function conversationScope(event) {
  const chatType = event?.message?.chat_type;
  if (chatType === 'p2p') {
    const senderId = event?.sender?.sender_id?.open_id || event?.sender?.sender_id?.user_id;
    if (!senderId) throw new Error('Feishu p2p event has no sender id');
    return `p2p:${senderId}`;
  }
  const chatId = event?.message?.chat_id;
  if (!chatId) throw new Error('Feishu group event has no chat id');
  return `group:${chatId}`;
}

export function conversationKey(event, { chatMode = null, replyInThread = false } = {}) {
  const scope = conversationScope(event);
  // Topic groups & auto-thread regular groups: every thread has its own
  // isolated session key (`group:<chat_id>:thread:<thread_id>`). When a
  // top-level regular group message will auto-open a thread (`replyInThread: true`
  // without an existing `thread_id`), isolate it under a provisional root key
  // (`group:<chat_id>:root:<root_id|message_id>`) until `im.v1.message.reply`
  // returns the canonical `thread_id`.
  //
  // Direct chats deliberately keep one key per peer: their thread_id must not
  // split the session, or an answer typed inside a thread would no longer reach
  // the question the bot asked in the main window.
  if (event?.message?.chat_type !== 'p2p') {
    const threadId = event?.message?.thread_id;
    if (typeof threadId === 'string' && threadId.trim()) {
      return `${scope}:thread:${threadId.trim()}`;
    }
    // Topic-group root_id fallback ONLY when chat_mode === 'topic' so normal
    // group quote replies in non-thread mode keep `group:<chat_id>`.
    if (chatMode === 'topic') {
      const rootId = event?.message?.root_id;
      if (typeof rootId === 'string' && rootId.trim()) {
        return `${scope}:thread:${rootId.trim()}`;
      }
    }
    if (replyInThread === true) {
      const rootKey = nonEmptyString(event?.message?.root_id) ?? nonEmptyString(event?.message?.message_id);
      if (rootKey) {
        return `${scope}:root:${rootKey}`;
      }
    }
  }
  return scope;
}

function parsedMessageContent(event) {
  const value = event?.message?.content;
  if (value && typeof value === 'object') return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function mentionMatchesBot(mention, botOpenId) {
  if (!botOpenId || !mention || typeof mention !== 'object') return false;
  return mention.id?.open_id === botOpenId
    || mention.id?.user_id === botOpenId
    || mention.open_id === botOpenId;
}

function formatReadableMention(mention) {
  const rawName = nonEmptyString(mention?.name);
  if (rawName) {
    return rawName.startsWith('@') ? rawName : `@${rawName}`;
  }
  if (mention?.key === '@_all' || mention?.id?.open_id === 'all' || mention?.open_id === 'all') {
    return '@all';
  }
  const fallbackId = nonEmptyString(mention?.id?.open_id) ?? nonEmptyString(mention?.open_id);
  return fallbackId ? `@${fallbackId}` : null;
}

/**
 * Strip ONLY the bot's own `@mention` placeholder (when `botOpenId` is known)
 * and replace all other non-bot mentions (`@_user_N`) with readable `@Name`
 * in a single longest-key-first pass (preventing `@_user_1` vs `@_user_10`
 * prefix collisions, chained re-replacement, and `$&`/`$$` expansion).
 */
export function withoutMentions(text, eventOrMentions, botOpenId = null) {
  const result = typeof text === 'string' ? text : '';
  const mentions = Array.isArray(eventOrMentions)
    ? eventOrMentions
    : (Array.isArray(eventOrMentions?.message?.mentions) ? eventOrMentions.message.mentions : []);
  if (!result || mentions.length === 0) return result.trim();
  const normalizedBotOpenId = nonEmptyString(botOpenId);

  const actionsByKey = new Map();
  for (const mention of mentions) {
    const key = typeof mention?.key === 'string' && mention.key ? mention.key : null;
    if (!key || !result.includes(key)) continue;

    let action = null;
    if (normalizedBotOpenId) {
      if (mentionMatchesBot(mention, normalizedBotOpenId)) {
        action = { kind: 'strip' };
      } else {
        const display = formatReadableMention(mention);
        if (display) action = { kind: 'replace', display };
      }
    } else {
      const display = nonEmptyString(mention?.name) ? formatReadableMention(mention) : null;
      action = display ? { kind: 'replace', display } : { kind: 'strip' };
    }

    if (!action) continue;
    const prev = actionsByKey.get(key);
    if (!prev || (action.kind === 'strip' && prev.kind !== 'strip')) {
      actionsByKey.set(key, action);
    }
  }

  if (actionsByKey.size === 0) return result.trim();

  const sortedKeys = [...actionsByKey.keys()].sort((a, b) => b.length - a.length);
  const re = new RegExp(`([ \\t]*)(${sortedKeys.map(escapeRegExp).join('|')})([ \\t]*)`, 'gu');

  let out = '';
  let lastIndex = 0;
  let match;
  while ((match = re.exec(result)) !== null) {
    out += result.slice(lastIndex, match.index);
    const lead = match[1];
    const key = match[2];
    const trail = match[3];
    const action = actionsByKey.get(key);

    if (action?.kind === 'replace') {
      out += lead + action.display + trail;
    } else {
      const prevChar = out.length > 0 ? out[out.length - 1] : '';
      const nextChar = re.lastIndex < result.length ? result[re.lastIndex] : '';
      if (
        prevChar
        && prevChar !== '\n'
        && prevChar !== ' '
        && prevChar !== '\t'
        && nextChar
        && nextChar !== '\n'
        && (lead || trail)
      ) {
        out += ' ';
      }
    }
    lastIndex = re.lastIndex;
  }
  out += result.slice(lastIndex);
  return out.trim();
}

export function extractText(event, { botOpenId = null } = {}) {
  if (event?.message?.message_type !== 'text') return null;
  const parsed = parsedMessageContent(event);
  return parsed ? withoutMentions(parsed.text, event, botOpenId) : null;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function objectRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function jsonRecord(value) {
  if (objectRecord(value)) return value;
  if (typeof value !== 'string') return null;
  try {
    return objectRecord(JSON.parse(value));
  } catch {
    return null;
  }
}

function interactiveCardRoot(parsed) {
  const root = objectRecord(parsed);
  if (!root) return null;
  // raw_card_content wraps CardKit entities in json_card / card / user_dsl.
  // Keep direct Card 1.0/2.0 payloads readable as well for historical messages.
  return jsonRecord(root.json_card)
    ?? jsonRecord(root.card)
    ?? jsonRecord(root.user_dsl)
    ?? jsonRecord(root.body?.user_dsl)
    ?? root;
}

function cardProperty(value) {
  const record = objectRecord(value);
  return objectRecord(record?.property) ?? record;
}

function cardTextContent(property) {
  const i18n = objectRecord(property?.i18nContent);
  const content = nonEmptyString(i18n?.zh_cn)
    ?? nonEmptyString(i18n?.en_us)
    ?? nonEmptyString(i18n?.ja_jp)
    ?? nonEmptyString(property?.content)
    ?? nonEmptyString(property?.text);
  return content && !FEISHU_CARD_UNAVAILABLE_TEXTS.has(content) ? content : null;
}

function cardElementText(
  element,
  { depth = 0, inline = false, budget = { remaining: FEISHU_CARD_TEXT_MAX_NODES } } = {},
) {
  if (depth > FEISHU_CARD_TEXT_MAX_DEPTH || budget.remaining <= 0) return '';
  budget.remaining -= 1;
  if (Array.isArray(element)) {
    return element
      .map((part) => cardElementText(part, {
        depth: depth + 1,
        inline: Array.isArray(part),
        budget,
      }))
      .filter(Boolean)
      .join(inline ? ' ' : '\n');
  }
  const value = objectRecord(element);
  if (!value) return '';
  const property = cardProperty(value);
  if (!property) return '';
  const tag = String(value.tag ?? '').toLowerCase();

  if (
    tag === 'markdown'
    || tag === 'markdown_v1'
    || tag === 'lark_md'
    || tag === 'plain_text'
    || tag === 'text'
  ) {
    const content = cardTextContent(property);
    if (content) return content;
    const nested = cardElementText(property.elements, {
      depth: depth + 1,
      inline: true,
      budget,
    });
    if (nested || tag !== 'markdown_v1') return nested;
    return cardElementText(value.fallback ?? property.fallback, {
      depth: depth + 1,
      inline: true,
      budget,
    });
  }
  if (tag === 'a' || tag === 'link' || tag === 'button') {
    if (typeof property.text === 'string') return nonEmptyString(property.text) ?? '';
    return cardElementText(property.text, { depth: depth + 1, inline: true, budget });
  }
  if (tag === 'div') {
    return [
      cardElementText(property.text, { depth: depth + 1, budget }),
      cardElementText(property.fields, { depth: depth + 1, budget }),
    ].filter(Boolean).join('\n');
  }

  // Traverse visible layout containers only. Deliberately ignore callback
  // values, form state, URLs, ids, template variables and other hidden data.
  return ['elements', 'columns', 'fields', 'children', 'actions']
    .map((key) => cardElementText(property[key], { depth: depth + 1, budget }))
    .filter(Boolean)
    .join('\n');
}

function interactiveCardText(parsed) {
  const card = interactiveCardRoot(parsed);
  if (!card) return '';
  const budget = { remaining: FEISHU_CARD_TEXT_MAX_NODES };
  const header = cardProperty(card.header);
  const title = [
    cardElementText(header?.title, { inline: true, budget }),
    cardElementText(header?.subtitle, { inline: true, budget }),
  ].filter(Boolean).join('\n') || nonEmptyString(card.title) || '';
  const body = cardProperty(card.body);
  const elements = Array.isArray(body?.elements)
    ? body.elements
    : Array.isArray(card.elements)
      ? card.elements
      : null;
  const content = cardElementText(elements, { budget });
  return [title, content].filter(Boolean).join('\n');
}

function unwrapPostPayload(parsed) {
  const root = objectRecord(parsed);
  if (!root) return null;
  if (Array.isArray(root.content) || Array.isArray(root.content_v2) || typeof root.title === 'string') {
    return root;
  }
  for (const locale of ['zh_cn', 'en_us', 'ja_jp']) {
    const candidate = objectRecord(root[locale]);
    if (candidate && (Array.isArray(candidate.content) || Array.isArray(candidate.content_v2) || typeof candidate.title === 'string')) {
      return candidate;
    }
  }
  for (const value of Object.values(root)) {
    const candidate = objectRecord(value);
    if (candidate && (Array.isArray(candidate.content) || Array.isArray(candidate.content_v2) || typeof candidate.title === 'string')) {
      return candidate;
    }
  }
  return null;
}

function safeCodeFence(codeText, language = '') {
  const code = typeof codeText === 'string' ? codeText : '';
  const lang = nonEmptyString(language) ?? '';
  const runs = [...code.matchAll(/`+/gu)].map((m) => m[0].length);
  const fenceLen = Math.max(3, (runs.length > 0 ? Math.max(...runs) : 0) + 1);
  const fence = '`'.repeat(fenceLen);
  return `${fence}${lang}\n${code}\n${fence}`;
}

export function postContent(event, parsed = parsedMessageContent(event), { botOpenId = null } = {}) {
  if (event?.message?.message_type !== 'post') return null;
  const post = unwrapPostPayload(parsed);
  if (!post) return null;

  const normalizedBotOpenId = nonEmptyString(botOpenId);
  const lines = [];
  const title = nonEmptyString(withoutMentions(post.title, event, normalizedBotOpenId));
  if (title) lines.push(title);

  const imageKeys = [];
  const imageKeySet = new Set();
  const addImageKey = (key) => {
    const clean = nonEmptyString(key);
    if (clean && !imageKeySet.has(clean)) {
      imageKeySet.add(clean);
      imageKeys.push(clean);
    }
  };
  const mediaItems = [];

  const paragraphs = Array.isArray(post.content)
    ? post.content
    : (Array.isArray(post.content_v2) ? post.content_v2 : []);

  for (const rawParagraph of paragraphs) {
    const elements = Array.isArray(rawParagraph)
      ? rawParagraph
      : (objectRecord(rawParagraph) && Array.isArray(rawParagraph.elements)
        ? rawParagraph.elements
        : (objectRecord(rawParagraph) ? [rawParagraph] : null));
    if (!elements) continue;

    let visibleText = '';
    const flushVisible = () => {
      const line = nonEmptyString(withoutMentions(visibleText, event, normalizedBotOpenId));
      visibleText = '';
      if (line) lines.push(line);
    };

    for (const element of elements) {
      if (!objectRecord(element)) continue;
      const tag = String(element.tag ?? '').toLowerCase();
      if (tag === 'img' || tag === 'image') {
        addImageKey(element.image_key);
      } else if (tag === 'media') {
        const fileKey = nonEmptyString(element.file_key);
        const thumbKey = nonEmptyString(element.image_key);
        const fileName = nonEmptyString(element.file_name);
        const rawDuration = Number(element.duration);
        const durationMs = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : null;
        if (fileKey || thumbKey) {
          mediaItems.push({
            file_key: fileKey,
            image_key: thumbKey,
            file_name: fileName,
            duration: durationMs,
          });
          if (!fileKey && thumbKey) {
            addImageKey(thumbKey);
          }
        }
      } else if (tag === 'text') {
        if (typeof element.text === 'string') visibleText += element.text;
      } else if (tag === 'a' || tag === 'link') {
        const label = typeof element.text === 'string' ? element.text : '';
        const href = nonEmptyString(element.href);
        if (href && label.trim() && href !== label.trim()) {
          visibleText += `[${label}](${href})`;
        } else if (label) {
          visibleText += label;
        } else if (href) {
          visibleText += href;
        }
      } else if (tag === 'at') {
        const atUserId = nonEmptyString(element.user_id);
        const atOpenId = nonEmptyString(element.open_id);
        if (normalizedBotOpenId && (atUserId === normalizedBotOpenId || atOpenId === normalizedBotOpenId)) {
          // Strip bot's own @mention inside post
          continue;
        }
        const rawName = nonEmptyString(element.user_name) ?? nonEmptyString(element.name) ?? atUserId ?? atOpenId;
        if (rawName) {
          const display = rawName.startsWith('@') ? rawName : `@${rawName}`;
          const needsSpace = visibleText.length > 0 && !/\s$/u.test(visibleText);
          visibleText += `${needsSpace ? ' ' : ''}${display}`;
        }
      } else if (tag === 'code_block') {
        flushVisible();
        lines.push(safeCodeFence(element.text ?? element.content ?? '', element.language));
      } else if (tag === 'md') {
        const mdText = typeof element.text === 'string'
          ? element.text
          : (typeof element.content === 'string' ? element.content : '');
        if (mdText) {
          for (const match of mdText.matchAll(/!\[[^\]]*\]\((img_[A-Za-z0-9_-]+)\)/gu)) {
            addImageKey(match[1]);
          }
          flushVisible();
          const cleanedMd = nonEmptyString(withoutMentions(mdText, event, normalizedBotOpenId));
          if (cleanedMd) lines.push(cleanedMd);
        }
      } else if (tag === 'emotion') {
        const emojiTag = nonEmptyString(element.emoji_type) ?? nonEmptyString(element.text);
        if (emojiTag) visibleText += `[${emojiTag}]`;
      } else if (tag === 'hr') {
        flushVisible();
        lines.push('---');
      }
    }
    flushVisible();
  }

  return {
    text: lines.join('\n'),
    imageKeys,
    mediaItems,
  };
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return null;
  if (typeof headers.get === 'function') {
    const val = headers.get(name);
    if (val !== null && val !== undefined) return val;
  }
  const target = String(name ?? '').toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) {
      return headers[key];
    }
  }
  return null;
}

function declaredSize(headers) {
  const header = headerValue(headers, 'content-length');
  if (header === null || header === undefined || header === '') return null;
  const value = Number(header);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

async function readBoundedStream(stream, { signal, maxBytes }) {
  if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
    throw new Error('Feishu image download returned no readable stream');
  }
  signal?.throwIfAborted();
  const abort = () => stream.destroy?.(
    signal.reason ?? new DOMException('Feishu image download aborted', 'AbortError'),
  );
  signal?.addEventListener('abort', abort, { once: true });
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      const data = Buffer.from(chunk);
      size += data.length;
      if (size > maxBytes) {
        stream.destroy?.();
        throw new ImagePromptError(
          'image-too-large',
          `Feishu image exceeds ${maxBytes} bytes`,
          imageDownloadLimitMessage(maxBytes),
        );
      }
      chunks.push(data);
    }
    signal?.throwIfAborted();
    return Buffer.concat(chunks, size);
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

function providerCode(value) {
  if (!value || typeof value !== 'object') return null;
  const code = value.code ?? value.error?.code;
  return Number.isSafeInteger(Number(code)) ? Number(code) : null;
}

async function readFeishuErrorBody(stream, signal) {
  if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') return null;
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(FEISHU_ERROR_BODY_TIMEOUT_MS);
  const readSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const abort = () => stream.destroy?.(readSignal.reason);
  readSignal.addEventListener('abort', abort, { once: true });
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      const data = Buffer.from(chunk);
      size += data.length;
      if (size > FEISHU_ERROR_BODY_LIMIT) {
        stream.destroy?.();
        return null;
      }
      chunks.push(data);
    }
    return Buffer.concat(chunks, size).toString('utf8');
  } catch {
    signal?.throwIfAborted();
    return null;
  } finally {
    readSignal.removeEventListener('abort', abort);
  }
}

async function feishuProviderCode(error, signal, targetCodes = DEFAULT_PROVIDER_CODES) {
  const pending = [error];
  const seen = new Set();
  while (pending.length > 0 && seen.size < 8) {
    const value = pending.shift();
    if (!value || (typeof value !== 'object' && typeof value !== 'function') || seen.has(value)) {
      continue;
    }
    seen.add(value);
    const directCode = providerCode(value);
    const data = value.response?.data ?? value.data;
    if (directCode !== null && targetCodes.includes(directCode)) {
      data?.destroy?.();
      return directCode;
    }
    if (data && typeof data[Symbol.asyncIterator] === 'function') {
      const body = await readFeishuErrorBody(data, signal);
      try {
        const parsedCode = providerCode(JSON.parse(body));
        if (parsedCode !== null && targetCodes.includes(parsedCode)) return parsedCode;
      } catch {
        // Non-JSON provider failures keep the generic image download message.
      }
    } else {
      const dataCode = providerCode(data);
      if (dataCode !== null && targetCodes.includes(dataCode)) return dataCode;
    }
    pending.push(value.cause);
  }
  return null;
}

async function feishuImageDownloadError(error, signal, code = undefined) {
  if (code === undefined) code = await feishuProviderCode(error, signal);
  if (code !== FEISHU_MISSING_MESSAGE_SCOPE_CODE) return error;
  return new ImagePromptError(
    'feishu-image-permission-required',
    'Feishu image download requires the im:message:readonly tenant scope',
    t(FEISHU_IMAGE_PERMISSION_MESSAGE),
    { cause: error },
  );
}

async function feishuResourceStream(event, client, key, type, { signal, maxBytes } = {}) {
  signal?.throwIfAborted();
  const path = { message_id: event.message.message_id, file_key: key };
  let resource;
  try {
    resource = await client?.im?.v1?.messageResource?.get?.({ path, params: { type } });
  } catch (error) {
    if (signal?.aborted) {
      error?.response?.data?.destroy?.();
      signal.throwIfAborted();
    }
    const code = await feishuProviderCode(error, signal);
    if (code !== FEISHU_RESOURCE_SIZE_LIMIT_CODE) {
      throw type === 'image' ? await feishuImageDownloadError(error, signal, code) : error;
    }
    return Readable.from((async function* ranges() {
      try {
        yield* downloadFeishuResourceRanges(client, path, type, { signal, maxBytes });
      } catch (error) {
        try {
          throw type === 'image' ? await feishuImageDownloadError(error, signal) : error;
        } finally {
          error?.response?.data?.destroy?.();
        }
      }
    }()), { objectMode: false, signal });
  }
  const stream = resource?.getReadableStream?.();
  try {
    signal?.throwIfAborted();
    const size = declaredSize(resource?.headers);
    if (size !== null && Number.isFinite(maxBytes) && size > maxBytes) {
      if (type === 'image') {
        throw new ImagePromptError(
          'image-too-large',
          `Feishu image declares ${size} bytes; the limit is ${maxBytes}`,
          imageDownloadLimitMessage(maxBytes),
        );
      }
      const maxMb = Math.round((maxBytes / (1024 * 1024)) * 100) / 100;
      throw Object.assign(
        new Error(`Feishu ${type} declares ${size} bytes; the limit is ${maxBytes}`),
        {
          code: 'attachment-too-large',
          userMessage: `附件大小超过上限 ${maxMb} MB，请压缩后重试。`,
        },
      );
    }
    if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
      throw new Error(`Feishu ${type} download returned no readable stream`);
    }
    return signal ? addAbortSignal(signal, stream) : stream;
  } catch (error) {
    stream?.destroy?.();
    throw error;
  }
}

function feishuImageSource(event, client, key, extra = {}) {
  return {
    kind: 'image',
    key,
    ...(extra.annotationKey ? { annotationKey: extra.annotationKey } : {}),
    ...(extra.name ? { name: extra.name } : {}),
    async load({ signal, maxBytes }) {
      const stream = await feishuResourceStream(event, client, key, 'image', { signal, maxBytes });
      return readBoundedStream(stream, { signal, maxBytes });
    },
  };
}

function feishuFileSource(event, client, file, {
  resourceType = 'file',
  kind = 'file',
  fallbackName = 'attachment.bin',
  durationMs = null,
  annotationKey = null,
} = {}) {
  const key = nonEmptyString(file?.file_key);
  if (!key) return null;
  const parsedDuration = Number(durationMs ?? file?.duration);
  const validDurationMs = Number.isFinite(parsedDuration) && parsedDuration > 0 ? parsedDuration : null;
  return {
    kind,
    key,
    name: nonEmptyString(file?.file_name) ?? fallbackName,
    ...(validDurationMs !== null ? { durationMs: validDurationMs } : {}),
    ...(annotationKey ? { annotationKey } : {}),
    async load({ signal, maxBytes } = {}) {
      const stream = await feishuResourceStream(event, client, key, resourceType, { signal, maxBytes });
      return { stream };
    },
  };
}

function feishuReplyTargetId(event) {
  const parentId = nonEmptyString(event?.message?.parent_id);
  if (parentId) return parentId;
  const rootId = nonEmptyString(event?.message?.root_id);
  const messageId = nonEmptyString(event?.message?.message_id);
  return rootId && rootId !== messageId ? rootId : null;
}

function feishuReplyAttachments(messageType, parsed, post) {
  if (messageType === 'post') {
    return (post?.imageKeys ?? []).map(() => ({ kind: 'image' }));
  }
  if (messageType === 'image') return [{ kind: 'image' }];
  if (messageType === 'file') {
    return [{
      kind: 'file',
      ...(nonEmptyString(parsed?.file_name) ? { name: nonEmptyString(parsed.file_name) } : {}),
    }];
  }
  if (messageType === 'audio') return [{ kind: 'audio' }];
  if (messageType === 'media') {
    return [{
      kind: 'video',
      ...(nonEmptyString(parsed?.file_name) ? { name: nonEmptyString(parsed.file_name) } : {}),
    }];
  }
  if (messageType === 'sticker') return [{ kind: 'other' }];
  return [];
}

function messageLookupUnavailableReason(code) {
  if (code === 230110) return 'deleted';
  if (MESSAGE_LOOKUP_CODES.includes(code)) return 'permission-denied';
  return null;
}

/**
 * Shared message lookup for quoted messages, forwarded interactive cards,
 * merged-forward transcripts, and topic-group thread_id resolution.
 */
async function loadFeishuMessage(messageId, client, { signal } = {}) {
  signal?.throwIfAborted();
  let response;
  try {
    response = await client?.im?.v1?.message?.get?.({
      path: { message_id: messageId },
      params: {
        with_sender_name: true,
        card_msg_content_type: FEISHU_CARD_MESSAGE_CONTENT_TYPE,
      },
    });
  } catch (error) {
    signal?.throwIfAborted();
    const reason = messageLookupUnavailableReason(await feishuProviderCode(error, signal, MESSAGE_LOOKUP_CODES));
    if (reason) return { unavailableReason: reason };
    throw error;
  }
  signal?.throwIfAborted();
  const code = providerCode(response);
  const reason = messageLookupUnavailableReason(code);
  if (reason) return { unavailableReason: reason };
  if (code !== null && code !== 0) {
    return { unavailableReason: 'not-delivered' };
  }
  const items = Array.isArray(response?.data?.items) ? response.data.items : [];
  const item = items.find(
    (candidate) => nonEmptyString(candidate?.message_id) === messageId,
  );
  if (!item) return { unavailableReason: 'not-found' };
  if (item.deleted) return { unavailableReason: 'deleted' };
  return { item, items, messageType: nonEmptyString(item.msg_type) ?? '' };
}

/**
 * Lightweight cache for Feishu chat_mode (e.g. `topic` vs `group`) so topic
 * groups can resolve missing `thread_id` on the root topic message.
 * Negatively caches permission/API errors briefly (default 5m) and rate-limits
 * diagnostic warnings (default 10m per chat/error code) so legacy bots lacking
 * `im:chat:readonly` never hammer Feishu on every group message.
 */
export class ChatModeCache {
  #cache = new Map();
  #lastDiagAt = new Map();
  #ttlMs;
  #negativeTtlMs;
  #errorLogIntervalMs;
  #maxEntries;
  #onDiagnostic;
  #now;

  constructor({
    ttlMs = 30 * 60_000,
    negativeTtlMs = 5 * 60_000,
    errorLogIntervalMs = 10 * 60_000,
    maxEntries = 200,
    onDiagnostic = null,
    now = () => Date.now(),
  } = {}) {
    this.#ttlMs = ttlMs;
    this.#negativeTtlMs = negativeTtlMs;
    this.#errorLogIntervalMs = errorLogIntervalMs;
    this.#maxEntries = maxEntries;
    this.#onDiagnostic = typeof onDiagnostic === 'function' ? onDiagnostic : null;
    this.#now = typeof now === 'function' ? now : () => Date.now();
  }

  #remember(id, entry) {
    this.#cache.delete(id);
    this.#cache.set(id, entry);
    while (this.#cache.size > this.#maxEntries) {
      const oldest = this.#cache.keys().next().value;
      this.#cache.delete(oldest);
    }
  }

  #maybeLogError(chatId, code, errorMessage, now) {
    if (!this.#onDiagnostic) return;
    const key = `${chatId}:${code ?? 'err'}`;
    const prev = this.#lastDiagAt.get(key);
    if (prev !== undefined && now - prev < this.#errorLogIntervalMs) return;
    this.#lastDiagAt.delete(key);
    this.#lastDiagAt.set(key, now);
    while (this.#lastDiagAt.size > this.#maxEntries) {
      const oldest = this.#lastDiagAt.keys().next().value;
      this.#lastDiagAt.delete(oldest);
    }
    const isPerm = code === FEISHU_MISSING_MESSAGE_SCOPE_CODE || code === 403;
    const msg = isPerm
      ? `Feishu im.v1.chat.get permission denied (code=${code}) for ${chatId}; missing im:chat:readonly scope (run /repair to upgrade)`
      : `Feishu im.v1.chat.get failed for ${chatId}${code ? ` (code=${code})` : ''}: ${errorMessage || 'unknown error'}`;
    try {
      this.#onDiagnostic(msg, { chatId, code: code ?? null });
    } catch {
      // ignore diagnostic sink errors
    }
  }

  async getMode(chatId, client, { signal } = {}) {
    const id = nonEmptyString(chatId);
    if (!id) return null;
    const now = this.#now();
    const cached = this.#cache.get(id);
    if (cached && now - cached.at < cached.ttlMs) {
      return cached.mode;
    }
    if (typeof client?.im?.v1?.chat?.get !== 'function') return null;
    try {
      signal?.throwIfAborted();
      const res = await client.im.v1.chat.get({ path: { chat_id: id } });
      const resCode = providerCode(res);
      if (resCode !== null && resCode !== 0) {
        this.#remember(id, { mode: null, at: now, ttlMs: this.#negativeTtlMs });
        this.#maybeLogError(id, resCode, res?.msg, now);
        return null;
      }
      const mode = nonEmptyString(res?.data?.chat_mode) ?? 'group';
      this.#remember(id, { mode, at: now, ttlMs: this.#ttlMs });
      return mode;
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') return null;
      const code = providerCode(error) ?? providerCode(error?.response?.data) ?? providerCode(error?.data);
      this.#remember(id, { mode: null, at: now, ttlMs: this.#negativeTtlMs });
      this.#maybeLogError(id, code, error?.message, now);
      return null;
    }
  }
}

/**
 * Bounded TTL cache for Feishu user display names (`open_id` -> display name)
 * used for group sender enrichment. Never blocks or fails inbound processing:
 * enforces a short timeout, negatively caches permission/transient errors, and
 * emits rate-limited debug/diagnostic logs.
 */
export class UserNameCache {
  #cache = new Map();
  #lastDiagAt = new Map();
  #ttlMs;
  #permissionNegativeTtlMs;
  #transientNegativeTtlMs;
  #timeoutMs;
  #errorLogIntervalMs;
  #maxEntries;
  #onDiagnostic;
  #logger;
  #now;

  constructor({
    ttlMs = 60 * 60_000,
    permissionNegativeTtlMs = 10 * 60_000,
    transientNegativeTtlMs = 60_000,
    timeoutMs = 2_000,
    errorLogIntervalMs = 10 * 60_000,
    maxEntries = 500,
    onDiagnostic = null,
    logger = null,
    now = () => Date.now(),
  } = {}) {
    this.#ttlMs = ttlMs;
    this.#permissionNegativeTtlMs = permissionNegativeTtlMs;
    this.#transientNegativeTtlMs = transientNegativeTtlMs;
    this.#timeoutMs = Math.max(50, Number(timeoutMs) || 2_000);
    this.#errorLogIntervalMs = errorLogIntervalMs;
    this.#maxEntries = Math.max(1, Math.round(Number(maxEntries) || 500));
    this.#onDiagnostic = typeof onDiagnostic === 'function' ? onDiagnostic : null;
    this.#logger = logger;
    this.#now = typeof now === 'function' ? now : () => Date.now();
  }

  #remember(openId, entry) {
    this.#cache.delete(openId);
    this.#cache.set(openId, entry);
    while (this.#cache.size > this.#maxEntries) {
      const oldest = this.#cache.keys().next().value;
      this.#cache.delete(oldest);
    }
  }

  set(openId, name) {
    const id = nonEmptyString(openId);
    const cleanName = nonEmptyString(name);
    if (!id || !cleanName) return;
    this.#remember(id, { name: cleanName, at: this.#now(), ttlMs: this.#ttlMs });
  }

  get size() {
    return this.#cache.size;
  }

  #maybeLogError(code, errorMessage, now) {
    const key = String(code ?? 'err');
    const prev = this.#lastDiagAt.get(key);
    if (prev !== undefined && now - prev < this.#errorLogIntervalMs) return;
    this.#lastDiagAt.delete(key);
    this.#lastDiagAt.set(key, now);
    while (this.#lastDiagAt.size > 64) {
      const oldest = this.#lastDiagAt.keys().next().value;
      this.#lastDiagAt.delete(oldest);
    }
    const msg = `Feishu contact user lookup degraded${code ? ` (code=${code})` : ''}: ${errorMessage || 'unavailable'}`;
    this.#logger?.debug?.(`[orca-feishu-im] ${msg}`);
    try {
      this.#onDiagnostic?.(msg, { code: code ?? null });
    } catch {
      // ignore diagnostic sink errors
    }
  }

  async getName(openId, client, { signal } = {}) {
    const id = nonEmptyString(openId);
    if (!id) return null;
    const now = this.#now();
    const cached = this.#cache.get(id);
    if (cached && now - cached.at < cached.ttlMs) {
      return cached.name;
    }
    if (typeof client?.contact?.v3?.user?.get !== 'function') {
      return null;
    }
    if (signal?.aborted) return null;

    let timer = null;
    try {
      const lookupPromise = Promise.resolve().then(() => client.contact.v3.user.get({
        path: { user_id: id },
        params: { user_id_type: 'open_id' },
      }));
      const res = await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (cb, val) => {
          if (settled) return;
          settled = true;
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          signal?.removeEventListener('abort', onAbort);
          cb(val);
        };
        const onAbort = () => finish(reject, signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        timer = setTimeout(() => finish(reject, Object.assign(new Error('user lookup timeout'), { code: 'timeout' })), this.#timeoutMs);
        timer.unref?.();
        signal?.addEventListener('abort', onAbort, { once: true });
        lookupPromise.then((v) => finish(resolve, v), (e) => finish(reject, e));
      });
      const resCode = providerCode(res);
      if (resCode !== null && resCode !== 0) {
        const isPerm = resCode === FEISHU_MISSING_MESSAGE_SCOPE_CODE || resCode === 403 || resCode === 99991663;
        this.#remember(id, {
          name: null,
          at: now,
          ttlMs: isPerm ? this.#permissionNegativeTtlMs : this.#transientNegativeTtlMs,
        });
        this.#maybeLogError(resCode, res?.msg, now);
        return null;
      }
      const user = res?.data?.user ?? res?.user ?? null;
      const resolvedName = nonEmptyString(user?.name)
        ?? nonEmptyString(user?.en_name)
        ?? nonEmptyString(user?.nickname);
      this.#remember(id, {
        name: resolvedName,
        at: now,
        ttlMs: resolvedName ? this.#ttlMs : this.#transientNegativeTtlMs,
      });
      return resolvedName;
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') return null;
      const code = providerCode(error) ?? providerCode(error?.response?.data) ?? providerCode(error?.data) ?? error?.code;
      const isPerm = code === FEISHU_MISSING_MESSAGE_SCOPE_CODE || code === 403;
      this.#remember(id, {
        name: null,
        at: now,
        ttlMs: isPerm ? this.#permissionNegativeTtlMs : this.#transientNegativeTtlMs,
      });
      this.#maybeLogError(code, error?.message, now);
      return null;
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    }
  }
}

/**
 * Look up a message's `thread_id` via `im.v1.message.get` when the inbound
 * event omitted `thread_id` (common on the first message of a topic group).
 */
export async function lookupMessageThreadId(messageId, client, { signal } = {}) {
  const id = nonEmptyString(messageId);
  if (!id || typeof client?.im?.v1?.message?.get !== 'function') return null;
  try {
    const loaded = await loadFeishuMessage(id, client, { signal });
    return nonEmptyString(loaded?.item?.thread_id) ?? null;
  } catch {
    return null;
  }
}

function feishuReplyReference(event, client, targetId = feishuReplyTargetId(event), { botOpenId = null } = {}) {
  const messageId = targetId;
  if (!messageId) return null;
  const chatId = nonEmptyString(event?.message?.chat_id);
  return {
    messageId,
    async load({ signal } = {}) {
      const loaded = await loadFeishuMessage(messageId, client, { signal });
      if (!loaded.item) return { messageId, unavailableReason: loaded.unavailableReason };
      const { item, items, messageType } = loaded;
      const itemChatId = nonEmptyString(item.chat_id);
      if (!chatId || !itemChatId || itemChatId !== chatId) {
        return { messageId, unavailableReason: 'not-found' };
      }

      const quotedEvent = {
        message: {
          message_id: messageId,
          message_type: messageType,
          content: item.body?.content,
          mentions: item.mentions ?? [],
        },
      };
      const parsed = parsedMessageContent(quotedEvent);
      const post = postContent(quotedEvent, parsed, { botOpenId });
      const quoted = extractInboundMessage(quotedEvent, client, { botOpenId });
      const isMergeForward = messageType === 'merge_forward';
      const content = isMergeForward
        ? formatFeishuMergeForward(items, messageId)
        : messageType === 'interactive'
          ? interactiveCardText(parsed)
          : quoted.content;
      const attachments = feishuReplyAttachments(messageType, parsed, post);

      let mergeForwardImages = [];
      let mergeForwardFiles = [];
      let mergeForwardSkippedAttachments = [];
      let formatMergeForwardWithAnnotations = null;
      if (isMergeForward) {
        const extracted = extractFeishuMergeForwardAttachments(items, messageId);
        mergeForwardSkippedAttachments = extracted.skipped;
        for (const att of extracted.attachments) {
          const childEvent = { message: { message_id: att.messageId } };
          if (att.kind === 'image') {
            mergeForwardImages.push(feishuImageSource(childEvent, client, att.key, {
              annotationKey: att.annotationKey,
            }));
          } else {
            const src = feishuFileSource(
              childEvent,
              client,
              { file_key: att.key, file_name: att.fileName, duration: att.durationMs },
              {
                resourceType: att.resourceType,
                kind: att.kind,
                fallbackName: att.fileName || 'attachment.bin',
                durationMs: att.durationMs,
                annotationKey: att.annotationKey,
              },
            );
            if (src) mergeForwardFiles.push(src);
          }
        }
        formatMergeForwardWithAnnotations = (annotations) => formatFeishuMergeForward(items, messageId, {
          attachmentAnnotations: annotations,
        });
      }

      const images = [...(quoted.images ?? []), ...mergeForwardImages];
      const files = [...(quoted.files ?? []), ...mergeForwardFiles];

      return {
        messageId,
        isMergeForward,
        ...(nonEmptyString(item.sender?.id) ? { authorId: nonEmptyString(item.sender.id) } : {}),
        ...(nonEmptyString(item.sender?.sender_name)
          ? { authorName: nonEmptyString(item.sender.sender_name) }
          : {}),
        ...(content ? { content } : {}),
        ...(formatMergeForwardWithAnnotations ? { formatMergeForwardWithAnnotations } : {}),
        ...(mergeForwardSkippedAttachments.length > 0 ? { skippedAttachments: mergeForwardSkippedAttachments } : {}),
        attachments,
        ...(images.length ? { images } : {}),
        ...(files.length ? { files } : {}),
        ...(messageType === 'interactive' && !content && attachments.length === 0
          ? { unavailableReason: 'unsupported' }
          : {}),
      };
    },
  };
}

/**
 * Inbound cards need the same second read as quoted ones: the delivered event
 * only carries the card header title, so `content` would be `⚙️ 任务过程`
 * instead of the body. The text parsed from the event stays the synchronous
 * answer, and `card.load()` re-reads the full payload on demand — mirroring
 * how `replyTo.load()` resolves a quoted card.
 */
export function extractInboundMessage(event, client, { botOpenId = null } = {}) {
  const messageType = event?.message?.message_type;
  const parsed = parsedMessageContent(event);
  const post = postContent(event, parsed, { botOpenId });
  const standaloneImageKey = messageType === 'image'
    ? nonEmptyString(parsed?.image_key)
    : (messageType === 'media' && !nonEmptyString(parsed?.file_key) ? nonEmptyString(parsed?.image_key) : null);
  const imageKeys = standaloneImageKey ? [standaloneImageKey] : (post?.imageKeys ?? []);

  const files = [];
  if (messageType === 'file') {
    const file = feishuFileSource(event, client, parsed, { kind: 'file', fallbackName: 'attachment.bin' });
    if (file) files.push(file);
  } else if (messageType === 'audio') {
    const audio = feishuFileSource(event, client, parsed, {
      resourceType: 'file',
      kind: 'audio',
      fallbackName: 'audio.opus',
      durationMs: parsed?.duration,
    });
    if (audio) files.push(audio);
  } else if (messageType === 'media') {
    const media = feishuFileSource(event, client, parsed, {
      resourceType: 'file',
      kind: 'media',
      fallbackName: 'video.mp4',
      durationMs: parsed?.duration,
    });
    if (media) files.push(media);
  } else if (messageType === 'post' && Array.isArray(post?.mediaItems)) {
    for (const item of post.mediaItems) {
      if (!item?.file_key) continue;
      const media = feishuFileSource(event, client, item, {
        resourceType: 'file',
        kind: 'media',
        fallbackName: 'video.mp4',
        durationMs: item.duration,
      });
      if (media) files.push(media);
    }
  }

  const stickerText = messageType === 'sticker'
    ? `[表情包 sticker_key=${nonEmptyString(parsed?.file_key) ?? 'unknown'}]`
    : '';

  const messageId = nonEmptyString(event?.message?.message_id);
  // A merged-forward record is reference material resolved lazily via the same
  // permission-checked message lookup as a quoted record.
  const replyTo = messageType === 'merge_forward'
    ? feishuReplyReference(event, client, messageId, { botOpenId })
    : feishuReplyReference(event, client, undefined, { botOpenId });
  const cardText = messageType === 'interactive' ? interactiveCardText(parsed) : '';
  const card = messageType === 'interactive' && messageId
    ? {
      messageId,
      async load({ signal } = {}) {
        const loaded = await loadFeishuMessage(messageId, client, { signal });
        if (!loaded.item) return { messageId, unavailableReason: loaded.unavailableReason };
        return {
          messageId,
          content: interactiveCardText(parsedMessageContent({
            message: {
              message_id: messageId,
              message_type: 'interactive',
              content: loaded.item.body?.content,
            },
          })),
        };
      },
    }
    : null;
  return {
    content: messageType === 'text'
      ? extractText(event, { botOpenId }) ?? ''
      : messageType === 'interactive'
        ? cardText
        : messageType === 'sticker'
          ? stickerText
          : post?.text ?? '',
    images: imageKeys.map((key) => feishuImageSource(event, client, key)),
    files,
    ...(replyTo ? { replyTo } : {}),
    ...(card ? { card } : {}),
  };
}

export function splitText(text, maxChars = 9000) {
  if (text.length <= maxChars) return [text];
  const chunks = [];
  let remaining = text;
  while (remaining.length > maxChars) {
    let splitAt = remaining.lastIndexOf('\n', maxChars);
    if (splitAt < Math.floor(maxChars * 0.6)) splitAt = maxChars;
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).replace(/^\n+/, '');
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

// Feishu cards parse Markdown images into `img` elements whose key must be an
// uploaded Feishu image key. A local path (macOS `/tmp/x.png`, `~/x.png`,
// `file:///x.png`, Windows `C:\\x.png`) is not one, and the whole card update is
// rejected with 230099 / 200570 "card contains invalid image keys" — which
// silently freezes a step card. Degrade those images to their alt text.
// Feishu renders an image element only from a hosted URL or an uploaded
// `img_key`. Everything else — absolute paths, `file:` URLs, Windows drives,
// bare relative paths such as `06-log/shot.png`, `data:` URIs — reaches the
// card as an invalid image key: the whole card is rejected and the answer
// degrades to plain text, so those targets become their alt text instead.
const REMOTE_IMAGE_TARGET = /^(?:https?:)?\/\//i;
const FEISHU_IMAGE_KEY = /^img_[A-Za-z0-9_-]+$/;

export function isLocalImageTarget(target) {
  if (typeof target !== 'string') return false;
  const trimmed = target.trim();
  if (!trimmed) return false;
  return !REMOTE_IMAGE_TARGET.test(trimmed) && !FEISHU_IMAGE_KEY.test(trimmed);
}

function cleanMarkdownImageTarget(rawTarget) {
  return String(rawTarget ?? '').trim()
    .replace(/\s+"[^"]*"\s*$/, '')
    .trim()
    .replace(/^<(.*)>$/, '$1')
    .trim();
}

/**
 * Balanced-parentheses & angle-bracket-aware Markdown image scanner.
 * Handles `![alt](/tmp/a (1).png)`, `![alt](</tmp/a (1).png>)`, and optional `"title"`
 * without truncating at the first `)` or invoking `$` replacement semantics.
 */
function replaceMarkdownImages(text, replacer) {
  const input = String(text ?? '');
  if (!input.includes('![')) return input;
  let out = '';
  let i = 0;

  while (i < input.length) {
    const start = input.indexOf('![', i);
    if (start < 0) {
      out += input.slice(i);
      break;
    }
    out += input.slice(i, start);

    // Find closing `]` for alt text (no unescaped newline crossing)
    let altEnd = start + 2;
    while (altEnd < input.length && input[altEnd] !== ']' && input[altEnd] !== '\n') {
      if (input[altEnd] === '\\' && altEnd + 1 < input.length) altEnd += 2;
      else altEnd += 1;
    }
    if (altEnd >= input.length || input[altEnd] !== ']' || input[altEnd + 1] !== '(') {
      out += '![';
      i = start + 2;
      continue;
    }

    const rawAlt = input.slice(start + 2, altEnd);
    let pos = altEnd + 2;
    let targetEnd = -1;

    // Skip leading horizontal spaces before destination
    let destStart = pos;
    while (destStart < input.length && (input[destStart] === ' ' || input[destStart] === '\t')) {
      destStart += 1;
    }

    if (input[destStart] === '<') {
      // Angle-bracketed destination: `![alt](</path/with (parens).png> "title")`
      let closeAngle = destStart + 1;
      while (closeAngle < input.length && input[closeAngle] !== '>' && input[closeAngle] !== '\n') {
        if (input[closeAngle] === '\\' && closeAngle + 1 < input.length) closeAngle += 2;
        else closeAngle += 1;
      }
      if (closeAngle < input.length && input[closeAngle] === '>') {
        let scan = closeAngle + 1;
        while (scan < input.length && input[scan] !== ')' && input[scan] !== '\n') {
          if (input[scan] === '"') {
            scan += 1;
            while (scan < input.length && input[scan] !== '"' && input[scan] !== '\n') {
              if (input[scan] === '\\' && scan + 1 < input.length) scan += 2;
              else scan += 1;
            }
            if (input[scan] === '"') scan += 1;
          } else {
            scan += 1;
          }
        }
        if (scan < input.length && input[scan] === ')') {
          targetEnd = scan;
        }
      }
    } else {
      // Balanced parentheses destination: `![alt](/tmp/a (1).png "optional title")`
      let depth = 0;
      let scan = pos;
      let inQuotes = false;
      while (scan < input.length && input[scan] !== '\n') {
        const ch = input[scan];
        if (ch === '\\' && scan + 1 < input.length) {
          scan += 2;
          continue;
        }
        if (ch === '"') {
          inQuotes = !inQuotes;
          scan += 1;
          continue;
        }
        if (!inQuotes) {
          if (ch === '(') {
            depth += 1;
          } else if (ch === ')') {
            if (depth === 0) {
              targetEnd = scan;
              break;
            }
            depth -= 1;
          }
        }
        scan += 1;
      }
    }

    if (targetEnd < 0) {
      out += '![';
      i = start + 2;
      continue;
    }

    const match = input.slice(start, targetEnd + 1);
    const rawTarget = input.slice(pos, targetEnd);
    out += replacer(match, rawAlt, rawTarget);
    i = targetEnd + 1;
  }

  return out;
}

export function stripLocalImageMarkdown(text) {
  if (typeof text !== 'string' || !text.includes('![')) return text;
  return replaceMarkdownImages(text, (match, rawAlt, rawTarget) => {
    const target = cleanMarkdownImageTarget(rawTarget);
    if (!isLocalImageTarget(target)) return match;
    return rawAlt.trim() || target;
  });
}

/**
 * Scan Markdown outside fenced code blocks (` ``` ` / `~~~`) and inline code spans (`` `...` ``),
 * invoking `onTextSegment(segment)` for non-code segments and preserving code verbatim.
 */
function transformOutsideMarkdownCode(text, onTextSegment) {
  const input = String(text ?? '');
  if (!input) return '';

  const lines = input.split('\n');
  const outLines = [];
  let fence = null;
  let plainBuffer = [];

  const flushPlain = () => {
    if (plainBuffer.length === 0) return;
    const joined = plainBuffer.join('\n');
    plainBuffer = [];
    outLines.push(transformOutsideInlineCode(joined, onTextSegment));
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    if (fence) {
      outLines.push(rawLine);
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) {
        fence = null;
      }
      continue;
    }
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (opening && (opening[1][0] !== '`' || !opening[2].includes('`'))) {
      flushPlain();
      fence = { char: opening[1][0], len: opening[1].length };
      outLines.push(rawLine);
      continue;
    }
    plainBuffer.push(rawLine);
  }
  flushPlain();
  return outLines.join('\n');
}

function transformOutsideInlineCode(text, onTextSegment) {
  let result = '';
  let plainStart = 0;
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '`') {
      i += 1;
      continue;
    }
    let tickEnd = i + 1;
    while (text[tickEnd] === '`') tickEnd += 1;
    const tickLen = tickEnd - i;
    // Look for matching closing backtick run of exact length `tickLen`
    let search = tickEnd;
    let closeStart = -1;
    while (search < text.length) {
      if (text[search] !== '`') {
        search += 1;
        continue;
      }
      let runEnd = search + 1;
      while (text[runEnd] === '`') runEnd += 1;
      if (runEnd - search === tickLen) {
        closeStart = search;
        break;
      }
      search = runEnd;
    }
    if (closeStart < 0) {
      i = tickEnd;
      continue;
    }
    if (i > plainStart) {
      result += onTextSegment(text.slice(plainStart, i));
    }
    result += text.slice(i, closeStart + tickLen);
    i = closeStart + tickLen;
    plainStart = i;
  }
  if (plainStart < text.length) {
    result += onTextSegment(text.slice(plainStart));
  }
  return result;
}

/**
 * Parse explicit outbound file directives (`[feishu-file:/abs/path]` and
 * `<!-- feishu-file: /abs/path -->`) and local Markdown image references
 * (`![alt](/abs/path.png)` / `![alt](file:///abs/path.png)`) strictly outside
 * fenced code blocks and inline code spans.
 *
 * Ordinary Markdown links such as `[bridge.mjs](file:///path/to/bridge.mjs)`
 * are NEVER matched as outbound file uploads.
 */
export function extractOutboundMediaDirectives(text) {
  const files = [];
  const localImages = [];
  const input = String(text ?? '');
  if (!input) return { text: '', files, localImages };

  const withoutFiles = transformOutsideMarkdownCode(input, (segment) => {
    let next = segment;
    // Strip explicit `[feishu-file:...]` directives (never matching normal `[label](file://...)` links!)
    next = next.replace(/\[feishu-file:([^\]\n]+)\]/gi, (_match, rawPath) => {
      const cleaned = String(rawPath ?? '').trim();
      if (cleaned) files.push({ rawPath: cleaned });
      return '';
    });
    // Strip explicit HTML comment `<!-- feishu-file: ... -->` directives
    next = next.replace(/<!--\s*feishu-file\s*:\s*([^-\n][\s\S]*?)\s*-->/gi, (_match, rawPath) => {
      const cleaned = String(rawPath ?? '').trim();
      if (cleaned) files.push({ rawPath: cleaned });
      return '';
    });
    // Collect local Markdown images with deterministic placeholder tokens (supports parens & <...>)
    next = replaceMarkdownImages(next, (match, rawAlt, rawTarget) => {
      const target = cleanMarkdownImageTarget(rawTarget);
      if (!isLocalImageTarget(target)) return match;
      const idx = localImages.length;
      const token = `__ORCA_FEISHU_LOCAL_IMG_${idx}__`;
      localImages.push({ index: idx, token, alt: rawAlt, target, original: match });
      return token;
    });
    return next;
  });

  // Tidy excess blank lines introduced by stripped directives
  const cleanedText = files.length > 0
    ? withoutFiles.replace(/\n{3,}/g, '\n\n').trim()
    : withoutFiles;

  return {
    text: cleanedText,
    files,
    localImages,
  };
}

const ALLOWED_CARD_LINK_SCHEME_RE = /^(?:https?:\/\/|mailto:)/iu;
const DANGEROUS_CARD_LINK_SCHEME_RE = /^(?:javascript|data|vbscript):/iu;

function wrapInlineCodeSafe(value) {
  const str = String(value ?? '');
  const runs = [...str.matchAll(/`+/gu)].map((m) => m[0].length);
  const tickLen = (runs.length > 0 ? Math.max(...runs) : 0) + 1;
  const ticks = '`'.repeat(tickLen);
  const pad = str.startsWith('`') || str.endsWith('`') ? ' ' : '';
  return `${ticks}${pad}${str}${pad}${ticks}`;
}

function scanMarkdownLinkDestination(input, pos) {
  let destStart = pos;
  while (destStart < input.length && (input[destStart] === ' ' || input[destStart] === '\t')) {
    destStart += 1;
  }
  if (input[destStart] === '<') {
    let closeAngle = destStart + 1;
    while (closeAngle < input.length && input[closeAngle] !== '>' && input[closeAngle] !== '\n') {
      if (input[closeAngle] === '\\' && closeAngle + 1 < input.length) closeAngle += 2;
      else closeAngle += 1;
    }
    if (closeAngle < input.length && input[closeAngle] === '>') {
      let scan = closeAngle + 1;
      while (scan < input.length && input[scan] !== ')' && input[scan] !== '\n') {
        if (input[scan] === '"') {
          scan += 1;
          while (scan < input.length && input[scan] !== '"' && input[scan] !== '\n') {
            if (input[scan] === '\\' && scan + 1 < input.length) scan += 2;
            else scan += 1;
          }
          if (input[scan] === '"') scan += 1;
        } else {
          scan += 1;
        }
      }
      if (scan < input.length && input[scan] === ')') {
        return scan;
      }
    }
    return -1;
  }

  let depth = 0;
  let scan = pos;
  let inQuotes = false;
  while (scan < input.length && input[scan] !== '\n') {
    const ch = input[scan];
    if (ch === '\\' && scan + 1 < input.length) {
      scan += 2;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      scan += 1;
      continue;
    }
    if (!inQuotes) {
      if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        if (depth === 0) return scan;
        depth -= 1;
      }
    }
    scan += 1;
  }
  return -1;
}

function replaceMarkdownLinksOnly(text, replacer) {
  const input = String(text ?? '');
  if (!input.includes('[')) return input;
  let out = '';
  let i = 0;

  while (i < input.length) {
    const start = input.indexOf('[', i);
    if (start < 0) {
      out += input.slice(i);
      break;
    }
    const isImage = start > 0 && input[start - 1] === '!';
    out += input.slice(i, start);

    // Find closing `]` for label (allowing balanced nested brackets e.g. `[a [b]](url)`)
    let labelEnd = start + 1;
    let bracketDepth = 0;
    while (labelEnd < input.length && input[labelEnd] !== '\n') {
      const ch = input[labelEnd];
      if (ch === '\\' && labelEnd + 1 < input.length) {
        labelEnd += 2;
        continue;
      }
      if (ch === '[') {
        bracketDepth += 1;
      } else if (ch === ']') {
        if (bracketDepth === 0) break;
        bracketDepth -= 1;
      }
      labelEnd += 1;
    }
    if (labelEnd >= input.length || input[labelEnd] !== ']' || input[labelEnd + 1] !== '(') {
      out += '[';
      i = start + 1;
      continue;
    }

    const pos = labelEnd + 2;
    const targetEnd = scanMarkdownLinkDestination(input, pos);
    if (targetEnd < 0) {
      out += '[';
      i = start + 1;
      continue;
    }

    const match = input.slice(start, targetEnd + 1);
    if (isImage) {
      // Preserve Markdown images (`![alt](img_...)` / `![alt](https://...)`) untouched!
      out += match;
      i = targetEnd + 1;
      continue;
    }

    const rawLabel = input.slice(start + 1, labelEnd);
    const rawTarget = input.slice(pos, targetEnd);
    out += replacer(match, rawLabel, rawTarget);
    i = targetEnd + 1;
  }

  return out;
}

/**
 * Sanitize Markdown link URLs strictly outside fenced code blocks and inline
 * code spans to prevent Feishu Card 2.0 `230001 invalid href` rejections:
 *  - Preserves `![alt](...)` images untouched
 *  - Preserves `[label](http://...)`, `[label](https://...)`, `[label](mailto:...)`
 *  - Drops dangerous `javascript:` / `data:` / `vbscript:` targets (keeping label)
 *  - Downgrades `file:///...`, `item:...`, `conversation:...`, relative paths, etc.
 *    to readable non-link text. Idempotent.
 */
export function sanitizeMarkdownURLs(text) {
  if (typeof text !== 'string' || !text) return String(text ?? '');
  if (!text.includes('](')) return text;

  return transformOutsideMarkdownCode(text, (segment) => (
    replaceMarkdownLinksOnly(segment, (match, rawLabel, rawTarget) => {
      const target = cleanMarkdownImageTarget(rawTarget);
      if (!target) return rawLabel;
      const schemeProbe = target.replace(/[\u0000-\u0020\u007f]+/gu, '');
      if (DANGEROUS_CARD_LINK_SCHEME_RE.test(schemeProbe)) {
        return rawLabel.trim();
      }
      if (!/[\u0000-\u001f\u007f]/u.test(target) && ALLOWED_CARD_LINK_SCHEME_RE.test(target)) {
        return match;
      }
      const label = rawLabel.trim();
      if (!label) return wrapInlineCodeSafe(target);
      if (label === target || label === `\`${target}\``) {
        return label.startsWith('`') && label.endsWith('`') ? label : wrapInlineCodeSafe(label);
      }
      return `${label} (${wrapInlineCodeSafe(target)})`;
    })
  ));
}

function isMarkdownTableHeaderPair(headerLine, delimiterLine) {
  if (typeof headerLine !== 'string' || typeof delimiterLine !== 'string') return false;
  const h = headerLine.replace(/\r$/, '').trim();
  const d = delimiterLine.replace(/\r$/, '').trim();
  if (!h || !d || !h.includes('|') || !d.includes('|')) return false;
  const cells = d.replace(/^\|/, '').replace(/\|$/, '').split('|');
  return cells.length > 0 && cells.every((c) => /^\s*:?-+:?\s*$/u.test(c));
}

function isMarkdownTableRow(line) {
  if (typeof line !== 'string') return false;
  const trimmed = line.replace(/\r$/, '').trim();
  return Boolean(trimmed && trimmed.includes('|'));
}

/**
 * Idempotent Feishu Card 2.0 Markdown formatter:
 *  1. Sanitizes invalid/non-HTTP(S) Markdown links outside code (`sanitizeMarkdownURLs`).
 *  2. Downgrades H1–H3 headings (`# `, `## `, `### `) to `#### **...**` outside code fences.
 *  3. Ensures blank lines before/after Markdown tables and fenced code blocks where cramped.
 */
export function formatFeishuCardMarkdown(text) {
  if (typeof text !== 'string' || !text) return String(text ?? '');
  const sanitized = sanitizeMarkdownURLs(text);
  const lines = sanitized.split('\n');
  const out = [];
  let fence = null;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const line = rawLine.replace(/\r$/, '');

    if (fence) {
      out.push(rawLine);
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) {
        fence = null;
        if (i + 1 < lines.length && lines[i + 1].trim() !== '') {
          out.push('');
        }
      }
      continue;
    }

    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (opening && (opening[1][0] !== '`' || !opening[2].includes('`'))) {
      if (out.length > 0 && out[out.length - 1].trim() !== '') {
        out.push('');
      }
      fence = { char: opening[1][0], len: opening[1].length };
      out.push(rawLine);
      continue;
    }

    // Blank line spacing around Markdown tables
    if (isMarkdownTableHeaderPair(line, lines[i + 1])) {
      if (out.length > 0 && out[out.length - 1].trim() !== '') {
        out.push('');
      }
      out.push(rawLine);
      out.push(lines[i + 1]);
      i += 1;
      while (i + 1 < lines.length && isMarkdownTableRow(lines[i + 1])) {
        i += 1;
        out.push(lines[i]);
      }
      if (i + 1 < lines.length && lines[i + 1].trim() !== '') {
        out.push('');
      }
      continue;
    }

    // Downgrade H1–H3 headings to `#### **...**` for Feishu Card 2.0 proportions (idempotent)
    const heading = /^( {0,3})(#{1,3})[ \t]+(.+?)[ \t]*#*[ \t]*$/u.exec(line);
    if (heading) {
      const inner = heading[3].trim();
      const styled = /^\*\*[\s\S]+\*\*$/u.test(inner) ? inner : `**${inner}**`;
      out.push(`${heading[1]}#### ${styled}`);
      continue;
    }

    out.push(rawLine);
  }

  return out.join('\n');
}

/**
 * Mask bare email addresses (e.g. `user@example.com` -> `user [at] example.com`)
 * to prevent Feishu CardKit / IM compliance audit 400 (`EMAIL_ADDRESS`) rejections.
 */
export function maskEmailsForFeishu(text) {
  if (typeof text !== 'string' || !text.includes('@')) return text;
  return text.replace(
    /(?<![A-Za-z0-9._%+-/])([A-Za-z0-9._%+-]+)@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)(?![A-Za-z0-9._%+-])/g,
    '$1 [at] $2',
  );
}

/**
 * Detect Feishu API 400 compliance audit rejection for email addresses (`EMAIL_ADDRESS`).
 */
export function isEmailAuditError(errorOrResponse) {
  if (!errorOrResponse) return false;
  const parts = [];
  if (typeof errorOrResponse === 'string') {
    parts.push(errorOrResponse);
  } else if (typeof errorOrResponse === 'object') {
    parts.push(
      errorOrResponse.message,
      errorOrResponse.msg,
      errorOrResponse.response?.data?.msg,
      errorOrResponse.response?.data?.error?.message,
      typeof errorOrResponse.response?.data === 'string' ? errorOrResponse.response.data : JSON.stringify(errorOrResponse.response?.data ?? ''),
      typeof errorOrResponse.data === 'string' ? errorOrResponse.data : JSON.stringify(errorOrResponse.data ?? ''),
    );
  }
  return parts.some((p) => typeof p === 'string' && p.includes('EMAIL_ADDRESS'));
}

export function isBotSender(event) {
  const type = event?.sender?.sender_type;
  return type === 'bot' || type === 'app';
}

export function isAllowedSender(event, allowedOpenIds) {
  if (!allowedOpenIds || allowedOpenIds.size === 0) return false;
  if (allowedOpenIds.has('*')) return true;
  const senderOpenId = event?.sender?.sender_id?.open_id;
  return typeof senderOpenId === 'string' && allowedOpenIds.has(senderOpenId);
}
