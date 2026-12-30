// Agent clients as Waymark shows them: one fixed colour per client kind (tab groups, colour dots, avatars) and a
// monogram instead of the vendor's logo. Shared by the desktop shell (file://) and the console (/assets/clients.js).
// Kinds follow DESIGN_0.9 1.1 (client.kind); anything unknown falls back to "unknown".
(function (root) {
  const KINDS = {
    'claude-code': { label: 'Claude Code', color: '#d97757', mono: 'CC' },
    'claude-desktop': { label: 'Claude Desktop', color: '#b8613a', mono: 'CD' },
    codex: { label: 'Codex', color: '#10a37f', mono: 'Cx' },
    cursor: { label: 'Cursor', color: '#4b5563', mono: 'Cu' },
    vscode: { label: 'VS Code', color: '#2f80ed', mono: 'VS' },
    workbuddy: { label: 'WorkBuddy', color: '#7c5cff', mono: 'WB' },
    'qwen-code': { label: 'Qwen Code', color: '#6552D1', mono: 'QC' },
    'gemini-cli': { label: 'Gemini CLI', color: '#2761B2', mono: 'GC' },
    'kiro': { label: 'Kiro', color: '#8249BC', mono: 'Ki' },
    'antigravity': { label: 'Antigravity', color: '#2857AA', mono: 'AG' },
    'zed': { label: 'Zed', color: '#3A6580', mono: 'Ze' },
    'copilot-cli': { label: 'GitHub Copilot CLI', color: '#404858', mono: 'GH' },
    'opencode': { label: 'OpenCode', color: '#444B5A', mono: 'OC' },
    'windsurf': { label: 'Windsurf', color: '#13706C', mono: 'Wi' },
    'kimi-cli': { label: 'Kimi Code CLI', color: '#32425A', mono: 'Ki' },
    qoder: { label: 'Qoder CLI', color: '#207450', mono: 'Qo' },
    'lm-studio': { label: 'LM Studio', color: '#6553AE', mono: 'LM' },
    'qwen-work': { label: 'QwenWork', color: '#5045BB', mono: 'QW' },
    'cherry-studio': { label: 'Cherry Studio', color: '#BE3653', mono: 'CS' },
    'trae': { label: 'TRAE', color: '#167552', mono: 'Tr' },
    'codebuddy': { label: 'CodeBuddy', color: '#315ECD', mono: 'CB' },
    'cline': { label: 'Cline', color: '#435671', mono: 'Cl' },
    cli: { label: 'Waymark CLI', color: '#64748b', mono: '>_' },
    unknown: { label: 'AI', color: '#94a3b8', mono: 'AI' }
  };
  /** Waymark itself, when a schedule runs (src/schedules/browser.ts). People know it by the page of the schedules. */
  const SCHEDULER = 'Waymark Scheduler';
  const ORDER = ['claude-code', 'codex', 'cursor', 'vscode', 'workbuddy', 'claude-desktop', 'qwen-code', 'gemini-cli', 'kiro', 'antigravity', 'zed', 'copilot-cli', 'opencode', 'windsurf', 'kimi-cli', 'qoder', 'lm-studio', 'qwen-work', 'cherry-studio', 'trae', 'codebuddy', 'cline', 'cli', 'unknown'];
  const meta = kind => KINDS[kind] || KINDS.unknown;
  /** The client of a task, a tab or a help request: { kind, label } with the label the server gave, else ours. */
  const scheduled = client => client?.label === SCHEDULER;
  const label = client => (client && (scheduled(client) ? root.WaymarkI18n?.t('定时任务') : client.label)) || meta(client && client.kind).label;
  const color = client => meta(client && (client.kind || client)).color;
  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  /** A round monogram in the client's colour (size in px). */
  function avatar(client, size = 20) {
    const kind = client && (client.kind || client);
    const m = meta(kind);
    return `<span class="cl-av" style="--c:${m.color};width:${size}px;height:${size}px;font-size:${Math.round(size * 0.42)}px" title="${esc(label(client && client.kind ? client : { kind }))}" translate="no">${esc(m.mono)}</span>`;
  }
  // Site avatars: the first letter of the host on a colour derived from it (no network request for favicons).
  const SITE_COLORS = ['#5b5bd6', '#0f9d76', '#d9822b', '#c2417a', '#2f80ed', '#7c5cff', '#b45309', '#0e7490'];
  function host(url) { try { return new URL(url.includes('://') ? url : 'https://' + url).hostname.replace(/^www\./, ''); } catch { return String(url || ''); } }
  function siteColor(name) { let h = 0; for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return SITE_COLORS[h % SITE_COLORS.length]; }
  function siteAvatar(url, size = 20) {
    const name = host(url) || '?';
    return `<span class="site-av" style="--c:${siteColor(name)};width:${size}px;height:${size}px;font-size:${Math.round(size * 0.5)}px" title="${esc(name)}" translate="no">${esc(name[0].toUpperCase())}</span>`;
  }
  root.WaymarkClients = { KINDS, ORDER, meta, label, scheduled, color, avatar, host, siteColor, siteAvatar };
})(typeof window !== 'undefined' ? window : globalThis);
