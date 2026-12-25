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
 * 数据经 pi.dispatch("plugin.call", …) → main.js 的 onRendererCall：
 *   quota.get / quota.refresh（均立即返回，网络请求在主进程后台完成）。
 */

const POLL_MS = 1000;
const ARC_FULL = 100;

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
    noKey: "未设置 OpenCode Go API 密钥（插件设置里填写）",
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
    noKey: "OpenCode Go API key is not set (add it in plugin settings)",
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
.cqr-card-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:12px;color:var(--ds-text-secondary,#9da5b4);font-size:11px}
.cqr-card-updated{font-variant-numeric:tabular-nums}
.cqr-card-refresh{padding:3px 11px;border-radius:999px;border:1px solid color-mix(in oklab,var(--ds-text-primary,#fff) 12%,transparent);background:color-mix(in oklab,var(--ds-text-primary,#fff) 5%,transparent);color:inherit;cursor:pointer;font:inherit;font-weight:500;transition:background .15s ease,color .15s ease,border-color .15s ease}
.cqr-card-refresh:hover{color:var(--ds-text-primary,#fff);background:color-mix(in oklab,var(--ds-text-primary,#fff) 12%,transparent);border-color:color-mix(in oklab,var(--ds-text-primary,#fff) 20%,transparent)}
`;

let piRef = null;
let disposed = true;
let root = null;
let refs = {};
let styleEl = null;
let timer = null;
let tickTimer = null;
let polling = false;
let lastRes = null;
let cardLayer = null;
let cardEl = null;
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

function setArc(arcEl, meter) {
  if (!arcEl) return;
  const rem = remainingOf(meter);
  if (rem === null) {
    arcEl.removeAttribute("data-tone");
    arcEl.style.strokeDashoffset = String(ARC_FULL);
    return;
  }
  arcEl.setAttribute("data-tone", toneFor(rem));
  arcEl.style.strokeDashoffset = String(ARC_FULL * (1 - clamp01(rem / 100)));
}

function setTipLine(lineEl, meter, label, s) {
  if (!lineEl) return;
  const rem = remainingOf(meter);
  if (rem === null) {
    lineEl.textContent = "";
    lineEl.removeAttribute("data-tone");
    return;
  }
  lineEl.textContent = s.tip(label, pct(rem), untilText(meter.resetsAt, s));
  lineEl.setAttribute("data-tone", toneFor(rem));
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
  root.addEventListener("mouseenter", positionTip);
  root.addEventListener("focusin", positionTip);
}

function mount() {
  if (!root) return;
  const footer = document.querySelector(".sidebar-footer");
  if (!footer) return;
  if (root.parentElement !== footer) footer.appendChild(root);
}

// ── 与主进程交互 ──────────────────────────────────────────────────────────────

async function poll() {
  if (disposed || polling || !piRef) return;
  polling = true;
  try {
    const res = await piRef.dispatch("plugin.call", { method: "quota.get", args: { modelLabel: readModelLabel() } });
    if (!disposed) apply(res);
  } catch {
    // 调用偶发失败时保留上一次画面
  } finally {
    polling = false;
  }
}

async function requestRefresh() {
  if (disposed || !piRef) return;
  try {
    await piRef.dispatch("plugin.call", { method: "quota.refresh", args: { modelLabel: readModelLabel() } });
  } catch {
    // 忽略，下一次轮询会带回状态
  }
  setTimeout(() => { if (!disposed) void poll(); }, 1200);
}

// ── 应用快照到界面 ────────────────────────────────────────────────────────────

function apply(res) {
  lastRes = res ?? null;
  const s = t();
  if (!res || res.active !== true || res.status === "hidden") {
    root.setAttribute("data-state", "hidden");
    root.removeAttribute("data-tone");
    root.removeAttribute("data-stale");
    closeCard();
    return;
  }
  mount();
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
    root.setAttribute("data-state", "ready");
    root.setAttribute("data-tone", toneFor(worst));
    if (stale) root.setAttribute("data-stale", "true");
    else root.removeAttribute("data-stale");
    setArc(refs.arcSession, session);
    setArc(refs.arcWeek, week);
    refs.pct.textContent = "--";
    setTipLine(refs.session, session, s.session, s);
    setTipLine(refs.week, week, s.week, s);
    setTipLine(refs.month, month, s.month, s);
    if (refs.stale) refs.stale.textContent = stale ? s.refreshFailed : "";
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
    refs.btn.setAttribute(
      "aria-label",
      parts.length ? `${title}：${parts.join("；")}${stale ? `（${s.refreshFailed}）` : ""}` : `${title}: --`,
    );
  } else if (res.status === "loading") {
    root.setAttribute("data-state", "loading");
    root.removeAttribute("data-tone");
    root.removeAttribute("data-stale");
    refs.arcSession.removeAttribute("data-tone");
    refs.arcWeek.removeAttribute("data-tone");
    refs.arcSession.style.strokeDashoffset = String(ARC_FULL);
    refs.arcWeek.style.strokeDashoffset = String(ARC_FULL);
    refs.pct.textContent = "--";
    setTipLine(refs.week, null, "", s);
    setTipLine(refs.month, null, "", s);
    if (refs.stale) refs.stale.textContent = "";
    refs.session.removeAttribute("data-tone");
    refs.session.textContent = s.loading;
    refs.btn.setAttribute("aria-label", s.ariaLoading(title));
  } else {
    root.setAttribute("data-state", "error");
    root.removeAttribute("data-tone");
    root.removeAttribute("data-stale");
    refs.arcSession.removeAttribute("data-tone");
    refs.arcWeek.removeAttribute("data-tone");
    refs.arcSession.style.strokeDashoffset = String(ARC_FULL);
    refs.arcWeek.style.strokeDashoffset = String(ARC_FULL);
    refs.pct.textContent = "--";
    const msg = errorText(s, res);
    setTipLine(refs.week, null, "", s);
    setTipLine(refs.month, null, "", s);
    if (refs.stale) refs.stale.textContent = "";
    refs.session.removeAttribute("data-tone");
    refs.session.textContent = msg;
    refs.btn.setAttribute("aria-label", `${title}: ${msg}`);
  }
  if (cardLayer) renderCard(s, res);
}

// ── 详情卡片（点击圆环） ───────────────────────────────────────────────────────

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
  cardEl = document.createElement("div");
  cardEl.className = "cqr-card";
  cardEl.setAttribute("role", "dialog");
  layer.element.append(cardEl);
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

  tickTimer = setInterval(() => {
    if (cardLayer && lastRes) renderCard(t(), lastRes);
  }, 1000);

  renderCard(t(), lastRes ?? { active: true, kind: "codex", status: "loading" });
  void requestRefresh();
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
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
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
}

function buildRow(s, label, meter) {
  const row = el("div", "cqr-card-row");
  row.setAttribute("data-tone", toneFor(meter.remaining));

  const head = el("div", "cqr-card-row-head");
  head.append(el("span", "cqr-card-row-label", label), el("span", "cqr-card-row-value", pct(meter.remaining)));

  const track = el("div", "cqr-card-track");
  const fill = el("div", "cqr-card-fill");
  fill.style.width = `${clamp01(meter.remaining / 100) * 100}%`;
  track.append(fill);

  const meta = el("div", "cqr-card-meta");
  meta.append(el("span", "cqr-card-used", s.used(pct(meter.used))), el("span", "cqr-card-reset", untilText(meter.resetsAt, s)));

  row.append(head, track, meta);
  return row;
}

function renderCard(s, res) {
  if (!cardEl) return;
  cardEl.textContent = "";
  const title = titleFor(s, res);
  cardEl.setAttribute("aria-label", title);

  const head = el("div", "cqr-card-head");
  const titleEl = el("span", "cqr-card-title");
  const badge = el("span", "cqr-card-badge");
  badge.setAttribute("aria-hidden", "true");
  titleEl.append(badge, document.createTextNode(title));
  const close = el("button", "cqr-card-close", s.close);
  close.type = "button";
  close.addEventListener("click", closeCard);
  head.append(titleEl, close);
  cardEl.append(head);

  if (res && res.status === "ready" && res.meters) {
    const rows = [
      ["session", s.session],
      ["week", s.week],
      ["month", s.month],
    ];
    for (const [key, label] of rows) {
      if (res.meters[key]) cardEl.append(buildRow(s, label, res.meters[key]));
    }
    if (res.plan) cardEl.append(el("div", "cqr-card-plan", s.plan(res.plan)));
    if (res.error) cardEl.append(el("div", "cqr-card-error", s.refreshFailed));
  } else if (res && res.status === "loading") {
    cardEl.append(el("div", "cqr-card-note", s.loading));
  } else {
    cardEl.append(el("div", "cqr-card-error", res ? errorText(s, res) : s.unknown));
  }

  const foot = el("div", "cqr-card-foot");
  const left = el("span", "cqr-card-updated");
  if (res && res.status === "ready" && res.fetchedAt) {
    left.textContent = res.refreshing ? s.refreshing : s.updatedAt(formatTime(res.fetchedAt));
  }
  const refresh = el("button", "cqr-card-refresh", s.refresh);
  refresh.type = "button";
  refresh.addEventListener("click", () => {
    void requestRefresh();
  });
  foot.append(left, refresh);
  cardEl.append(foot);
  positionCard();
}

// ── 生命周期 ─────────────────────────────────────────────────────────────────

export async function onLoad(pi) {
  piRef = pi;
  disposed = false;

  styleEl = document.createElement("style");
  styleEl.setAttribute("data-cqr-style", "");
  styleEl.textContent = CSS;
  document.head.appendChild(styleEl);

  buildRoot();
  mount();

  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("focus", onFocus);

  void poll();
  timer = setInterval(() => {
    if (disposed) return;
    mount();
    void poll();
  }, POLL_MS);
}

export async function onUnload() {
  cleanup();
}

function onVisibility() {
  if (!document.hidden) void requestRefresh();
}

function onFocus() {
  void requestRefresh();
}

function cleanup() {
  disposed = true;
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  document.removeEventListener("visibilitychange", onVisibility);
  window.removeEventListener("focus", onFocus);
  closeCard();
  if (root) {
    refs?.btn?.removeEventListener("click", onRingClick);
    root.removeEventListener("mouseenter", positionTip);
    root.removeEventListener("focusin", positionTip);
    root.remove();
    root = null;
    refs = {};
  }
  if (styleEl) {
    styleEl.remove();
    styleEl = null;
  }
  lastRes = null;
  piRef = null;
}
