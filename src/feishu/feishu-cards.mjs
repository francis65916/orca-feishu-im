/**
 * Feishu interactive-card builders adapted from xmanrui/dsh-im (MIT) for Orca Bots.
 * All builders return the JSON string the `im.message.create` / `im.message.patch`
 * API expects as `content` for `msg_type: interactive` (card schema 2.0).
 */

import { t } from '../shared/i18n.mjs';
import { formatFeishuCardMarkdown } from './message-utils.mjs';
import {
  FEISHU_STEP_PUSH_MODES,
  normalizeFeishuStepCardPanels,
  normalizeFeishuStepPushMode,
} from './step-push-mode.mjs';

export const MENU_PAGE_SIZE = 10;
export const STEER_CUSTOM_SENTINEL = '__steer_custom__';
export const FEISHU_CARD_MAX_BYTES = 24_000;
export const STEP_STREAM_CARD_MAX_BYTES = FEISHU_CARD_MAX_BYTES;
export const STEP_STREAM_PANEL_MAX_BYTES = 12_000;
export const FEISHU_CARD_TABLE_LIMIT = 3;
export const STEP_STREAM_CARD_MAX_TABLES = FEISHU_CARD_TABLE_LIMIT;

const QUICK_STEER_OPTIONS = ['继续', '加速推进', '总结当前进展', '更简洁些', '更详细些'];

const MODE_LABELS = Object.freeze({
  [FEISHU_STEP_PUSH_MODES.STREAMING_CARD]: '流式卡片 (CardKit 2.0)',
  [FEISHU_STEP_PUSH_MODES.STEP_PUSH]: '分步过程卡片（可折叠工具）',
  [FEISHU_STEP_PUSH_MODES.POST]: '分步消息推送',
  [FEISHU_STEP_PUSH_MODES.LIVE_COT]: '原生过程面板 (Live CoT — 工具进度，Orca 暴露思考时自动展示)',
});

function plainText(content) {
  return { tag: 'plain_text', content: String(content) };
}

function markdown(content) {
  return { tag: 'lark_md', content: String(content) };
}

function buttonElement(content, actionValue, type = 'default') {
  return {
    tag: 'button',
    text: plainText(content),
    type,
    width: 'fill',
    behaviors: [{ type: 'callback', value: { action: actionValue } }],
  };
}

function button(content, actionValue, type = 'default') {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    columns: [{
      tag: 'column',
      width: 'weighted',
      weight: 1,
      elements: [buttonElement(content, actionValue, type)],
    }],
  };
}

function buttonPair(leftContent, leftAction, rightContent, rightAction) {
  return {
    tag: 'column_set',
    flex_mode: 'none',
    columns: [
      { tag: 'column', width: 'weighted', weight: 1, elements: [buttonElement(leftContent, leftAction)] },
      { tag: 'column', width: 'weighted', weight: 1, elements: [buttonElement(rightContent, rightAction)] },
    ],
  };
}

function initialIndex(options, currentValue) {
  const idx = options.findIndex((o) => o.value === currentValue);
  return idx >= 0 ? idx + 1 : 0;
}

function cleanTitle(value) {
  return String(value ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/gu, ' ').trim();
}

function safeTitle(value) {
  return cleanTitle(value) || t('暂无标题');
}

function cardWith(headerText, elements, template = 'blue') {
  return JSON.stringify({
    schema: '2.0',
    header: { title: plainText(headerText), template },
    body: { elements },
  });
}

function backButton() {
  return button(t('🔙 返回菜单'), 'back_to_menu');
}

export function formatPresentationModeLabel(mode) {
  return MODE_LABELS[normalizeFeishuStepPushMode(mode)] ?? MODE_LABELS[FEISHU_STEP_PUSH_MODES.STREAMING_CARD];
}

// ── Main Orca Bot Menu Card ──────────────────────────────────────────────

