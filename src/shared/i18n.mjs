// Lightweight i18n helper adapted from xmanrui/dsh-im (MIT).
// Chinese (zh) is the identity language; English translations are provided for
// key user-facing strings when locale is switched to 'en'.

let currentLanguage = 'zh';

const EN = Object.freeze({
  '正在生成…': 'Generating…',
  '回答完成': 'Done',
  '内容较长，生成完成后将分段发送完整回答。': 'Response is long; full answer will be sent in parts once complete.',
  '⤵️ 最终结果见下方': '⤵️ Final result below',
  '已连接 Orca Bot，正在思考…': 'Connected to Orca Bot, thinking…',
  '运行中': 'Running',
  '已完成': 'Completed',
  '已停止': 'Stopped',
  '⚙️ 任务过程': '⚙️ Task Progress',
  '📋 过程详情': '📋 Process Details',
  '🛠️ 工具摘要（{count}）': '🛠️ Tool Summary ({count})',
  '💭 思考过程（{count}）': '💭 Thinking ({count})',
  '❓ 请补充信息{progress}': '❓ Input Needed{progress}',
  '✅ 已回答{progress}': '✅ Answered{progress}',
  '⏹ 提问已结束{progress}': '⏹ Question Closed{progress}',
  '选择 {number}': 'Select {number}',
  '✏️ 其他答案…': '✏️ Custom answer…',
  '✅ 已选择：{label}': '✅ Selected: {label}',
  '回答已提交，对话将继续。': 'Answer submitted. The conversation will continue.',
  '请输入你的回答。': 'Please enter your answer.',
  '🧪 验证卡片按钮': '🧪 Verify Card Callback',
  '授权已提交。请点击下方按钮；机器人真实收到回调后才会判定修复成功。': 'Authorization submitted. Click the button below to confirm card callbacks work.',
  '完成验证': 'Complete Verification',
  '🔙 返回菜单': '🔙 Back to Menu',
  '暂无标题': 'Untitled',
  '未设置': 'Not set',
});

export function normalizeLanguage(lang) {
  const normalized = typeof lang === 'string' ? lang.trim().toLowerCase() : '';
  if (!normalized || normalized === 'chinese' || /^zh(?:[-_].*)?$/u.test(normalized)) {
    return 'zh';
  }
  return 'en';
}

export function setImHostLanguage(lang) {
  currentLanguage = normalizeLanguage(lang);
  return currentLanguage;
}

export function getImHostLanguage() {
  return currentLanguage;
}

export function t(text, params) {
  if (typeof text !== 'string') return text;
  const translated = currentLanguage === 'zh' ? text : (EN[text] ?? text);
  if (params == null) return translated;
  return translated.replace(/\{(\w+)\}/g, (match, name) => (
    Object.hasOwn(params, name) ? String(params[name]) : match
  ));
}
