/**
 * 订阅额度圆环 — 左侧边栏底部指示器（渲染层模块）
 *
 * 在左侧边栏底部（.sidebar-footer）挂一个圆环：
 *   - 外圈上半弧 = 5 小时额度剩余，下半弧 = 每周额度剩余；灰色 = 已消耗，主题色 = 剩余
 *   - 环心为四角星标记（剩余偏低时改用警告/错误色）；数据缺失 / 加载中 / 刷新失败（过期）时显示 --
 *   - 悬停弹出提示（各窗口剩余百分比 + 重置时间，带状态色点）
 *   - 点击圆环打开详情卡片（进度条 + 重置倒计时 + 刷新按钮；OpenCode Go 还有「每月限额」）
 *   - 只在主进程判定「当前模型属于 Codex 或 OpenCode Go 订阅供应商」时显示
 *
 * 性能策略：
 *   - 不常驻轮询：模型标签由 MutationObserver 事件感知（requestAnimationFrame 合并），
 *     仅保留 15 秒低频 DOM 兜底同步；额度快照按 refreshSeconds 定时同步，网络刷新由主进程判断。
 *   - 倒计时完全本地计算，只在详情卡片打开或提示悬停/聚焦时每秒更新文本节点，空闲时无计时器。
 *   - 窗口隐藏或侧栏折叠不可见时暂停倒计时与轮询；恢复可见后再同步一次。
 *   - 卡片 DOM 只构建一次，后续原地更新文本/属性；卸载时释放观察器、计时器、事件监听和 DOM。
 */

const ARC_FULL = 100;
const FALLBACK_DISCOVERY_MS = 15_000;
const REFRESH_RETRY_MIN_MS = 1_000;
const REFRESH_RETRY_MAX_MS = 4_000;
const POLL_FAILURE_RETRY_MS = 5_000;
const FORCE_REFRESH_GUARD_MS = 2_500;
const CARD_TICK_MS = 1_000;
const MAX_LABEL_TARGETS = 16;

const STRINGS = {
  zh: {
    session: "5 小时限额",
    week: "每周限额",
    month: "每月限额",
    tip: (label, p, reset) => `${label} · 剩余 ${p}${reset ? ` · ${reset}` : ""}`,
    aria: (title, s, w, m) =>
      `${title}：${[
        s ? `5 小时限额剩余 ${s}` : "",
        w ? `每周限额剩余 ${w}` : "",
        m ? `每月限额剩余 ${m}` : "",
      ]
        .filter(Boolean)
        .join("，")}`,
    ariaLoading: (title) => `${title}：正在读取…`,
    loading: "正在读取额度…",
    titleCodex: "Codex 额度",
    titleOpenCode: "OpenCode Go 额度",
    resetInMinutes: (m) => `${m} 分钟后重置`,
    resetInHours: (h, m) => `${h} 小时 ${m} 分后重置`,
    resetInDays: (d, h) => `${d} 天 ${h} 小时后重置`,
    resetting: "即将重置",
    updatedAt: (t) => `更新于 ${t}`,
    refreshing: "刷新中…",
    refresh: "刷新",
    close: "关闭",
    refreshFailed: "上次刷新失败，显示的是缓存读数",
    used: (p) => `已用 ${p}`,
    plan: (p) => `套餐：${p}`,
    noAuth: "未找到 Codex 登录凭据（~/.codex/auth.json）",
    noKey: "未设置 OpenCode Go 密钥（在插件设置里填写一次，自动加密保存）",
    unauthorized: "凭据已失效或无权访问，请重新登录 / 检查密钥",
    network: "网络错误，暂时无法读取额度",
    malformed: "额度数据格式异常",
    unknown: "暂时无法读取额度",
    http: (code) => `请求失败（HTTP ${code}）`,
  },
  en: {
    session: "5-hour limit",
    week: "Weekly limit",
    month: "Monthly limit",
    tip: (label, p, reset) => `${label} · ${p} left${reset ? ` · ${reset}` : ""}`,
    aria: (title, s, w, m) =>
      `${title}: ${[
        s ? `5-hour limit ${s} left` : "",
        w ? `weekly limit ${w} left` : "",
        m ? `monthly limit ${m} left` : "",
      ]
        .filter(Boolean)
        .join(", ")}`,
    ariaLoading: (title) => `${title}: loading…`,
    loading: "Reading quota…",
    titleCodex: "Codex quota",
    titleOpenCode: "OpenCode Go quota",
    resetInMinutes: (m) => `resets in ${m}m`,
    resetInHours: (h, m) => `resets in ${h}h ${m}m`,
    resetInDays: (d, h) => `resets in ${d}d ${h}h`,
    resetting: "resetting",
    updatedAt: (t) => `Updated ${t}`,
    refreshing: "Refreshing…",
    refresh: "Refresh",
    close: "Close",
    refreshFailed: "Last refresh failed; showing cached readings",
    used: (p) => `${p} used`,
    plan: (p) => `Plan: ${p}`,
    noAuth: "No Codex credentials found (~/.codex/auth.json)",
    noKey: "OpenCode Go API key is not set (enter it once in plugin settings; it is encrypted automatically)",
    unauthorized: "Credentials expired or rejected — sign in again / check key",
    network: "Network error — cannot read quota right now",
    malformed: "Unexpected quota response",
    unknown: "Quota unavailable right now",
    http: (code) => `Request failed (HTTP ${code})`,
  },
};