export function orcaMenuCard({
  bots = [],
  currentBot = null,
  chats = [],
  currentChatId = null,
  pendingNewChat = null,
  presentationMode = FEISHU_STEP_PUSH_MODES.STREAMING_CARD,
  needsYouSync = true,
} = {}) {
  const elements = [];
  const normalizedMode = normalizeFeishuStepPushMode(presentationMode);

  elements.push({
    tag: 'div',
    text: markdown(
      `**当前 Orca Bot**：${currentBot ? `\`${currentBot}\`` : t('未设置')}\n`
      + `**当前会话**：${pendingNewChat ? `🆕 待创建（${safeTitle(pendingNewChat.title || '新会话')}）` : (currentChatId ? `\`${currentChatId.slice(0, 8)}…\`` : 'Home Chat（自动）')}\n`
      + `**展示模式**：${formatPresentationModeLabel(normalizedMode)} · **Needs you 同步**：${needsYouSync ? '开启' : '关闭'}`,
    ),
  });
  elements.push({ tag: 'hr' });

  if (Array.isArray(bots) && bots.length > 0) {
    const botOptions = bots.slice(0, 20).map((b) => ({
      text: plainText(`${b.name === currentBot ? '✓ ' : ''}${b.name}${b.agent ? ` (${b.agent})` : ''}`),
      value: b.name,
    }));
    elements.push({
      tag: 'select_static',
      name: 'bot_pick',
      placeholder: plainText('切换 Orca Bot'),
      initial_index: initialIndex(botOptions, currentBot),
      options: botOptions,
      behaviors: [{ type: 'callback', value: { action: 'bot_pick' } }],
    });
  }

  if (Array.isArray(chats) && chats.length > 0) {
    const chatOptions = chats.slice(0, 20).map((c) => ({
      text: plainText(`${c.id === currentChatId ? '✓ ' : ''}${c.home ? '[Home] ' : ''}${safeTitle(c.title)}`),
      value: c.id,
    }));
    elements.push({
      tag: 'select_static',
      name: 'chat_pick',
      placeholder: plainText('切换 Bot 会话'),
      initial_index: initialIndex(chatOptions, currentChatId),
      options: chatOptions,
      behaviors: [{ type: 'callback', value: { action: 'chat_pick' } }],
    });
  }

  elements.push(buttonPair('🤖 Bot 列表', 'bots', '💬 会话列表', 'chats'));
  elements.push(buttonPair('🆕 新建会话', 'new', '🎨 切换展示模式', 'mode_menu'));
  elements.push({ tag: 'hr' });

  elements.push({
    tag: 'select_static',
    name: 'steer_pick',
    placeholder: plainText('⚡ 向进行中的回合发送转向指令 (/steer)'),
    initial_index: 0,
    options: [
      ...QUICK_STEER_OPTIONS.map((text) => ({ text: plainText(text), value: text })),
      { text: plainText('✏️ 自定义转向指令…'), value: STEER_CUSTOM_SENTINEL },
    ],
    behaviors: [{ type: 'callback', value: { action: 'steer', source: 'quick' } }],
  });
  elements.push({ tag: 'hr' });

  elements.push(buttonPair('📊 状态', 'status', '📖 帮助', 'help'));
  elements.push({
    tag: 'div',
    text: markdown('**数字兜底**：回复 **1** Bot 列表 · **2** 新会话 · **3** 会话列表 · **4** 状态 · **5** 模式切换 · **6** 帮助'),
  });

  return cardWith('🤖 Orca Bot 助手中心', elements);
}

// ── Bot List Card ────────────────────────────────────────────────────────

export function orcaBotListCard(bots = [], currentBot = null) {
  const list = Array.isArray(bots) ? bots : [];
  const elements = [];
  if (list.length === 0) {
    elements.push({ tag: 'div', text: markdown('当前 Orca 上未发现可用的 Bot。请先在 Orca 中创建 Bot。') });
  } else {
    elements.push({ tag: 'div', text: markdown('点击按钮或回复序号（1~N）切换当前聊天绑定的 Orca Bot：') });
    for (const [index, bot] of list.slice(0, MENU_PAGE_SIZE).entries()) {
      const marker = bot.name === currentBot ? ' ✓（当前）' : '';
      const paused = bot.paused ? ' [已暂停]' : '';
      const spec = bot.specialty ? `\n${String(bot.specialty).slice(0, 80)}` : '';
      elements.push({
        tag: 'div',
        text: plainText(`${index + 1}. ${bot.name} (${bot.agent || 'bot'})${paused}${marker}${spec}`),
      });
      elements.push(button(`切换到 ${bot.name}`, `use_bot:${bot.name}`, bot.name === currentBot ? 'primary' : 'default'));
    }
  }
  elements.push({ tag: 'hr' }, backButton());
  return cardWith('🤖 Orca Bots', elements);
}

// ── Bot Chat List Card ───────────────────────────────────────────────────

export function orcaChatListCard(botName, chats = [], currentChatId = null, page = 0) {
  const list = Array.isArray(chats) ? chats : [];
  const total = list.length;
  const pageCount = Math.max(1, Math.ceil(total / MENU_PAGE_SIZE));
  const safePage = Math.max(0, Math.min(page, pageCount - 1));
  const slice = list.slice(safePage * MENU_PAGE_SIZE, (safePage + 1) * MENU_PAGE_SIZE);

  const elements = [
    {
      tag: 'div',
      text: markdown(`**Orca Bot**：\`${botName || '未绑定'}\` · 共 **${total}** 个会话${pageCount > 1 ? `（第 ${safePage + 1}/${pageCount} 页）` : ''}`),
    },
  ];

  if (slice.length === 0) {
    elements.push({ tag: 'div', text: markdown('该 Bot 暂无历史会话。发送任意消息或执行 `/new` 即可开始。') });
  } else {
    for (const [offset, chat] of slice.entries()) {
      const num = offset + 1;
      const badge = `${chat.home ? '[Home] ' : ''}${safeTitle(chat.title)}${chat.id === currentChatId ? ' ✓' : ''}`;
      elements.push(button(`${num}. ${badge}`, `use_chat:${chat.id}`, chat.id === currentChatId ? 'primary' : 'default'));
    }
  }

  if (safePage > 0) elements.push(button('◀ 上一页', `chats:${safePage - 1}`));
  if (safePage + 1 < pageCount) elements.push(button('下一页 ▶', `chats:${safePage + 1}`));

  elements.push(
    { tag: 'hr' },
    buttonPair('🆕 新建会话', 'new', '🔙 返回菜单', 'back_to_menu'),
    { tag: 'div', text: markdown('回复数字（1~N）切换本页会话。') },
  );
  return cardWith('💬 Bot 会话列表', elements);
}

// ── Mode Picker Card ─────────────────────────────────────────────────────

export function modePickerCard(currentMode) {
  const normalized = normalizeFeishuStepPushMode(currentMode);
  const modes = [
    { id: FEISHU_STEP_PUSH_MODES.STREAMING_CARD, label: '1. 流式卡片 (CardKit 2.0 实时刷新)' },
    { id: FEISHU_STEP_PUSH_MODES.STEP_PUSH, label: '2. 分步过程卡片（可折叠工具与思考过程）' },
    { id: FEISHU_STEP_PUSH_MODES.POST, label: '3. 分步消息推送（心跳提示 + 最终答复）' },
    { id: FEISHU_STEP_PUSH_MODES.LIVE_COT, label: '4. 原生过程面板 (Live CoT — 工具进度)' },
  ];
  const elements = [
    { tag: 'div', text: markdown(`**当前展示模式**：${formatPresentationModeLabel(normalized)}`) },
    { tag: 'hr' },
    ...modes.map((m) => button(
      `${m.label}${m.id === normalized ? ' ✓' : ''}`,
      `set_mode:${m.id}`,
      m.id === normalized ? 'primary' : 'default',
    )),
    { tag: 'hr' },
    backButton(),
  ];
  return cardWith('🎨 消息展示模式', elements);
}

// ── Status Card ──────────────────────────────────────────────────────────

