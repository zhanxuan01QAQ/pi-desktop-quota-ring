/**
 * 订阅额度圆环 — 左侧边栏底部指示器（渲染层模块）
 *
 * 在左侧边栏底部（.sidebar-footer）挂一个圆环按钮：
 *   - 环弧 = 5 小时限额剩余百分比，旁边的小圆点按各窗口里最低的剩余额变色
 *   - 悬停弹出提示：「5 小时限额 · 剩余 77%」「每周限额 · 剩余 1%」（OpenCode Go 还有「每月限额」）
 *   - 点击打开详情卡片（进度条 + 重置倒计时 + 刷新按钮）
 *   - 只在主进程判定「当前模型属于 Codex 或 OpenCode Go 订阅供应商」时显示
 *
 * 数据经 pi.dispatch("plugin.call", …) → main.js 的 onRendererCall：
 *   quota.get / quota.refresh（均立即返回，网络请求在主进程后台完成）。
 */

const POLL_MS = 1000;
const RING_R = 8;
const RING_C = 2 * Math.PI * RING_R;

const STRINGS = {
  zh: {
    session: "5 小时限额",
    week: "每周限额",
    month: "每月限额",
    tip: (label, p) => `${label} · 剩余 ${p}`,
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
    tip: (label, p) => `${label} · ${p} left`,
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
.cqr-ring-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;margin:0;border:0;border-radius:999px;background:transparent;color:var(--ds-text-secondary,#9da5b4);cursor:pointer;transition:background .15s ease,color .15s ease}
.cqr-ring-btn:hover{background:color-mix(in oklab,currentColor 12%,transparent);color:var(--ds-text-primary,#fff)}
.cqr-ring-btn:focus-visible{outline:1px solid var(--ds-focus,#526fff);outline-offset:1px}
.cqr-ring{display:block;overflow:visible}
.cqr-ring-track{stroke:color-mix(in oklab,currentColor 20%,transparent)}
.cqr-ring-arc{stroke:currentColor;stroke-dasharray:50.2655;stroke-dashoffset:50.2655;transition:stroke-dashoffset .45s ease}
.cqr-dot{fill:transparent}
.cqr-widget[data-tone="ok"] .cqr-dot{fill:#7fd88f}
.cqr-widget[data-tone="warning"] .cqr-dot{fill:#f5a742}
.cqr-widget[data-tone="critical"] .cqr-dot{fill:#f87171}
.cqr-widget[data-state="loading"] .cqr-ring-arc,.cqr-widget[data-state="error"] .cqr-ring-arc{opacity:.4}
.cqr-tip{display:none;position:absolute;right:-2px;bottom:calc(100% + 8px);z-index:600;padding:9px 12px;border-radius:10px;background:var(--ds-bg-elevated-opaque,#2b2b2e);border:1px solid color-mix(in oklab,var(--ds-text-primary,#fff) 12%,transparent);box-shadow:0 10px 28px rgba(0,0,0,.35);color:var(--ds-text-primary,#fff);font-size:13px;font-weight:600;line-height:1.55;white-space:nowrap;pointer-events:none;text-align:left}
.cqr-widget:hover .cqr-tip,.cqr-widget:focus-within .cqr-tip{display:block}
.cqr-tip-line:empty{display:none}
.cqr-card{position:fixed;z-index:650;min-width:280px;max-width:340px;padding:12px 14px;border-radius:12px;background:var(--ds-bg-elevated-opaque,#2b2b2e);border:1px solid color-mix(in oklab,var(--ds-text-primary,#fff) 12%,transparent);box-shadow:0 12px 32px rgba(0,0,0,.35);color:var(--ds-text-primary,#fff);font-size:12.5px;line-height:1.45;text-align:left}
.cqr-card-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:4px;font-weight:600;font-size:13px}
.cqr-card-close{background:transparent;border:0;border-radius:6px;color:var(--ds-text-secondary,#9da5b4);cursor:pointer;font:inherit;font-weight:500;padding:2px 6px}
.cqr-card-close:hover{color:var(--ds-text-primary,#fff);background:color-mix(in oklab,currentColor 10%,transparent)}
.cqr-card-row{margin:9px 0 0}
.cqr-card-row-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:5px}
.cqr-card-row-label{color:var(--ds-text-secondary,#9da5b4);font-size:12px}
.cqr-card-row-value{font-weight:600;font-variant-numeric:tabular-nums}
.cqr-card-track{height:6px;border-radius:999px;background:color-mix(in oklab,var(--ds-text-primary,#fff) 12%,transparent);overflow:hidden}
.cqr-card-fill{height:100%;border-radius:999px;background:#7fd88f;transition:width .3s ease}
.cqr-card-row[data-tone="warning"] .cqr-card-fill{background:#f5a742}
.cqr-card-row[data-tone="critical"] .cqr-card-fill{background:#f87171}
.cqr-card-meta{display:flex;justify-content:space-between;gap:12px;margin-top:4px;color:var(--ds-text-secondary,#9da5b4);font-size:11px}
.cqr-card-plan{margin-top:8px;color:var(--ds-text-secondary,#9da5b4);font-size:11px}
.cqr-card-note{margin:8px 0 2px;color:var(--ds-text-secondary,#9da5b4)}
.cqr-card-error{margin:8px 0 2px;color:#f5a742}
.cqr-card-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:10px;color:var(--ds-text-secondary,#9da5b4);font-size:11px}
.cqr-card-updated{font-variant-numeric:tabular-nums}
.cqr-card-refresh{background:transparent;border:0;border-radius:6px;color:inherit;cursor:pointer;font:inherit;padding:2px 6px}
.cqr-card-refresh:hover{color:var(--ds-text-primary,#fff);background:color-mix(in oklab,currentColor 10%,transparent)}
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
  root.innerHTML =
    '<button type="button" class="cqr-ring-btn">' +
    '<svg class="cqr-ring" viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">' +
    '<circle class="cqr-ring-track" cx="12" cy="12" r="8" fill="none" stroke-width="2.4"></circle>' +
    '<circle class="cqr-ring-arc" cx="12" cy="12" r="8" fill="none" stroke-width="2.4" stroke-linecap="round" transform="rotate(-90 12 12)"></circle>' +
    '<circle class="cqr-dot" cx="6.3" cy="17.7" r="2.1"></circle>' +
    "</svg>" +
    "</button>" +
    '<div class="cqr-tip" role="tooltip"><div class="cqr-tip-line cqr-tip-session"></div><div class="cqr-tip-line cqr-tip-week"></div><div class="cqr-tip-line cqr-tip-month"></div></div>';
  refs = {
    btn: root.querySelector(".cqr-ring-btn"),
    arc: root.querySelector(".cqr-ring-arc"),
    tip: root.querySelector(".cqr-tip"),
    session: root.querySelector(".cqr-tip-session"),
    week: root.querySelector(".cqr-tip-week"),
    month: root.querySelector(".cqr-tip-month"),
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
    root.setAttribute("data-state", "ready");
    root.setAttribute("data-tone", toneFor(worst));
    const base = session?.remaining ?? week?.remaining ?? month?.remaining ?? 0;
    refs.arc.style.strokeDashoffset = String(RING_C * (1 - clamp01(base / 100)));
    refs.session.textContent = session ? s.tip(s.session, pct(session.remaining)) : "";
    refs.week.textContent = week ? s.tip(s.week, pct(week.remaining)) : "";
    refs.month.textContent = month ? s.tip(s.month, pct(month.remaining)) : "";
    refs.btn.setAttribute(
      "aria-label",
      s.aria(
        title,
        session ? pct(session.remaining) : "",
        week ? pct(week.remaining) : "",
        month ? pct(month.remaining) : "",
      ),
    );
  } else if (res.status === "loading") {
    root.setAttribute("data-state", "loading");
    root.removeAttribute("data-tone");
    refs.arc.style.strokeDashoffset = String(RING_C);
    refs.session.textContent = s.loading;
    refs.week.textContent = "";
    refs.month.textContent = "";
    refs.btn.setAttribute("aria-label", s.ariaLoading(title));
  } else {
    root.setAttribute("data-state", "error");
    root.removeAttribute("data-tone");
    refs.arc.style.strokeDashoffset = String(RING_C);
    const msg = errorText(s, res);
    refs.session.textContent = msg;
    refs.week.textContent = "";
    refs.month.textContent = "";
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
  const titleEl = el("span", "cqr-card-title", title);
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