const CSS = `
.cqr-widget{position:relative;display:none;flex:0 0 auto;align-items:center;margin-left:2px}
.cqr-widget[data-state="ready"],.cqr-widget[data-state="loading"],.cqr-widget[data-state="error"]{display:inline-flex}
.cqr-ring-btn{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;padding:0;margin:0;border:0;border-radius:999px;background:transparent;color:var(--ds-text-secondary,#8b93a1);cursor:pointer;font:inherit;transition:background .18s ease,color .18s ease,transform .18s ease}
.cqr-ring-btn:hover{background:color-mix(in oklab,currentColor 10%,transparent);color:var(--ds-text-primary,#fff)}
.cqr-ring-btn:active{transform:scale(.95)}
.cqr-ring-btn:focus-visible{outline:1px solid var(--ds-focus,#526fff);outline-offset:1px}
.cqr-ring{display:block;overflow:visible}
.cqr-ring-track{fill:none;stroke:color-mix(in oklab,currentColor 16%,transparent);stroke-width:2.8;stroke-linecap:round}
.cqr-arc{fill:none;stroke-width:2.8;stroke-linecap:round;stroke-dasharray:100 100;stroke-dashoffset:100;transition:stroke-dashoffset .55s cubic-bezier(.22,1,.36,1),stroke .25s ease,opacity .25s ease}
.cqr-arc[data-tone="ok"]{stroke:var(--ds-accent,#8ab4ff)}
.cqr-arc[data-tone="warning"]{stroke:var(--ds-warning,#fbbf24)}
.cqr-arc[data-tone="critical"]{stroke:var(--ds-error,#fb7185)}
.cqr-spark{fill:currentColor;opacity:.55;transition:opacity .18s ease,fill .25s ease}
.cqr-ring-btn:hover .cqr-spark{opacity:.95}
.cqr-widget[data-tone="warning"] .cqr-spark{fill:var(--ds-warning,#fbbf24);opacity:.85}
.cqr-widget[data-tone="critical"] .cqr-spark{fill:var(--ds-error,#fb7185);opacity:.95}
.cqr-pct{display:none;fill:var(--ds-text-secondary,#9da5b4);font-size:8.4px;font-weight:700;font-variant-numeric:tabular-nums;text-anchor:middle;dominant-baseline:central;pointer-events:none}
.cqr-widget[data-state="loading"] .cqr-pct,.cqr-widget[data-state="error"] .cqr-pct,.cqr-widget[data-stale="true"] .cqr-pct{display:block}
.cqr-widget[data-state="loading"] .cqr-ring{animation:cqr-pulse 1.35s ease-in-out infinite}
.cqr-widget[data-state="loading"] .cqr-spark,.cqr-widget[data-state="error"] .cqr-spark,.cqr-widget[data-stale="true"] .cqr-spark{display:none}
.cqr-widget[data-stale="true"] .cqr-arc{opacity:.35}
.cqr-widget[data-state="error"] .cqr-ring-track{stroke:var(--ds-error,#fb7185);opacity:.4}
.cqr-widget[data-paused="true"] .cqr-ring{animation-play-state:paused}
.cqr-widget[data-paused="true"] .cqr-arc{transition:none}
@keyframes cqr-pulse{0%,100%{opacity:.35}50%{opacity:.85}}
.cqr-tip{display:none;position:absolute;right:-2px;bottom:calc(100% + 8px);z-index:600;padding:10px 12px;border-radius:12px;background:var(--ds-bg-elevated-opaque,#2b2b2e);border:1px solid color-mix(in oklab,var(--ds-text-primary,#fff) 12%,transparent);box-shadow:0 12px 30px rgba(0,0,0,.4);color:var(--ds-text-primary,#fff);font-size:12.5px;font-weight:600;line-height:1.6;white-space:nowrap;pointer-events:none;text-align:left}
.cqr-widget:hover .cqr-tip,.cqr-widget:focus-within .cqr-tip{display:block}
.cqr-tip-line{display:flex;align-items:center;gap:8px}
.cqr-tip-line+.cqr-tip-line{margin-top:3px}
.cqr-tip-line::before{content:"";flex:0 0 auto;width:7px;height:7px;border-radius:999px;background:var(--cqr-tone,#8b93a1);box-shadow:0 0 7px color-mix(in oklab,var(--cqr-tone,#8b93a1) 60%,transparent)}
.cqr-tip-line[data-tone="ok"]{--cqr-tone:var(--ds-accent,#8ab4ff)}
.cqr-tip-line[data-tone="warning"]{--cqr-tone:var(--ds-warning,#fbbf24)}
.cqr-tip-line[data-tone="critical"]{--cqr-tone:var(--ds-error,#fb7185)}
.cqr-tip-line:empty{display:none}
.cqr-tip-stale{margin-top:5px;padding-top:5px;border-top:1px solid color-mix(in oklab,var(--ds-text-primary,#fff) 10%,transparent);color:var(--ds-warning,#fbbf24);font-size:11px;font-weight:500;white-space:normal;max-width:260px}
.cqr-tip-stale:empty{display:none}
.cqr-card{position:fixed;z-index:650;min-width:292px;max-width:340px;padding:14px 16px 12px;border-radius:14px;background:linear-gradient(180deg,color-mix(in oklab,var(--ds-bg-elevated-opaque,#2b2b2e) 94%,#fff 6%),var(--ds-bg-elevated-opaque,#2b2b2e));border:1px solid color-mix(in oklab,var(--ds-text-primary,#fff) 12%,transparent);box-shadow:0 18px 44px rgba(0,0,0,.45),inset 0 1px 0 color-mix(in oklab,#fff 8%,transparent);color:var(--ds-text-primary,#fff);font-size:12.5px;line-height:1.45;text-align:left}
.cqr-card-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:2px;font-weight:650;font-size:13.5px;letter-spacing:.1px}
.cqr-card-title{display:inline-flex;align-items:center;gap:8px;min-width:0}
.cqr-card-badge{flex:0 0 auto;width:11px;height:11px;border-radius:999px;background:conic-gradient(from 170deg,#34d399 0 34%,transparent 34% 66%,#38bdf8 66% 100%);box-shadow:0 0 9px rgba(52,211,153,.4)}
.cqr-card-close{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:999px;background:transparent;color:var(--ds-text-secondary,#9da5b4);cursor:pointer;font:inherit;font-size:12px;font-weight:500;transition:background .15s ease,color .15s ease}
.cqr-card-close:hover{color:var(--ds-text-primary,#fff);background:color-mix(in oklab,currentColor 12%,transparent)}
.cqr-card-row{margin:12px 0 0}
.cqr-card-row[data-tone="ok"]{--cqr-tone:var(--ds-accent,#8ab4ff)}
.cqr-card-row[data-tone="warning"]{--cqr-tone:var(--ds-warning,#fbbf24)}
.cqr-card-row[data-tone="critical"]{--cqr-tone:var(--ds-error,#fb7185)}
.cqr-card-row-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:6px}
.cqr-card-row-label{color:var(--ds-text-secondary,#9da5b4);font-size:12px;font-weight:500}
.cqr-card-row-value{font-weight:650;font-size:14px;font-variant-numeric:tabular-nums;letter-spacing:.2px}
.cqr-card-track{height:7px;border-radius:999px;background:color-mix(in oklab,var(--ds-text-primary,#fff) 10%,transparent);box-shadow:inset 0 1px 2px rgba(0,0,0,.25);overflow:hidden}
.cqr-card-fill{height:100%;border-radius:999px;background:linear-gradient(90deg,var(--cqr-tone,#8ab4ff),color-mix(in oklab,var(--cqr-tone,#8ab4ff) 68%,#fff 32%));box-shadow:0 0 10px color-mix(in oklab,var(--cqr-tone,#8ab4ff) 45%,transparent);transition:width .5s cubic-bezier(.22,1,.36,1)}
.cqr-card-meta{display:flex;justify-content:space-between;gap:12px;margin-top:6px;color:var(--ds-text-secondary,#9da5b4);font-size:11px;font-variant-numeric:tabular-nums}
.cqr-card-plan{margin-top:10px;padding-top:9px;border-top:1px solid color-mix(in oklab,var(--ds-text-primary,#fff) 8%,transparent);color:var(--ds-text-secondary,#9da5b4);font-size:11px}
.cqr-card-note{margin:12px 0 4px;color:var(--ds-text-secondary,#9da5b4)}
.cqr-card-error{margin:12px 0 4px;color:#fbbf24}
.cqr-card-row[hidden],.cqr-card-plan[hidden],.cqr-card-note[hidden],.cqr-card-error[hidden]{display:none}
.cqr-card-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:12px;color:var(--ds-text-secondary,#9da5b4);font-size:11px}
.cqr-card-updated{font-variant-numeric:tabular-nums}
.cqr-card-refresh{padding:3px 11px;border-radius:999px;border:1px solid color-mix(in oklab,var(--ds-text-primary,#fff) 12%,transparent);background:color-mix(in oklab,var(--ds-text-primary,#fff) 5%,transparent);color:inherit;cursor:pointer;font:inherit;font-weight:500;transition:background .15s ease,color .15s ease,border-color .15s ease}
.cqr-card-refresh:hover{color:var(--ds-text-primary,#fff);background:color-mix(in oklab,var(--ds-text-primary,#fff) 12%,transparent);border-color:color-mix(in oklab,var(--ds-text-primary,#fff) 20%,transparent)}
`;