export function orcaStatusCard(info = {}) {
  const elements = [
    {
      tag: 'div',
      text: markdown(`${info.connected ? '✅' : '❌'} 飞书长连接：${info.connected ? '已连接' : (info.connectionState || '未连接')}`),
    },
    { tag: 'div', text: markdown(`🤖 绑定 Orca Bot：\`${info.botName || '未设置'}\``) },
    {
      tag: 'div',
      text: markdown(`💬 当前会话：${info.chatTitle ? `${safeTitle(info.chatTitle)} (\`${info.chatId}\`)` : (info.pendingNewChat ? '待创建新会话' : 'Home Chat')}`),
    },
    { tag: 'div', text: markdown(`🎨 展示模式：${formatPresentationModeLabel(info.presentationMode)}`) },
    { tag: 'div', text: markdown(`🔔 Needs you 卡片同步：${info.needsYouSync ? '已开启' : '已关闭'}`) },
    { tag: 'div', text: markdown(`👥 群聊触发策略：${info.groupResponseMode === 'all' ? '全部群消息' : '仅 @机器人'}`) },
    { tag: 'div', text: markdown(`🧵 群聊 Thread 回复：${info.groupReplyInThread === 'topic_only' ? '仅话题群使用 Thread' : '全部群聊自动开 Thread'}`) },
    { tag: 'hr' },
    backButton(),
  ];
  return cardWith('📊 Orca Bot 连接状态', elements);
}

// ── Help Card & Plain Text ───────────────────────────────────────────────

export function orcaHelpText() {
  return [
    '🤖 Orca Bot 飞书连接器命令帮助',
    '',
    '/menu 或 /m — 打开交互式助手菜单卡片',
    '/bots [序号或名称] — 列出可用 Orca Bots 并切换当前聊天绑定的 Bot',
    '/chats [序号或会话ID] — 列出并切换当前 Bot 的已有会话（含 Home Chat）',
    '/new [标题] — 开启当前 Bot 的全新会话（下一条消息即作为首轮提问）',
    '/status — 查看飞书连接状态、绑定 Bot、当前会话与展示模式',
    '/steer <指令> — 向进行中的 Bot 回合发送即时转向指令（orca agent send --now）',
    '/stop — 停止在飞书等待当前进行中的回合',
    '/cancel — 取消等待中的 Needs you 自定义回答输入',
    '/watch [on|off|status] — 开启、关闭或查看后台异步任务自动推送状态',
    '/mode [streaming|step-push|post|live-cot] — 切换流式卡片 / 分步推送模式',
    '/repair — 补全飞书权限与卡片回调（仅私聊）',
    '/help — 显示本帮助',
    '',
    '💡 群聊中默认需 @机器人 触发并自动开启独立 Thread 话题回复（可在侧边栏切换为「仅话题群使用 Thread」）；引用消息、富文本、图片、文件、语音、视频、表情包及合并转发均会自动解析供 Orca Bot 读取。',
    '🔔 当 Orca Bot 将事项设为 Needs you 提问时，飞书会自动弹出选项按钮卡片，点击即可回传答案。',
  ].join('\n');
}

export function orcaHelpCard() {
  const elements = [
    { tag: 'div', text: markdown(orcaHelpText()) },
    { tag: 'hr' },
    backButton(),
  ];
  return cardWith('📖 命令帮助', elements);
}

// ── Steer Cards (reused from dsh-im) ─────────────────────────────────────

export function steerCard({ hasSession }) {
  const hint = hasSession
    ? '从下方下拉选择转向指令，将通过 `orca agent send --now` 立即发送给当前 Bot 回合。'
    : '当前聊天尚未绑定活跃的 Bot 会话，请先发送消息或用 /chats 选择会话。';
  const options = QUICK_STEER_OPTIONS.map((text) => ({ text: plainText(text), value: text }));
  options.push({ text: plainText('✏️ 更多 / 自定义…'), value: STEER_CUSTOM_SENTINEL });
  return cardWith('⚡ 转向 / 补充指令', [
    { tag: 'div', text: markdown(hint) },
    { tag: 'hr' },
    {
      tag: 'select_static',
      name: 'steer_quick',
      placeholder: plainText('选择快捷指令'),
      initial_index: 0,
      options,
      behaviors: [{ type: 'callback', value: { action: 'steer', source: 'quick' } }],
    },
    { tag: 'hr' },
    backButton(),
  ]);
}

export function customSteerCard() {
  return cardWith('✏️ 自定义转向指令', [
    { tag: 'div', text: markdown('输入转向指令后点击「提交」，立即发送给当前运行的 Orca Bot 回合。') },
    { tag: 'hr' },
    {
      tag: 'form',
      name: 'steer_form',
      elements: [
        {
          tag: 'input',
          name: 'steer_text',
          placeholder: plainText('输入你的转向指令'),
        },
        {
          tag: 'button',
          name: 'steer_submit',
          text: plainText('提交'),
          type: 'primary',
          width: 'fill',
          form_action_type: 'submit',
          behaviors: [{ type: 'callback', value: { action: 'steer', source: 'form' } }],
        },
      ],
    },
    { tag: 'hr' },
    backButton(),
  ]);
}

// ── Thinking Heartbeat Card (Step-Push Mode) ─────────────────────────────

const MAX_BOT_LABEL_NAME_CHARS = 40;
const MAX_BOT_LABEL_TITLE_CHARS = 30;

function sanitizeSingleLineLabel(value, maxChars) {
  if (typeof value !== 'string') return '';
  const collapsed = value
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) return '';
  const chars = [...collapsed];
  if (chars.length <= maxChars) return collapsed;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

/**
 * Format the active Orca Bot + chat title label for running Feishu cards/banners.
 *
 * - Both present: `Orca ${botName}(${chatTitle})` (e.g. `Orca 小狐妹(Home)`)
 * - Only botName: `Orca ${botName}` (e.g. `Orca 小狐妹`)
 * - Missing botName: `Orca Bot` or `Orca Bot(${chatTitle})`
 */
export function formatOrcaBotLabel(botName, chatTitle = '') {
  const safeBot = sanitizeSingleLineLabel(botName, MAX_BOT_LABEL_NAME_CHARS) || 'Bot';
  const safeTitle = sanitizeSingleLineLabel(chatTitle, MAX_BOT_LABEL_TITLE_CHARS);
  return safeTitle ? `Orca ${safeBot}(${safeTitle})` : `Orca ${safeBot}`;
}

/**
 * Format the initial connecting/thinking banner shown on running Feishu cards,
 * e.g. `已连接 Orca 小狐妹(Home)，正在思考…`.
 */
export function formatConnectingThinkingText(botName, chatTitle = '') {
  return `已连接 ${formatOrcaBotLabel(botName, chatTitle)}，正在思考…`;
}

export function thinkingHeartbeatCard({ botName, chatTitle = '', elapsedSeconds = 0, detail = '', stopAction = null } = {}) {
  const header = `⏳ ${formatConnectingThinkingText(botName, chatTitle)}`;
  const lines = [
    detail ? String(detail) : '正在处理你的请求，请稍候…',
    elapsedSeconds > 0 ? `_已耗时 ${elapsedSeconds}s_` : '_已接收请求_',
  ];
  const elements = [{ tag: 'markdown', content: lines.join('\n\n') }];
  if (typeof stopAction === 'string' && stopAction.trim()) {
    elements.push(button('⏹ 终止', stopAction.trim(), 'danger'));
  }
  return cardWith(header, elements, 'wathet');
}

// ── One-shot callback probe (reused from dsh-im) ─────────────────────────

export function cardActionProbeCard(nonce) {
  if (typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) {
    throw new TypeError('A safe card-action probe nonce is required');
  }
  return cardWith(t('🧪 验证卡片按钮'), [
    {
      tag: 'div',
      text: markdown(t('授权已提交。请点击下方按钮；机器人真实收到回调后才会判定修复成功。')),
    },
    button(t('完成验证'), `repair_verify:${nonce}`, 'primary'),
  ]);
}

// ── Streaming Step Card & Table Splitting (reused directly from dsh-im) ──

function processDetailsPanel(children) {
  return {
    tag: 'collapsible_panel',
    expanded: false,
    background_color: 'grey-50',
    border: { color: 'grey', corner_radius: '8px' },
    padding: '8px 8px 8px 8px',
    header: {
      title: { tag: 'plain_text', content: t('📋 过程详情') },
      vertical_align: 'center',
      padding: '8px 8px 8px 8px',
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', color: 'grey', size: '16px 16px' },
      icon_position: 'right',
      icon_expanded_angle: -180,
    },
    elements: children,
  };
}

function stepPanel(lines, { title, expanded }) {
  return {
    tag: 'collapsible_panel',
    expanded: expanded === true,
    background_color: 'grey-50',
    border: { color: 'grey', corner_radius: '8px' },
    padding: '8px 8px 8px 8px',
    header: {
      title: { tag: 'plain_text', content: title },
      vertical_align: 'center',
      padding: '8px 8px 8px 8px',
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', color: 'grey', size: '16px 16px' },
      icon_position: 'right',
      icon_expanded_angle: -180,
    },
    elements: [{ tag: 'markdown', content: lines.join('\n') }],
  };
}

export function stepStatusText(status) {
  if (status === 'completed') return t('已完成');
  if (status === 'stopped') return t('已停止');
  return t('运行中');
}

// ── Feishu Card Error Classifiers (230099/11310 table limit, 230020/429 rate limit) ──

function collectErrorSignals(errorOrResponse) {
  const codes = new Set();
  const statuses = new Set();
  const messages = [];
  const queue = [errorOrResponse];
  const seen = new Set();

  while (queue.length > 0) {
    const item = queue.shift();
    if (item === null || item === undefined) continue;
    if (typeof item === 'string') {
      messages.push(item);
      for (const m of item.matchAll(/(?:ErrCode|code)["']?\s*[:=]\s*(\d{4,6})/gi)) {
        const parsed = Number(m[1]);
        if (Number.isFinite(parsed)) codes.add(parsed);
      }
      continue;
    }
    if (typeof item !== 'object' || seen.has(item)) continue;
    seen.add(item);

    if (Array.isArray(item)) {
      queue.push(...item);
      continue;
    }

    for (const rawCode of [item.code, item.providerCode, item.errCode, item.err_code]) {
      const n = Number(rawCode);
      if (Number.isFinite(n) && n !== 0) codes.add(n);
    }
    for (const rawStatus of [item.status, item.statusCode, item.response?.status]) {
      const n = Number(rawStatus);
      if (Number.isFinite(n) && n > 0) statuses.add(n);
    }
    for (const rawMsg of [item.message, item.msg]) {
      if (typeof rawMsg === 'string' && rawMsg) {
        messages.push(rawMsg);
        for (const m of rawMsg.matchAll(/(?:ErrCode|code)["']?\s*[:=]\s*(\d{4,6})/gi)) {
          const parsed = Number(m[1]);
          if (Number.isFinite(parsed)) codes.add(parsed);
        }
      }
    }
    queue.push(item.response?.data, item.data, item.error, item.cause);
  }

  return { codes, statuses, combinedMessage: messages.join(' ') };
}

export function isCardTableLimitError(errorOrResponse) {
  if (!errorOrResponse) return false;
  const { codes, combinedMessage } = collectErrorSignals(errorOrResponse);
  if (codes.has(11310)) return true;
  if (/card table number over limit|table.*over.*limit|ErrCode:\s*11310|\b11310\b/i.test(combinedMessage)) {
    return true;
  }
  if (codes.has(230099) && !/200570|invalid image/i.test(combinedMessage)) {
    return true;
  }
  return false;
}

export function isCardRateLimitError(errorOrResponse) {
  if (!errorOrResponse) return false;
  const { codes, statuses, combinedMessage } = collectErrorSignals(errorOrResponse);
  if (codes.has(230020) || statuses.has(429)) return true;
  if (/\b230020\b|rate.?limit|too many requests|frequency limit|exceed.*limit.*qps/i.test(combinedMessage)) {
    return true;
  }
  return false;
}

const REPLY_IN_THREAD_UNSUPPORTED_CODES = new Set([230072, 230073, 230074]);

export function isReplyInThreadUnsupportedError(errorOrResponse) {
  if (!errorOrResponse) return false;
  const { codes, combinedMessage } = collectErrorSignals(errorOrResponse);
  // NEVER retry without reply_in_thread on withdrawn/recalled/deleted messages (230011)
  if (codes.has(230011) || /\b230011\b|withdrawn|recalled|message.*deleted/i.test(combinedMessage)) {
    return false;
  }
  for (const code of REPLY_IN_THREAD_UNSUPPORTED_CODES) {
    if (codes.has(code)) return true;
  }
  return /(?:reply[_\s-]*in[_\s-]*thread\b[^.]*(?:not\s*support|unsupport|invalid|disabled|not\s*allow|cannot)|(?:not\s*support|unsupport|cannot)[^.]*reply[_\s-]*in[_\s-]*thread|does\s*not\s*support\s*(?:reply(?:ing)?\s*in\s*)?thread|thread\s*reply\s*(?:is\s*)?(?:not\s*supported|unsupported|disabled)|不支持.*(?:话题|线程)回复|(?:话题|线程)回复.*不支持)/i.test(combinedMessage);
}

// ── UTF-8 JSON Byte Budget & Code-Fence-Safe Chunking ───────────────────

function safeSliceEnd(text, end) {
  let clamped = Math.max(0, Math.min(text.length, end));
  if (clamped > 0 && clamped < text.length) {
    const before = text.charCodeAt(clamped - 1);
    const after = text.charCodeAt(clamped);
    if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) {
      clamped -= 1;
    }
  }
  return clamped;
}

function advanceFenceState(text, initialFence = null) {
  let fence = initialFence ? { ...initialFence } : null;
  const lines = String(text ?? '').split('\n');
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '');
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) {
        fence = null;
      }
      continue;
    }
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (opening && (opening[1][0] !== '`' || !opening[2].includes('`'))) {
      fence = {
        char: opening[1][0],
        len: opening[1].length,
        header: line.trimEnd(),
      };
    }
  }
  return fence;
}

export function defaultMarkdownCardJsonBytes(content) {
  return Buffer.byteLength(
    JSON.stringify({
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', content: String(content ?? '') }] },
    }),
    'utf8',
  );
}

export function truncateMarkdownByJsonBytes(
  text,
  maxBytes = FEISHU_CARD_MAX_BYTES,
  { measureBytes = defaultMarkdownCardJsonBytes, suffix = '' } = {},
) {
  const input = String(text ?? '');
  if (measureBytes(input) <= maxBytes) return input;

  const extraSuffix = String(suffix ?? '');
  const buildWithSuffix = (slice) => {
    const open = advanceFenceState(slice, null);
    const closed = open ? `${slice}\n${open.char.repeat(open.len)}` : slice;
    return `${closed}${extraSuffix}`;
  };

  let lo = 0;
  let hi = input.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const safeMid = safeSliceEnd(input, mid);
    if (safeMid <= lo) {
      // Handle surrogate pair sitting right at lo+1
      const probe = safeMid === lo && lo + 2 <= input.length ? lo + 2 : lo;
      if (probe > lo && measureBytes(buildWithSuffix(input.slice(0, probe))) <= maxBytes) {
        lo = probe;
      }
      break;
    }
    if (measureBytes(buildWithSuffix(input.slice(0, safeMid))) <= maxBytes) {
      lo = safeMid;
    } else {
      hi = safeMid - 1;
    }
  }

  return buildWithSuffix(input.slice(0, lo));
}

export function splitMarkdownByJsonBytes(
  text,
  maxBytes = FEISHU_CARD_MAX_BYTES,
  measureBytes = defaultMarkdownCardJsonBytes,
) {
  const input = String(text ?? '');
  if (!input) return [''];
  if (measureBytes(input) <= maxBytes) return [input];

  const chunks = [];
  let remaining = input;
  let openFence = null;

  while (remaining.length > 0) {
    const openPrefix = openFence ? `${openFence.header}\n` : '';
    const fullCandidate = openPrefix + remaining;
    if (measureBytes(fullCandidate) <= maxBytes) {
      chunks.push(fullCandidate);
      break;
    }

    const formatCandidate = (rawLen) => {
      const piece = remaining.slice(0, rawLen);
      const body = openPrefix + piece;
      const endingFence = advanceFenceState(piece, openFence);
      const rendered = endingFence
        ? `${body}${body.endsWith('\n') ? '' : '\n'}${endingFence.char.repeat(endingFence.len)}`
        : body;
      return { rendered, endingFence };
    };

    let lo = 0;
    let hi = remaining.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const safeMid = safeSliceEnd(remaining, mid);
      if (safeMid <= lo) {
        const probe = safeMid === lo && lo + 2 <= remaining.length ? lo + 2 : lo;
        if (probe > lo && measureBytes(formatCandidate(probe).rendered) <= maxBytes) {
          lo = probe;
        }
        break;
      }
      if (measureBytes(formatCandidate(safeMid).rendered) <= maxBytes) {
        lo = safeMid;
      } else {
        hi = safeMid - 1;
      }
    }

    // Guarantee forward progress even if maxBytes is very small (never split a surrogate pair)
    if (lo === 0) {
      const firstCode = remaining.charCodeAt(0);
      const isSurrogate = firstCode >= 0xd800 && firstCode <= 0xdbff && remaining.length >= 2;
      lo = isSurrogate ? 2 : 1;
    }

    let splitAt = lo;
    if (splitAt < remaining.length) {
      const minNewlinePos = Math.floor(splitAt * 0.6);
      const nl = remaining.lastIndexOf('\n', splitAt - 1);
      if (nl >= minNewlinePos) {
        const candidateSplit = nl + 1;
        if (measureBytes(formatCandidate(candidateSplit).rendered) <= maxBytes) {
          splitAt = candidateSplit;
        }
      }
    }

    const { rendered, endingFence } = formatCandidate(splitAt);
    chunks.push(rendered);
    remaining = remaining.slice(splitAt);
    openFence = endingFence;
  }

  return chunks.length > 0 ? chunks : [''];
}

export function pruneStepPanelLines(
  lines,
  { maxBytes = STEP_STREAM_PANEL_MAX_BYTES, omitted = 0, kind = 'tools' } = {},
) {
  const clean = (Array.isArray(lines) ? lines : [])
    .filter((line) => typeof line === 'string' && line.trim());
  let totalOmitted = Math.max(0, Number(omitted) || 0);
  if (clean.length === 0) return { lines: [], keptLines: [], omitted: totalOmitted, keptCount: 0 };

  const summaryFor = (count) => (
    kind === 'notes'
      ? t('…（已省略前 {count} 条思考记录）', { count })
      : t('…（已省略前 {count} 条工具记录）', { count })
  );

  const kept = [...clean];
  const renderWithSummary = () => (
    totalOmitted > 0 ? [summaryFor(totalOmitted), ...kept] : kept
  );

  while (kept.length > 1 && Buffer.byteLength(renderWithSummary().join('\n'), 'utf8') > maxBytes) {
    kept.shift();
    totalOmitted += 1;
  }

  let rendered = renderWithSummary();
  if (Buffer.byteLength(rendered.join('\n'), 'utf8') > maxBytes && kept.length === 1) {
    const prefix = totalOmitted > 0 ? `${summaryFor(totalOmitted)}\n` : '';
    const budget = Math.max(64, maxBytes - Buffer.byteLength(prefix, 'utf8'));
    kept[0] = truncateMarkdownByJsonBytes(kept[0], budget, {
      measureBytes: (s) => Buffer.byteLength(s, 'utf8'),
      suffix: '…',
    });
    rendered = renderWithSummary();
  }

  return { lines: rendered, keptLines: kept, omitted: totalOmitted, keptCount: kept.length };
}

export function stepStreamCard(rawBlocks, { status = 'running', stepCardPanels, title, botName, chatTitle, maxTables = STEP_STREAM_CARD_MAX_TABLES, stopAction = null } = {}) {
  const running = status === 'running';
  const panels = normalizeFeishuStepCardPanels(stepCardPanels);
  const elements = [];
  const panelElements = [];
  let remainingTables = Number.isInteger(maxTables) ? Math.max(0, maxTables) : STEP_STREAM_CARD_MAX_TABLES;

  const limitTablesInText = (text) => {
    const count = countMarkdownTables(text);
    if (count === 0) return text;
    const next = degradeExcessMarkdownTables(text, remainingTables);
    remainingTables = Math.max(0, remainingTables - count);
    return next;
  };

  for (const block of Array.isArray(rawBlocks) ? rawBlocks : []) {
    if (block?.kind === 'tools' || block?.kind === 'notes') {
      const pruned = pruneStepPanelLines(block.lines, {
        maxBytes: STEP_STREAM_PANEL_MAX_BYTES,
        omitted: block.omitted,
        kind: block.kind,
      });
      if (pruned.lines.length === 0) continue;
      const count = (pruned.keptCount ?? pruned.lines.length) + pruned.omitted;
      const panelText = limitTablesInText(pruned.lines.join('\n'));
      const panel = stepPanel([panelText], {
        title: block.kind === 'tools'
          ? t('🛠️ 工具摘要（{count}）', { count })
          : t('💭 思考过程（{count}）', { count }),
        expanded: running && (block.kind === 'tools' ? panels.toolsExpanded : panels.thinkingExpanded),
      });
      if (running) elements.push(panel);
      else panelElements.push(panel);
      continue;
    }
    const text = typeof block?.text === 'string' ? formatFeishuCardMarkdown(block.text).trim() : '';
    if (text) elements.push({ tag: 'markdown', content: limitTablesInText(text) });
  }
  if (!running && panelElements.length > 0) {
    elements.push(processDetailsPanel(panelElements));
  }
  if (elements.length === 0) elements.push({ tag: 'markdown', content: ' ' });
  if (status !== 'sealed') {
    elements.push({ tag: 'markdown', content: `_${stepStatusText(status)}_` });
  }
  if (running && typeof stopAction === 'string' && stopAction.trim()) {
    elements.push(button('⏹ 终止', stopAction.trim(), 'danger'));
  }
  const resolvedTitle = title
    || (botName || chatTitle ? `⚙️ ${formatOrcaBotLabel(botName, chatTitle)} 任务过程` : t('⚙️ 任务过程'));
  return JSON.stringify({
    schema: '2.0',
    header: { title: plainText(resolvedTitle), template: 'blue' },
    body: { elements },
  });
}

function hasClosingBacktickRun(text, start, length) {
  for (let index = start; index < text.length;) {
    if (text[index] !== '`') {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (text[end] === '`') end += 1;
    if (end - index === length) return true;
    index = end;
  }
  return false;
}

function gfmTableCells(line) {
  const normalized = line.endsWith('\r') ? line.slice(0, -1) : line;
  if (normalized.startsWith('    ') || normalized.startsWith('\t')) return null;
  const text = normalized.trim();
  if (!text) return null;

  const cells = [];
  let cell = '';
  let separators = 0;
  let codeRun = 0;
  for (let index = 0; index < text.length;) {
    const character = text[index];
    if (character === '\\' && index + 1 < text.length) {
      cell += text.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (character === '`') {
      let end = index + 1;
      while (text[end] === '`') end += 1;
      const length = end - index;
      if (codeRun === length) {
        codeRun = 0;
      } else if (codeRun === 0 && hasClosingBacktickRun(text, end, length)) {
        codeRun = length;
      }
      cell += text.slice(index, end);
      index = end;
      continue;
    }
    if (character === '|' && codeRun === 0) {
      cells.push(cell);
      cell = '';
      separators += 1;
      index += 1;
      continue;
    }
    cell += character;
    index += 1;
  }
  if (separators === 0) return null;
  cells.push(cell);
  if (cells[0].trim() === '') cells.shift();
  if (cells.at(-1)?.trim() === '') cells.pop();
  return cells.length > 0 ? cells : null;
}

function findMarkdownTableRanges(text) {
  if (typeof text !== 'string' || !text) return [];
  const lines = text.split('\n');
  const offsets = [];
  let offset = 0;
  for (const line of lines) {
    offsets.push(offset);
    offset += line.length + 1;
  }
  const ranges = [];
  let fence = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].replace(/\r$/, '');
    if (fence) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null;
      continue;
    }
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (opening && (opening[1][0] !== '`' || !opening[2].includes('`'))) {
      fence = opening[1];
      continue;
    }
    const header = gfmTableCells(line);
    const delimiter = gfmTableCells(lines[index + 1] ?? '');
    if (!header || !delimiter || header.length !== delimiter.length
      || !delimiter.every((cell) => /^\s*:?-+:?\s*$/.test(cell))) continue;
    const startOffset = offsets[index];
    index += 1;
    while (index + 1 < lines.length && gfmTableCells(lines[index + 1])) index += 1;
    const endOffset = offsets[index] + lines[index].length;
    ranges.push({ start: startOffset, end: endOffset });
  }
  return ranges;
}

