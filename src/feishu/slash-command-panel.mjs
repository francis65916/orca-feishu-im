// Feishu native "/" slash command manifest & panel config adapted from xmanrui/dsh-im (MIT)
// for Orca Bots.

export const DEFAULT_SLASH_COMMAND_ICON = 'ai-agent_outlined';

export const SLASH_COMMAND_MANIFEST = Object.freeze([
  { command: 'menu', icon: 'skill_outlined', default: '打开 Orca Bot 助手菜单', en_us: 'Open Orca Bot menu' },
  { command: 'bots', icon: 'ai-agent_outlined', default: '查看并切换绑定的 Orca Bot', en_us: 'List and switch bound Orca Bot' },
  { command: 'chats', icon: 'chat-ai_outlined', default: '查看并切换当前 Bot 的会话', en_us: 'List and switch Bot chats' },
  { command: 'new', icon: 'ai-deepthink_outlined', default: '开启当前 Bot 的全新会话', en_us: 'Start a fresh Bot chat' },
  { command: 'status', icon: 'ai-functions_outlined', default: '查看连接、Bot 与会话状态', en_us: 'Show connection and Bot status' },
  { command: 'steer', icon: 'promptword_outlined', default: '向进行中的 Bot 回合发送转向指令', en_us: 'Steer the active Bot turn' },
  { command: 'stop', icon: 'ai-functions_outlined', default: '停止在飞书等待当前进行中的回合', en_us: 'Stop waiting for the active turn' },
  { command: 'watch', icon: 'ai-functions_outlined', default: '开启或关闭后台异步任务自动推送', en_us: 'Toggle background async reply push' },
  { command: 'mode', icon: 'ai-block_outlined', default: '切换流式卡片 / 分步推送模式', en_us: 'Switch streaming / step-push mode' },
  { command: 'repair', icon: 'ai-functions_outlined', default: '补全飞书权限与卡片回调（私聊）', en_us: 'Repair Feishu scopes and card callbacks' },
  { command: 'help', icon: 'promptword_outlined', default: '查看命令帮助', en_us: 'Show help' },
]);

export const SLASH_PANEL_MODES = Object.freeze({
  DEFAULT: 'default',
  CUSTOM: 'custom',
});

export const DEFAULT_SLASH_PANEL_CONFIG = Object.freeze({
  mode: SLASH_PANEL_MODES.DEFAULT,
  order: Object.freeze([]),
});

export const MAX_SLASH_PANEL_COMMANDS = 100;

function normalizeCommandName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim().replace(/^\//u, '').toLowerCase();
  return name || null;
}

function manifestHas(name) {
  return SLASH_COMMAND_MANIFEST.some((entry) => entry.command === name);
}

export function normalizeSlashPanelConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return DEFAULT_SLASH_PANEL_CONFIG;
  }
  if (value.mode !== SLASH_PANEL_MODES.CUSTOM) return DEFAULT_SLASH_PANEL_CONFIG;
  const order = [];
  const seen = new Set();
  for (const candidate of Array.isArray(value.order) ? value.order : []) {
    const name = normalizeCommandName(candidate);
    if (!name || seen.has(name) || !manifestHas(name)) continue;
    seen.add(name);
    order.push(name);
    if (order.length >= MAX_SLASH_PANEL_COMMANDS) break;
  }
  return Object.freeze({ mode: SLASH_PANEL_MODES.CUSTOM, order: Object.freeze(order) });
}

export function isSlashPanelConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== 2 || !keys.includes('mode') || !keys.includes('order')) return false;
  if (!Array.isArray(value.order) || value.order.length > MAX_SLASH_PANEL_COMMANDS) return false;
  if (value.mode === SLASH_PANEL_MODES.DEFAULT) return value.order.length === 0;
  if (value.mode !== SLASH_PANEL_MODES.CUSTOM) return false;
  if (new Set(value.order).size !== value.order.length) return false;
  return value.order.every((entry) => normalizeCommandName(entry) === entry && manifestHas(entry));
}

export function isCustomSlashPanel(config) {
  return normalizeSlashPanelConfig(config).mode === SLASH_PANEL_MODES.CUSTOM;
}

export function resolveSlashPanelManifest(config, manifest = SLASH_COMMAND_MANIFEST) {
  const normalized = normalizeSlashPanelConfig(config);
  if (normalized.mode !== SLASH_PANEL_MODES.CUSTOM) return manifest;
  const byName = new Map(manifest.map((entry) => [entry.command, entry]));
  return normalized.order.map((name) => byName.get(name)).filter(Boolean);
}

export function feishuSlashManifest() {
  return SLASH_COMMAND_MANIFEST;
}