let piRef = null;
let disposed = true;
let lifecycle = 0;
let root = null;
let refs = {};
let styleEl = null;
let pollTimer = null;
let tickTimer = null;
let discoveryTimer = null;
let labelRaf = 0;
let polling = false;
let lastRes = null;
let lastSig = "";
let lastRequestedLabel = null;
let retryDelay = REFRESH_RETRY_MIN_MS;
let lastForceAt = 0;
let hovered = false;
let inViewport = true;
let labelObserver = null;
let labelVisibilityObserver = null;
let footerObserver = null;
let visibilityObserver = null;
let observedFooter = null;
let observedLabelTargets = [];
let observedLabelChips = [];

let cardLayer = null;
let cardEl = null;
let cardRefs = null;
let onDocPointer = null;
let onDocKey = null;
let onResize = null;

// ── 文案与小工具 ──────────────────────────────────────────────────────────────

function pickLocale() {
  const lang = String(document.documentElement?.lang ?? "").toLowerCase();
  if (lang.startsWith("zh")) return STRINGS.zh;
  const nav = String(navigator?.language ?? "").toLowerCase();
  return nav.startsWith("zh") ? STRINGS.zh : STRINGS.en;
}

function t() {
  return pickLocale();
}

function titleFor(s, res) {
  return res && res.kind === "opencode" ? s.titleOpenCode : s.titleCodex;
}

function clamp01(v) {
  return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
}

function pct(value) {
  const n = Math.max(0, Math.min(100, Number(value) || 0));
  const r = Math.round(n * 10) / 10;
  return `${Number.isInteger(r) ? r : r.toFixed(1)}%`;
}

function toneFor(remaining) {
  if (remaining <= 10) return "critical";
  if (remaining <= 25) return "warning";
  return "ok";
}

function remainingOf(meter) {
  return meter && typeof meter.remaining === "number" && Number.isFinite(meter.remaining) ? meter.remaining : null;
}

function untilText(iso, s) {
  if (!iso) return "";
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "";
  const delta = at - Date.now();
  if (delta <= 0) return s.resetting;
  const minutes = Math.round(delta / 60000);
  if (minutes < 60) return s.resetInMinutes(Math.max(1, minutes));
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return s.resetInHours(hours, minutes % 60);
  return s.resetInDays(Math.floor(hours / 24), hours % 24);
}

function errorText(s, res) {
  const status = res?.status ?? "";
  if (status === "no-auth") return s.noAuth;
  if (status === "no-key") return s.noKey;
  if (status === "unauthorized") return s.unauthorized;
  if (status === "network") return s.network;
  if (status === "malformed") return s.malformed;
  if (status === "http") {
    const code = String(res?.error ?? "").replace(/^HTTP\s*/i, "");
    return code ? s.http(code) : s.unknown;
  }
  return s.unknown;
}