function markdownTableStarts(text) {
  return findMarkdownTableRanges(text).map((range) => range.start);
}

function wrapTableAsCodeBlock(tableText) {
  const runs = [...String(tableText).matchAll(/`+/g)].map((m) => m[0].length);
  const fenceLen = Math.max(3, (runs.length > 0 ? Math.max(...runs) : 0) + 1);
  const fence = '`'.repeat(fenceLen);
  return `${fence}text\n${tableText}\n${fence}`;
}

/**
 * Convert Markdown tables beyond `maxTables` (outside existing code fences) into
 * fenced code blocks so a single Feishu card never violates the 3-table limit.
 * Pass `maxTables = 0` to convert ALL tables into code blocks (for 230099/11310 retry).
 */
export function degradeExcessMarkdownTables(text, maxTables = FEISHU_CARD_TABLE_LIMIT) {
  if (typeof text !== 'string' || !text) return String(text ?? '');
  const limit = Number.isInteger(maxTables) ? Math.max(0, maxTables) : FEISHU_CARD_TABLE_LIMIT;
  const ranges = findMarkdownTableRanges(text);
  if (ranges.length <= limit) return text;

  let out = '';
  let cursor = 0;
  for (let i = 0; i < ranges.length; i += 1) {
    const range = ranges[i];
    if (i < limit) continue;
    out += text.slice(cursor, range.start);
    out += wrapTableAsCodeBlock(text.slice(range.start, range.end));
    cursor = range.end;
  }
  out += text.slice(cursor);
  return out;
}

export function degradeAllTablesInCardJson(cardJson) {
  if (typeof cardJson !== 'string' || !cardJson) return cardJson;
  let parsed;
  try {
    parsed = JSON.parse(cardJson);
  } catch {
    return cardJson;
  }
  let changed = false;
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if ((node.tag === 'markdown' || node.tag === 'lark_md') && typeof node.content === 'string') {
      const next = degradeExcessMarkdownTables(node.content, 0);
      if (next !== node.content) {
        node.content = next;
        changed = true;
      }
    }
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') walk(value);
    }
  };
  walk(parsed);
  return changed ? JSON.stringify(parsed) : cardJson;
}