function formatTime(ts) {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return "";
  }
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function setText(node, text) {
  if (!node) return;
  const value = String(text ?? "");
  if (node.textContent !== value) node.textContent = value;
}

function setAttr(node, name, value) {
  if (!node) return;
  if (value === null || value === undefined || value === "") {
    if (node.hasAttribute(name)) node.removeAttribute(name);
    return;
  }
  const next = String(value);
  if (node.getAttribute(name) !== next) node.setAttribute(name, next);
}

function setStyle(node, prop, value) {
  if (!node) return;
  if (node.style[prop] !== value) node.style[prop] = value;
}

// ── 读取输入框里当前显示的模型名 ───────────────────────────────────────────────

function readModelLabel() {
  const nodes = document.querySelectorAll(".composer-model-thinking-chip .composer-model-thinking-model");
  for (const node of nodes) {
    const text = (node.textContent || "").trim();
    if (!text) continue;
    if (node.getClientRects && node.getClientRects().length === 0) continue;
    return text;
  }
  return "";
}

// ── 圆环 DOM ─────────────────────────────────────────────────────────────────

function buildRoot() {
  root = document.createElement("div");
  root.className = "cqr-widget";
  root.setAttribute("data-state", "hidden");
  const spark =
    '<path class="cqr-spark" d="M14 8.8C14.5 12 16 13.5 19.2 14C16 14.5 14.5 16 14 19.2C13.5 16 12 14.5 8.8 14C12 13.5 13.5 12 14 8.8Z"></path>';
  root.innerHTML =
    '<button type="button" class="cqr-ring-btn">' +
    '<svg class="cqr-ring" viewBox="0 0 28 28" width="28" height="28" aria-hidden="true" focusable="false">' +
    '<path class="cqr-ring-track" d="M4.15 11.36 A10.2 10.2 0 0 1 23.85 11.36"></path>' +
    '<path class="cqr-ring-track" d="M4.15 16.64 A10.2 10.2 0 0 0 23.85 16.64"></path>' +
    '<path class="cqr-arc cqr-arc-session" pathLength="100" d="M4.15 11.36 A10.2 10.2 0 0 1 23.85 11.36"></path>' +
    '<path class="cqr-arc cqr-arc-week" pathLength="100" d="M4.15 16.64 A10.2 10.2 0 0 0 23.85 16.64"></path>' +
    spark +
    '<text class="cqr-pct" x="14" y="14">--</text>' +
    "</svg>" +
    "</button>" +
    '<div class="cqr-tip" role="tooltip"><div class="cqr-tip-line cqr-tip-session"></div><div class="cqr-tip-line cqr-tip-week"></div><div class="cqr-tip-line cqr-tip-month"></div><div class="cqr-tip-stale"></div></div>';
  refs = {
    btn: root.querySelector(".cqr-ring-btn"),
    arcSession: root.querySelector(".cqr-arc-session"),
    arcWeek: root.querySelector(".cqr-arc-week"),
    pct: root.querySelector(".cqr-pct"),
    tip: root.querySelector(".cqr-tip"),
    session: root.querySelector(".cqr-tip-session"),
    week: root.querySelector(".cqr-tip-week"),
    month: root.querySelector(".cqr-tip-month"),
    stale: root.querySelector(".cqr-tip-stale"),
  };
  refs.btn.addEventListener("click", onRingClick);
  root.addEventListener("mouseenter", onTipEnter);
  root.addEventListener("mouseleave", onTipLeave);
  root.addEventListener("focusin", onTipFocus);
  root.addEventListener("focusout", onTipBlur);
}

function mount() {
  if (!root || disposed) return;
  const footer = document.querySelector(".sidebar-footer");
  if (!footer) return;
  if (root.parentElement !== footer) footer.appendChild(root);
  if (footerObserver && observedFooter !== footer) {
    footerObserver.disconnect();
    observedFooter = footer;
    footerObserver.observe(footer, { childList: true });
  }
}

// ── DOM 观察器与事件驱动 ─────────────────────────────────────────────────────

function observeLabelTargets() {
  if (disposed || !labelObserver) return;
  const chips = Array.from(document.querySelectorAll(".composer-model-thinking-chip")).slice(0, MAX_LABEL_TARGETS);
  const targets = [];
  const seen = new Set();
  for (const chip of chips) {
    const target = chip.parentElement || chip;
    if (!target || seen.has(target)) continue;
    seen.add(target);
    targets.push(target);
  }
  if (!targets.length) {
    if (observedLabelChips.length || observedLabelTargets.length) {
      labelObserver.disconnect();
      labelVisibilityObserver?.disconnect();
      observedLabelChips = [];
      observedLabelTargets = [];
    }
    return;
  }
  const sameChips =
    chips.length === observedLabelChips.length && chips.every((node, i) => node === observedLabelChips[i]);
  const sameTargets =
    targets.length === observedLabelTargets.length && targets.every((node, i) => node === observedLabelTargets[i]);
  if (sameChips && sameTargets) return;
  labelObserver.disconnect();
  for (const target of targets) {
    labelObserver.observe(target, { subtree: true, childList: true, characterData: true });
  }
  if (labelVisibilityObserver) {
    labelVisibilityObserver.disconnect();
    for (const chip of chips) labelVisibilityObserver.observe(chip);
  }
  observedLabelTargets = targets;
  observedLabelChips = chips;
}

function onLabelIntersection() {
  // 会话/工作面板切换可能只改变可见性而不改文字：可见标签变化时同样触发同步
  onLabelMutations();
}

function onLabelMutations() {
  if (disposed || document.hidden || labelRaf) return;
  labelRaf = requestAnimationFrame(() => {
    labelRaf = 0;
    if (!disposed) syncModelLabel();
  });
}