export function countMarkdownTables(text) {
  return findMarkdownTableRanges(text).length;
}

export function splitMarkdownByTableLimit(text, maxTables = STEP_STREAM_CARD_MAX_TABLES) {
  if (typeof text !== 'string' || !text || !Number.isInteger(maxTables) || maxTables < 1) return [String(text ?? '')];
  const starts = markdownTableStarts(text);
  if (starts.length <= maxTables) return [text];
  const parts = [];
  let from = 0;
  for (let index = maxTables; index < starts.length; index += maxTables) {
    parts.push(text.slice(from, starts[index]));
    from = starts[index];
  }
  parts.push(text.slice(from));
  return parts;
}

function stepStreamCardTableCount(blocks) {
  return blocks.reduce((sum, block) => {
    const text = block?.kind === 'notes' || block?.kind === 'tools'
      ? (block.lines ?? []).filter((line) => typeof line === 'string' && line.trim()).join('\n')
      : block?.text;
    return sum + countMarkdownTables(text);
  }, 0);
}

export function splitBlockByTableLimit(block, maxTables = STEP_STREAM_CARD_MAX_TABLES) {
  if (!block || typeof block !== 'object' || !Number.isInteger(maxTables) || maxTables < 1) return [block];
  if (block.kind === 'notes' || block.kind === 'tools') {
    const lines = (block.lines ?? []).filter((line) => typeof line === 'string' && line.trim());
    if (countMarkdownTables(lines.join('\n')) <= maxTables) return [block];
    const groups = [];
    let current = [];
    for (const line of lines) {
      for (const part of splitMarkdownByTableLimit(line, maxTables)) {
        if (current.length && countMarkdownTables([...current, part].join('\n')) > maxTables) {
          groups.push(current);
          current = [];
        }
        current.push(part);
      }
    }
    if (current.length) groups.push(current);
    return groups.map((groupLines, index) => ({ ...block, lines: groupLines, omitted: index === 0 ? block.omitted : 0 }));
  }
  if (typeof block.text !== 'string' || countMarkdownTables(block.text) <= maxTables) return [block];
  return splitMarkdownByTableLimit(block.text, maxTables).map((text) => ({ ...block, text }));
}