function onFooterMutations() {
  if (disposed) return;
  if (root && observedFooter && root.parentElement !== observedFooter) observedFooter.appendChild(root);
}

function onVisibilityIntersection(entries) {
  if (disposed) return;
  const entry = entries[entries.length - 1];
  if (!entry) return;
  const next = !!entry.isIntersecting;
  if (next === inViewport) return;
  inViewport = next;
  updatePaused();
  ensureTick();
}

function updatePaused() {
  if (!root) return;
  const paused = disposed || document.hidden || !inViewport;
  setAttr(root, "data-paused", paused ? "true" : null);
}

// ── 轮询与调度（事件驱动 + 低频兜底） ─────────────────────────────────────────

function clearPollTimer() {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function schedulePoll(delay) {
  clearPollTimer();
  if (disposed || !piRef || document.hidden) return;
  const wait = Math.max(0, Number.isFinite(delay) ? delay : 0);
  pollTimer = setTimeout(() => {
    pollTimer = null;
    void poll();
  }, wait);
}

function scheduleAfterResponse(res) {
  if (disposed || document.hidden) return;
  if (res && res.refreshing) {
    schedulePoll(retryDelay);
    retryDelay = Math.min(REFRESH_RETRY_MAX_MS, Math.round(retryDelay * 1.5));
    return;
  }
  retryDelay = REFRESH_RETRY_MIN_MS;
  if (!res || res.active !== true || res.status === "hidden") {
    // 隐藏态不轮询，模型切换由 MutationObserver / 低频兜底发现。
    clearPollTimer();
    return;
  }
  const secs = Math.max(15, Math.min(3600, Number(res.refreshSeconds) || 60));
  const age = res.lastAttemptAt ? Math.max(0, Date.now() - res.lastAttemptAt) : 0;
  schedulePoll(Math.max(1_000, secs * 1000 - age));
}

function pollNow() {
  clearPollTimer();
  if (disposed || polling || !piRef || document.hidden) return;
  void poll();
}

async function poll() {
  if (disposed || polling || !piRef || document.hidden) return;
  polling = true;
  const generation = lifecycle;
  const label = readModelLabel();
  lastRequestedLabel = label;
  let res;
  let ok = true;
  try {
    res = await piRef.dispatch("plugin.call", { method: "quota.get", args: { modelLabel: label } });
  } catch {
    ok = false;
  }
  polling = false;
  if (disposed || generation !== lifecycle) return;
  if (!ok) {
    // 调用偶发失败时保留上一次画面，稍后重试
    schedulePoll(POLL_FAILURE_RETRY_MS);
    return;
  }
  if (document.hidden) return;
  const currentLabel = readModelLabel();
  if (currentLabel !== label) {
    // 请求期间模型已切换：丢弃旧快照，立即按新模型重新同步
    schedulePoll(0);
    return;
  }
  apply(res);
  scheduleAfterResponse(res);
}

function syncModelLabel() {
  if (disposed || !piRef || document.hidden) return;
  observeLabelTargets();
  const label = readModelLabel();
  if (label === lastRequestedLabel) return;
  lastRequestedLabel = label;
  if (polling) return; // 当前请求结束后会检测到标签变化并重新同步
  pollNow();
}

function discover() {
  if (disposed || document.hidden) return;
  mount();
  observeLabelTargets();
  if (polling) return;
  const label = readModelLabel();
  if (label !== lastRequestedLabel) {
    lastRequestedLabel = label;
    pollNow();
  }
}

function startDiscovery() {
  if (disposed || discoveryTimer) return;
  discoveryTimer = setInterval(discover, FALLBACK_DISCOVERY_MS);
}

function stopDiscovery() {
  if (discoveryTimer) {
    clearInterval(discoveryTimer);
    discoveryTimer = null;
  }
}

// ── 与主进程交互 ──────────────────────────────────────────────────────────────

async function requestRefresh() {
  if (disposed || !piRef) return;
  const now = Date.now();
  if (now - lastForceAt < FORCE_REFRESH_GUARD_MS) return;
  lastForceAt = now;
  clearPollTimer();
  const generation = lifecycle;
  try {
    await piRef.dispatch("plugin.call", { method: "quota.refresh", args: { modelLabel: readModelLabel() } });
  } catch {
    // 忽略，下一次同步会带回状态
  }
  if (disposed || generation !== lifecycle) return;
  retryDelay = REFRESH_RETRY_MIN_MS;
  schedulePoll(1_000);
}

// ── 应用快照到界面 ────────────────────────────────────────────────────────────

function setArc(arcEl, meter) {
  if (!arcEl) return;
  const rem = remainingOf(meter);
  if (rem === null) {
    setAttr(arcEl, "data-tone", null);
    setStyle(arcEl, "strokeDashoffset", String(ARC_FULL));
    return;
  }
  setAttr(arcEl, "data-tone", toneFor(rem));
  setStyle(arcEl, "strokeDashoffset", String(ARC_FULL * (1 - clamp01(rem / 100))));
}

function setTipLine(lineEl, meter, label, s) {
  if (!lineEl) return;
  const rem = remainingOf(meter);
  if (rem === null) {
    setText(lineEl, "");
    setAttr(lineEl, "data-tone", null);
    return;
  }
  setText(lineEl, s.tip(label, pct(rem), untilText(meter.resetsAt, s)));
  setAttr(lineEl, "data-tone", toneFor(rem));
}

function renderRing(s, res) {
  const title = titleFor(s, res);
  const meters = res.meters ?? null;
  if (res.status === "ready" && meters && (meters.session || meters.week || meters.month)) {
    const session = meters.session ?? null;
    const week = meters.week ?? null;
    const month = meters.month ?? null;
    const remainings = [session?.remaining, week?.remaining, month?.remaining].filter(
      (v) => typeof v === "number" && Number.isFinite(v),
    );
    const worst = remainings.length ? Math.min(...remainings) : 100;
    const stale = !!res.error;
    setAttr(root, "data-state", "ready");
    setAttr(root, "data-tone", toneFor(worst));
    setAttr(root, "data-stale", stale ? "true" : null);
    setArc(refs.arcSession, session);
    setArc(refs.arcWeek, week);
    setText(refs.pct, "--");
    const parts = [];
    const addPart = (label, meter) => {
      const rem = remainingOf(meter);
      if (rem === null) return;
      const reset = untilText(meter.resetsAt, s);
      parts.push(`${label} ${pct(rem)}${reset ? `，${reset}` : ""}`);
    };
    addPart(s.session, session);
    addPart(s.week, week);
    addPart(s.month, month);
    setAttr(
      refs.btn,
      "aria-label",
      parts.length ? `${title}：${parts.join("；")}${stale ? `（${s.refreshFailed}）` : ""}` : `${title}: --`,
    );
  } else if (res.status === "loading") {
    setAttr(root, "data-state", "loading");
    setAttr(root, "data-tone", null);
    setAttr(root, "data-stale", null);
    setArc(refs.arcSession, null);
    setArc(refs.arcWeek, null);
    setText(refs.pct, "--");
    setAttr(refs.btn, "aria-label", s.ariaLoading(title));
  } else {
    setAttr(root, "data-state", "error");
    setAttr(root, "data-tone", null);
    setAttr(root, "data-stale", null);
    setArc(refs.arcSession, null);
    setArc(refs.arcWeek, null);
    setText(refs.pct, "--");
    const msg = errorText(s, res);
    setAttr(refs.btn, "aria-label", `${title}: ${msg}`);
  }
}

function renderTip(s, res) {
  const active = res && res.active === true && res.status !== "hidden";
  if (!active) {
    setTipLine(refs.session, null, "", s);
    setTipLine(refs.week, null, "", s);
    setTipLine(refs.month, null, "", s);
    setText(refs.stale, "");
    return;
  }
  const meters = res.meters ?? null;
  if (res.status === "ready" && meters && (meters.session || meters.week || meters.month)) {
    setTipLine(refs.session, meters.session ?? null, s.session, s);
    setTipLine(refs.week, meters.week ?? null, s.week, s);
    setTipLine(refs.month, meters.month ?? null, s.month, s);
    setText(refs.stale, res.error ? s.refreshFailed : "");
  } else if (res.status === "loading") {
    setTipLine(refs.week, null, "", s);
    setTipLine(refs.month, null, "", s);
    setTipLine(refs.session, null, "", s);
    setText(refs.session, s.loading);
    setText(refs.stale, "");
  } else {
    setTipLine(refs.week, null, "", s);
    setTipLine(refs.month, null, "", s);
    setTipLine(refs.session, null, "", s);
    setText(refs.session, errorText(s, res));
    setText(refs.stale, "");
  }
}

function snapshotSignature(res) {
  const meters = res?.meters ?? {};
  const meterSig = ["session", "week", "month"]
    .map((key) => {
      const m = meters[key];
      return m ? `${m.remaining}/${m.used}/${m.resetsAt ?? ""}` : "";
    })
    .join(",");
  return [
    res?.kind ?? "",
    res?.status ?? "",
    res?.plan ?? "",
    res?.fetchedAt ?? 0,
    res?.error ?? "",
    res?.refreshing ? 1 : 0,
    meterSig,
  ].join("|");
}

function apply(res) {
  lastRes = res ?? null;
  if (!res || res.active !== true || res.status === "hidden") {
    if (root && root.getAttribute("data-state") !== "hidden") {
      setAttr(root, "data-state", "hidden");
      setAttr(root, "data-tone", null);
      setAttr(root, "data-stale", null);
    }
    lastSig = "hidden";
    if (cardLayer) closeCard();
    return;
  }
  mount();
  const sig = snapshotSignature(res);
  if (sig === lastSig) return;
  lastSig = sig;
  const s = t();
  renderRing(s, res);
  renderTip(s, res);
  if (cardLayer) renderCard(s, res);
  ensureTick();
}

// ── 倒计时（完全本地计算，按需启动） ─────────────────────────────────────────

function shouldTick() {
  if (disposed || document.hidden || !inViewport || !root) return false;
  if (cardLayer) return true;
  return hovered || root.matches(":focus-within");
}

function ensureTick() {
  if (shouldTick()) {
    if (!tickTimer) tickTimer = setInterval(tickCountdowns, CARD_TICK_MS);
  } else {
    stopTick();
  }
}

function stopTick() {
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

function tickCountdowns() {
  if (!shouldTick()) {
    stopTick();
    return;
  }
  const s = t();
  if (cardLayer && lastRes) updateCardCountdowns(s);
  if (hovered || (root && root.matches(":focus-within"))) renderTip(s, lastRes);
}

function updateCardCountdowns(s) {
  if (!cardRefs || !lastRes || lastRes.status !== "ready" || !lastRes.meters) return;
  for (const key of ["session", "week", "month"]) {
    const row = cardRefs.rows[key];
    const meter = lastRes.meters[key];
    if (!row || row.row.hidden || !meter) continue;
    setText(row.resetEl, untilText(meter.resetsAt, s));
  }
}

// ── 详情卡片（点击圆环） ─────────────────────────────────────────────────────

function onRingClick(event) {
  event?.preventDefault?.();
  if (cardLayer) {
    closeCard();
    return;
  }
  openCard();
}

function positionCard() {
  if (!cardEl || !root) return;
  const rect = root.getBoundingClientRect();
  const margin = 10;
  const gap = 10;
  if (!rect.width || !rect.height) {
    cardEl.style.left = "auto";
    cardEl.style.top = "auto";
    cardEl.style.right = "16px";
    cardEl.style.bottom = "56px";
    return;
  }
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const cw = cardEl.offsetWidth || 280;
  const ch = cardEl.offsetHeight;
  // 水平：优先放在圆环右侧，其次左侧，最后夹在视口内
  let left;
  if (rect.right + gap + cw <= vw - margin) left = rect.right + gap;
  else if (rect.left - gap - cw >= margin) left = rect.left - gap - cw;
  else left = rect.right - cw;
  left = Math.max(margin, Math.min(left, Math.max(margin, vw - cw - margin)));
  cardEl.style.left = `${Math.round(left)}px`;
  cardEl.style.right = "auto";
  // 垂直：底边与圆环底边对齐，夹在视口内
  if (ch > 0) {
    const top = Math.max(margin, Math.min(rect.bottom - ch, Math.max(margin, vh - ch - margin)));
    cardEl.style.top = `${Math.round(top)}px`;
    cardEl.style.bottom = "auto";
  } else {
    cardEl.style.top = "auto";
    cardEl.style.bottom = `${Math.max(margin, vh - rect.top + gap)}px`;
  }
}

function positionTip() {
  if (!root || !refs?.tip) return;
  const tip = refs.tip;
  const rect = root.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const margin = 10;
  const gap = 8;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  tip.style.position = "fixed";
  tip.style.right = "auto";
  tip.style.bottom = "auto";
  const tw = tip.offsetWidth;
  const th = tip.offsetHeight;
  if (!tw || !th) return;
  const left = Math.max(margin, Math.min(rect.right - tw, Math.max(margin, vw - tw - margin)));
  let top = rect.top - th - gap;
  if (top < margin) top = rect.bottom + gap;
  top = Math.max(margin, Math.min(top, Math.max(margin, vh - th - margin)));
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
}

function onTipEnter() {
  hovered = true;
  renderTip(t(), lastRes);
  positionTip();
  ensureTick();
}

function onTipLeave() {
  hovered = false;
  ensureTick();
}

function onTipFocus() {
  renderTip(t(), lastRes);
  positionTip();
  ensureTick();
}

function onTipBlur() {
  ensureTick();
}

function buildCardRow(key) {
  const row = el("div", "cqr-card-row");
  row.setAttribute("data-cqr-row", key);
  row.hidden = true;
  const head = el("div", "cqr-card-row-head");
  const labelEl = el("span", "cqr-card-row-label");
  const valueEl = el("span", "cqr-card-row-value");
  head.append(labelEl, valueEl);
  const track = el("div", "cqr-card-track");
  const fill = el("div", "cqr-card-fill");
  track.append(fill);
  const meta = el("div", "cqr-card-meta");
  const usedEl = el("span", "cqr-card-used");
  const resetEl = el("span", "cqr-card-reset");
  meta.append(usedEl, resetEl);
  row.append(head, track, meta);
  return { row, labelEl, valueEl, fill, usedEl, resetEl };
}

function buildCardDom(layerEl) {
  cardEl = document.createElement("div");
  cardEl.className = "cqr-card";
  cardEl.setAttribute("role", "dialog");
  layerEl.append(cardEl);
  cardRefs = { rows: {} };

  const head = el("div", "cqr-card-head");
  const titleEl = el("span", "cqr-card-title");
  const badge = el("span", "cqr-card-badge");
  badge.setAttribute("aria-hidden", "true");
  const titleText = document.createTextNode("");
  titleEl.append(badge, titleText);
  const close = el("button", "cqr-card-close", "");
  close.type = "button";
  close.addEventListener("click", closeCard);
  head.append(titleEl, close);
  cardEl.append(head);
  cardRefs.titleText = titleText;
  cardRefs.close = close;

  for (const key of ["session", "week", "month"]) {
    const row = buildCardRow(key);
    cardEl.append(row.row);
    cardRefs.rows[key] = row;
  }

  const plan = el("div", "cqr-card-plan");
  plan.hidden = true;
  cardEl.append(plan);
  cardRefs.plan = plan;

  const error = el("div", "cqr-card-error");
  error.hidden = true;
  cardEl.append(error);
  cardRefs.error = error;

  const note = el("div", "cqr-card-note");
  note.hidden = true;
  cardEl.append(note);
  cardRefs.note = note;

  const foot = el("div", "cqr-card-foot");
  const updated = el("span", "cqr-card-updated");
  const refresh = el("button", "cqr-card-refresh");
  refresh.type = "button";
  refresh.addEventListener("click", () => {
    void requestRefresh();
  });
  foot.append(updated, refresh);
  cardEl.append(foot);
  cardRefs.updated = updated;
  cardRefs.refresh = refresh;
}

function renderCard(s, res) {
  if (!cardEl || !cardRefs) return;
  const title = titleFor(s, res);
  setAttr(cardEl, "aria-label", title);
  setText(cardRefs.titleText, title);
  setText(cardRefs.close, s.close);
  setText(cardRefs.refresh, s.refresh);

  const isReady = !!(res && res.status === "ready" && res.meters);
  for (const key of ["session", "week", "month"]) {
    const row = cardRefs.rows[key];
    if (!row) continue;
    const meter = isReady ? res.meters[key] : null;
    if (!meter) {
      row.row.hidden = true;
      continue;
    }
    row.row.hidden = false;
    setAttr(row.row, "data-tone", toneFor(meter.remaining));
    setText(row.labelEl, s[key]);
    setText(row.valueEl, pct(meter.remaining));
    setStyle(row.fill, "width", `${clamp01(meter.remaining / 100) * 100}%`);
    setText(row.usedEl, s.used(pct(meter.used)));
    setText(row.resetEl, untilText(meter.resetsAt, s));
  }

  const planText = isReady && res.plan ? s.plan(res.plan) : "";
  cardRefs.plan.hidden = !planText;
  if (planText) setText(cardRefs.plan, planText);

  if (isReady) {
    cardRefs.note.hidden = true;
    cardRefs.error.hidden = !res.error;
    if (res.error) setText(cardRefs.error, s.refreshFailed);
  } else if (res && res.status === "loading") {
    cardRefs.error.hidden = true;
    cardRefs.note.hidden = false;
    setText(cardRefs.note, s.loading);
  } else {
    cardRefs.note.hidden = true;
    cardRefs.error.hidden = false;
    setText(cardRefs.error, res ? errorText(s, res) : s.unknown);
  }

  let updatedText = "";
  if (isReady && res.fetchedAt) {
    updatedText = res.refreshing ? s.refreshing : s.updatedAt(formatTime(res.fetchedAt));
  }
  setText(cardRefs.updated, updatedText);
  positionCard();
}

function openCard() {
  if (cardLayer || !piRef) return;
  let layer;
  try {
    layer = piRef.ui.openLayer();
  } catch {
    return;
  }
  if (!layer || !layer.element) return;
  cardLayer = layer;
  buildCardDom(layer.element);
  positionCard();

  onDocPointer = (ev) => {
    const target = ev.target;
    if (cardEl && target instanceof Node && cardEl.contains(target)) return;
    if (root && target instanceof Node && root.contains(target)) return;
    closeCard();
  };
  onDocKey = (ev) => {
    if (ev.key === "Escape") closeCard();
  };
  document.addEventListener("pointerdown", onDocPointer, true);
  document.addEventListener("keydown", onDocKey, true);
  onResize = () => positionCard();
  window.addEventListener("resize", onResize);

  renderCard(t(), lastRes ?? { active: true, kind: "codex", status: "loading" });
  ensureTick();
  // 打开卡片只读取缓存；若已过刷新间隔，主进程会后台刷新。强制刷新仍由「刷新」按钮触发。
  if (!polling) pollNow();
}

function closeCard() {
  if (onDocPointer) {
    document.removeEventListener("pointerdown", onDocPointer, true);
    onDocPointer = null;
  }
  if (onDocKey) {
    document.removeEventListener("keydown", onDocKey, true);
    onDocKey = null;
  }
  if (onResize) {
    window.removeEventListener("resize", onResize);
    onResize = null;
  }
  if (cardLayer) {
    try {
      cardLayer.close();
    } catch {
      // 忽略
    }
    cardLayer = null;
  }
  cardEl = null;
  cardRefs = null;
  if (disposed) stopTick();
  else ensureTick();
}

// ── 生命周期 ─────────────────────────────────────────────────────────────────

function onVisibility() {
  if (disposed) return;
  if (document.hidden) {
    clearPollTimer();
    stopTick();
    stopDiscovery();
    updatePaused();
    return;
  }
  updatePaused();
  startDiscovery();
  mount();
  observeLabelTargets();
  ensureTick();
  pollNow();
}

function onFocus() {
  if (disposed || document.hidden) return;
  mount();
  observeLabelTargets();
  const label = readModelLabel();
  if (label !== lastRequestedLabel) {
    lastRequestedLabel = label;
    if (!polling) pollNow();
    return;
  }
  if (!pollTimer && !polling && lastRes && lastRes.active === true) pollNow();
}

export async function onLoad(pi) {
  if (root) cleanup();
  piRef = pi;
  disposed = false;
  lifecycle++;
  polling = false;
  lastRes = null;
  lastSig = "";
  lastRequestedLabel = null;
  retryDelay = REFRESH_RETRY_MIN_MS;
  lastForceAt = 0;
  hovered = false;
  inViewport = true;
  observedFooter = null;
  observedLabelTargets = [];
  observedLabelChips = [];

  styleEl = document.createElement("style");
  styleEl.setAttribute("data-cqr-style", "");
  styleEl.textContent = CSS;
  document.head.appendChild(styleEl);

  buildRoot();
  mount();

  labelObserver = new MutationObserver(onLabelMutations);
  footerObserver = new MutationObserver(onFooterMutations);
  if (typeof IntersectionObserver === "function") {
    labelVisibilityObserver = new IntersectionObserver(onLabelIntersection, { threshold: 0 });
    visibilityObserver = new IntersectionObserver(onVisibilityIntersection, { threshold: 0 });
    visibilityObserver.observe(root);
  }

  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("focus", onFocus);
  observeLabelTargets();
  updatePaused();
  if (!document.hidden) startDiscovery();
  void poll();
}

export async function onUnload() {
  cleanup();
}

function cleanup() {
  disposed = true;
  lifecycle++;
  clearPollTimer();
  stopTick();
  stopDiscovery();
  if (labelRaf) {
    cancelAnimationFrame(labelRaf);
    labelRaf = 0;
  }
  document.removeEventListener("visibilitychange", onVisibility);
  window.removeEventListener("focus", onFocus);
  if (labelObserver) {
    labelObserver.disconnect();
    labelObserver = null;
  }
  if (labelVisibilityObserver) {
    labelVisibilityObserver.disconnect();
    labelVisibilityObserver = null;
  }
  if (footerObserver) {
    footerObserver.disconnect();
    footerObserver = null;
  }
  if (visibilityObserver) {
    visibilityObserver.disconnect();
    visibilityObserver = null;
  }
  observedFooter = null;
  observedLabelTargets = [];
  observedLabelChips = [];
  closeCard();
  if (root) {
    refs?.btn?.removeEventListener("click", onRingClick);
    root.removeEventListener("mouseenter", onTipEnter);
    root.removeEventListener("mouseleave", onTipLeave);
    root.removeEventListener("focusin", onTipFocus);
    root.removeEventListener("focusout", onTipBlur);
    root.remove();
    root = null;
    refs = {};
  }
  if (styleEl) {
    styleEl.remove();
    styleEl = null;
  }
  lastRes = null;
  lastSig = "";
  lastRequestedLabel = null;
  polling = false;
  hovered = false;
  cardEl = null;
  cardRefs = null;
  cardLayer = null;
  piRef = null;
}