const STEP_CARD_STOP_ACTION_PLACEHOLDER = 'stop_turn:turn_00000000';

function normalizeStepCardTitleOptions(options) {
  if (typeof options === 'string') return { title: options };
  if (options && typeof options === 'object') {
    return {
      title: options.title,
      botName: options.botName,
      chatTitle: options.chatTitle,
    };
  }
  return {};
}

function measureStepCardMaxBytes(blocks, { stepCardPanels, title, botName, chatTitle } = {}) {
  const runningBytes = Buffer.byteLength(
    stepStreamCard(blocks, {
      status: 'running',
      stepCardPanels,
      title,
      botName,
      chatTitle,
      stopAction: STEP_CARD_STOP_ACTION_PLACEHOLDER,
    }),
    'utf8',
  );
  const completedBytes = Buffer.byteLength(
    stepStreamCard(blocks, { status: 'completed', stepCardPanels, title, botName, chatTitle }),
    'utf8',
  );
  return Math.max(runningBytes, completedBytes);
}

function splitOversizedStepBlock(block, limit, stepCardPanels, cardOptions = {}) {
  if (!block || typeof block !== 'object') return [];
  const { title, botName, chatTitle } = normalizeStepCardTitleOptions(cardOptions);
  const measureBlock = (candidate) => measureStepCardMaxBytes([candidate], { stepCardPanels, title, botName, chatTitle });
  if (measureBlock(block) <= limit) return [block];

  if (block.kind === 'notes' || block.kind === 'tools') {
    const panelCap = Math.min(STEP_STREAM_PANEL_MAX_BYTES, Math.max(512, limit - 2_000));
    const pruned = pruneStepPanelLines(block.lines, {
      maxBytes: panelCap,
      omitted: block.omitted,
      kind: block.kind,
    });
    const kept = [...pruned.keptLines];
    let omitted = pruned.omitted;

    // Enforce actual JSON-escaped serialized card UTF-8 byte budget (both running & completed layouts!)
    while (kept.length > 1 && measureBlock({ ...block, lines: kept, omitted }) > limit) {
      kept.shift();
      omitted += 1;
    }
    if (kept.length === 1 && measureBlock({ ...block, lines: kept, omitted }) > limit) {
      kept[0] = truncateMarkdownByJsonBytes(kept[0], limit, {
        measureBytes: (s) => measureBlock({ ...block, lines: [s], omitted }),
        suffix: '…',
      });
    }
    return [{ ...block, lines: kept, omitted }];
  }

  if (typeof block.text !== 'string' || !block.text) return [block];
  const parts = splitMarkdownByJsonBytes(
    block.text,
    limit,
    (chunk) => measureStepCardMaxBytes([{ ...block, text: chunk }], { stepCardPanels, title, botName, chatTitle }),
  );
  return parts.map((text) => ({ ...block, text }));
}

export function splitStepStreamCardBlocks(
  blocks,
  limit = STEP_STREAM_CARD_MAX_BYTES,
  maxTables = STEP_STREAM_CARD_MAX_TABLES,
  stepCardPanels,
  options,
) {
  const { title, botName, chatTitle } = normalizeStepCardTitleOptions(options);
  const list = (Array.isArray(blocks) ? blocks : [])
    .filter(Boolean)
    .flatMap((block) => splitBlockByTableLimit(block, maxTables))
    .flatMap((block) => splitOversizedStepBlock(block, limit, stepCardPanels, { title, botName, chatTitle }));
  if (list.length === 0) return [];
  const chunks = [];
  let current = [];
  for (const block of list) {
    const tooLarge = measureStepCardMaxBytes([...current, block], { stepCardPanels, title, botName, chatTitle }) > limit;
    const tooManyTables = stepStreamCardTableCount([...current, block]) > maxTables;
    if (current.length > 0 && (tooLarge || tooManyTables)) {
      chunks.push(current);
      current = [block];
    } else {
      current.push(block);
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

// ── Needs You Interactive Question & Answered-State Receipt Cards ────────

export function questionCard({
  interactionId,
  header,
  question,
  detail,
  options,
  index = 0,
  total = 1,
  multi = false,
  selectedIndices = [],
  resolvedText,
}) {
  const elements = [];
  const progress = total > 1 ? `（${index + 1}/${total}）` : '';
  if (header) elements.push({ tag: 'div', text: markdown(String(header)) });
  const qText = typeof question === 'string' && question.trim() ? question : t('请输入你的回答。');
  elements.push({ tag: 'div', text: markdown(String(qText)) });
  if (detail) elements.push({ tag: 'div', text: markdown(String(detail)) });

  if (resolvedText) {
    elements.push({ tag: 'hr' }, { tag: 'div', text: markdown(resolvedText) });
    return cardWith(t('⏹ 提问已结束{progress}', { progress }), elements, 'grey');
  }

  if (Array.isArray(options) && options.length > 0) {
    const selectedSet = new Set(
      (Array.isArray(selectedIndices) ? selectedIndices : [])
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n >= 0 && n < options.length),
    );
    if (multi === true) {
      elements.push({
        tag: 'div',
        text: markdown('**（多选题）** 点击下方选项切换勾选状态，完成后点击「确认提交」：'),
      });
    }
    elements.push({ tag: 'hr' });
    for (const [optionIndex, option] of options.entries()) {
      const label = typeof option?.label === 'string' ? option.label : '';
      if (!label) continue;
      const description = typeof option?.description === 'string' && option.description.trim()
        ? option.description.trim()
        : (typeof option?.detail === 'string' && option.detail.trim() ? option.detail.trim() : '');
      const number = optionIndex + 1;
      const recTag = option?.recommended ? '（推荐）' : '';
      if (multi === true) {
        const isSelected = selectedSet.has(optionIndex);
        if (description) {
          elements.push({
            tag: 'div',
            text: plainText(`${number}. ${label}${recTag}\n${description}`),
          });
        }
        elements.push(button(
          `${isSelected ? '☑' : '☐'} ${number}. ${label}${recTag}`,
          `answerToggle:${interactionId}:${index}:${optionIndex}`,
          isSelected ? 'primary' : 'default',
        ));
      } else {
        elements.push({
          tag: 'div',
          text: plainText(`${number}. ${label}${recTag}${description ? `\n${description}` : ''}`),
        });
        elements.push(button(
          t('选择 {number}', { number }),
          `answer:${interactionId}:${index}:${label}`,
          option?.recommended ? 'primary' : 'default',
        ));
      }
    }
    if (multi === true) {
      elements.push({ tag: 'hr' });
      elements.push(button(
        `✅ 确认提交（已选 ${selectedSet.size} 项）`,
        `answerSubmitMulti:${interactionId}:${index}`,
        selectedSet.size > 0 ? 'primary' : 'default',
      ));
    }
    elements.push(button(t('✏️ 其他答案…'), `answerCustom:${interactionId}:${index}`));
  } else {
    elements.push({ tag: 'hr' });
    elements.push(button(t('✏️ 输入回复…'), `answerCustom:${interactionId}:${index}`, 'primary'));
  }
  return cardWith(t('❓ 请补充信息{progress}', { progress }), elements, 'orange');
}

export function answeredQuestionCard({
  header,
  question,
  detail,
  options,
  chosen,
  chosenLabels = null,
  index = 0,
  total = 1,
}) {
  const elements = [];
  const progress = total > 1 ? `（${index + 1}/${total}）` : '';
  if (header) elements.push({ tag: 'div', text: markdown(String(header)) });
  const qText = typeof question === 'string' && question.trim() ? question : t('请输入你的回答。');
  elements.push({ tag: 'div', text: markdown(String(qText)) });
  if (detail) elements.push({ tag: 'div', text: markdown(String(detail)) });

  const chosenSet = new Set(
    Array.isArray(chosenLabels) && chosenLabels.length > 0
      ? chosenLabels.map((v) => String(v))
      : (typeof chosen === 'string' && chosen ? [chosen] : []),
  );

  if (Array.isArray(options) && options.length > 0) {
    elements.push({ tag: 'hr' });
    let matchedCount = 0;
    for (const option of options) {
      const label = typeof option?.label === 'string' ? option.label : '';
      if (!label) continue;
      const isChosen = chosenSet.has(label);
      if (isChosen) matchedCount += 1;
      elements.push({
        tag: 'div',
        text: markdown(isChosen ? t('✅ 已选择：{label}', { label }) : label),
      });
    }
    if (matchedCount === 0 && typeof chosen === 'string' && chosen.trim()) {
      elements.push({ tag: 'div', text: markdown(t('✅ 已选择：{label}', { label: chosen })) });
    }
  } else if (typeof chosen === 'string' && chosen.trim()) {
    elements.push({ tag: 'div', text: markdown(t('✅ 已选择：{label}', { label: chosen })) });
  }
  elements.push({ tag: 'hr' });
  elements.push({ tag: 'div', text: markdown(t('回答已提交，对话将继续。')) });
  return cardWith(t('✅ 已回答{progress}', { progress }), elements, 'green');
}
