"use strict";

/**
 * 订阅额度圆环 — PI-Desktop 插件主进程
 *
 * 渲染层（renderer/codex-quota.mjs）每秒通过 plugin.call 询问 quota.get：
 *   - 传入当前输入框显示中的模型名（modelLabel）
 *   - 主进程对照 pi.models.list() 判断这个模型属于哪个订阅供应商：
 *       · openai-codex（ChatGPT 订阅）→ GET chatgpt.com/backend-api/wham/usage
 *         凭据：~/.codex/auth.json（或 $CODEX_HOME/auth.json）
 *       · opencode-go / opencode（OpenCode Go）→ GET opencode.ai/zen/go/v1/usage
 *         凭据：插件设置里的 opencodeApiKey
 *     两者都不是 → 返回 hidden，不发起任何请求
 *   - 命中时按需（首次 / 切换模型 / 超过刷新间隔）在后台请求额度接口，并立刻返回缓存快照
 *
 * 令牌只留在主进程内存里用于请求头，不进日志、不返回给渲染层。只读，不修改任何文件。
 */

const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const CODEX_USAGE_URLS = [
  "https://chatgpt.com/backend-api/wham/usage",
  "https://chatgpt.com/backend-api/codex/usage",
];
const OPENCODE_USAGE_URL = "https://opencode.ai/zen/go/v1/usage";

const DEFAULT_REFRESH_SECONDS = 60;
const MIN_REFRESH_SECONDS = 15;
const MAX_REFRESH_SECONDS = 3600;
const REQUEST_TIMEOUT_MS = 12_000;
const MAX_AUTH_BYTES = 256 * 1024;
const SETTINGS_TTL_MS = 2_000;
const MODELS_TTL_MS = 5_000;
const USER_AGENT = "pi-desktop-quota-ring/0.2.0";

/** 非敏感快照：只含额度数字与时间戳，绝不含令牌。kind = "codex" | "opencode" | null */
let snapshot = {
  kind: null,
  status: "idle",
  meters: null,
  plan: null,
  fetchedAt: 0,
  lastAttemptAt: 0,
  error: null,
};
let refreshing = false;
let activeState = { active: false, key: "", kind: null };

let settingsCache = {
  at: 0,
  values: { refreshSeconds: DEFAULT_REFRESH_SECONDS, opencodeApiKey: "" },
};
let modelsCache = { at: 0, items: [] };

// ── 小工具 ───────────────────────────────────────────────────────────────────

function toNum(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function clampPercent(value) {
  const n = toNum(value);
  if (n === null) return null;
  return Math.min(100, Math.max(0, n));
}

function isoOrNull(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const t = Date.parse(value);
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  }
  return null;
}

// ── 设置 / 模型列表（短缓存，避免每秒重复问宿主） ─────────────────────────────

async function getSettings() {
  const now = Date.now();
  if (now - settingsCache.at > SETTINGS_TTL_MS) {
    let raw = {};
    try {
      raw = (await pi.plugin.getSettings()) ?? {};
    } catch {
      raw = {};
    }
    const secs = toNum(raw.refreshSeconds);
    settingsCache = {
      at: now,
      values: {
        refreshSeconds: Math.min(
          MAX_REFRESH_SECONDS,
          Math.max(MIN_REFRESH_SECONDS, secs === null ? DEFAULT_REFRESH_SECONDS : Math.round(secs)),
        ),
        opencodeApiKey: typeof raw.opencodeApiKey === "string" ? raw.opencodeApiKey.trim() : "",
      },
    };
  }
  return settingsCache.values;
}

async function getModels() {
  const now = Date.now();
  if (now - modelsCache.at > MODELS_TTL_MS) {
    let items = [];
    try {
      const res = await pi.models.list();
      if (Array.isArray(res)) items = res;
    } catch {
      items = [];
    }
    modelsCache = { at: now, items };
  }
  return modelsCache.items;
}

// ── 判断当前模型属于哪个订阅供应商 ─────────────────────────────────────────────

/**
 * 返回 "codex"（OpenAI Codex / ChatGPT 订阅）或 "opencode"（OpenCode Go），否则 null。
 * PI-Desktop 内置的供应商 id：openai-codex / opencode-go（名称 "OpenCode Go"）。
 */
function providerKind(providerId, providerName) {
  const id = String(providerId ?? "").trim();
  const name = String(providerName ?? "").trim();
  if (!id && !name) return null;
  if (/opencode/i.test(id) || /opencode/i.test(name)) return "opencode";
  if (/codex|chatgpt/i.test(id) || /codex/i.test(name) || /chatgpt/i.test(name)) return "codex";
  return null;
}

function modelLabels(model) {
  const out = [];
  if (typeof model.alias === "string" && model.alias.trim()) out.push(model.alias.trim());
  if (typeof model.modelId === "string" && model.modelId.trim()) out.push(model.modelId.trim());
  return out;
}

/**
 * 输入框显示的模型名（alias 或 modelId）→ 配置里的模型 → 供应商类型。
 * 没有模型名（例如不在聊天页）时退回宿主的默认模型。
 */
function resolveActive(models, modelLabel) {
  if (!models.length) return { active: false };
  const label = typeof modelLabel === "string" ? modelLabel.trim() : "";
  let chosen = null;
  if (label) {
    const low = label.toLowerCase();
    let matches = models.filter((m) => modelLabels(m).some((s) => s.toLowerCase() === low));
    if (matches.length > 1) {
      const subscribed = matches.find((m) => providerKind(m.providerId, m.providerName) !== null);
      if (subscribed) matches = [subscribed];
    }
    chosen = matches[0] ?? null;
    if (!chosen) return { active: false };
  } else {
    chosen = models.find((m) => m.isDefault === true) ?? models[0] ?? null;
    if (!chosen) return { active: false };
  }
  const kind = providerKind(chosen.providerId, chosen.providerName);
  if (!kind) return { active: false };
  return {
    active: true,
    kind,
    key: String(chosen.key ?? `${chosen.providerId ?? ""}/${chosen.modelId ?? ""}`),
    providerId: typeof chosen.providerId === "string" ? chosen.providerId : null,
  };
}

// ── 读取 Codex CLI 凭据（只读） ───────────────────────────────────────────────

function codexAuthPaths() {
  const candidates = [];
  const envHome = typeof process.env.CODEX_HOME === "string" ? process.env.CODEX_HOME.trim() : "";
  if (envHome) candidates.push(path.join(envHome, "auth.json"));
  const fallback = path.join(os.homedir(), ".codex", "auth.json");
  if (!candidates.includes(fallback)) candidates.push(fallback);
  return candidates;
}

async function readCodexAuth() {
  for (const file of codexAuthPaths()) {
    try {
      const stat = await fs.stat(file);
      if (!stat.isFile() || stat.size > MAX_AUTH_BYTES) continue;
      const data = JSON.parse(await fs.readFile(file, "utf8"));
      const tokens = data && data.tokens && typeof data.tokens === "object" ? data.tokens : {};
      const token =
        (typeof tokens.access_token === "string" && tokens.access_token.trim()) ||
        (typeof data?.access_token === "string" && data.access_token.trim()) ||
        "";
      if (!token) continue;
      const accountId =
        typeof tokens.account_id === "string" && tokens.account_id.trim()
          ? tokens.account_id.trim()
          : null;
      return { token, accountId };
    } catch {
      // 尝试下一个候选路径
    }
  }
  return null;
}

// ── 额度响应归一化 ────────────────────────────────────────────────────────────

function minutesOf(raw) {
  const secs = toNum(
    raw.limit_window_seconds ?? raw.window_seconds ?? raw.windowSeconds ?? raw.limitWindowSeconds,
  );
  if (secs !== null && secs > 0) return secs / 60;
  const mins = toNum(raw.window_minutes ?? raw.windowMinutes ?? raw.limit_window_minutes);
  if (mins !== null && mins > 0) return mins;
  return null;
}

function periodOf(minutes) {
  if (minutes === null) return null;
  if (minutes <= 360) return "session"; // 5 小时窗口
  if (minutes <= 1440) return "day";
  if (minutes <= 11_000) return "week"; // 7 天
  return "month";
}

function normalizeWindow(raw, fallbackPeriod, fallbackMinutes) {
  if (!raw || typeof raw !== "object") return null;
  const used = clampPercent(raw.used_percent ?? raw.usedPercent ?? raw.utilization ?? raw.percent_used ?? raw.percent);
  if (used === null) return null;
  const minutes = minutesOf(raw);
  const period = periodOf(minutes) ?? fallbackPeriod;
  let resetsAt = isoOrNull(raw.reset_at ?? raw.resets_at ?? raw.resetAt ?? raw.resetsAt ?? null);
  if (!resetsAt) {
    const after = toNum(
      raw.reset_after_seconds ?? raw.resets_in_seconds ?? raw.reset_in_seconds ?? raw.resetsInSeconds,
    );
    if (after !== null) resetsAt = new Date(Date.now() + after * 1000).toISOString();
  }
  const winMin = minutes === null ? fallbackMinutes ?? null : Math.round(minutes);
  return {
    period,
    used: round1(used),
    remaining: round1(100 - used),
    windowMinutes: winMin,
    resetsAt,
  };
}

/**
 * OpenAI（ChatGPT Plus/Pro）app-backend/wham/usage 的真实形状：
 *   rate_limit.primary_window / secondary_window =
 *   { used_percent, limit_window_seconds, reset_after_seconds, reset_at }
 * 18000s = 5 小时，604800s = 7 天；reset_at 是 epoch 秒。
 */
function codexMeters(data) {
  const container = (data && (data.rate_limit ?? data.rate_limits ?? data.rateLimit)) || {};
  const meters = {};
  const put = (raw, fallbackPeriod) => {
    const win = normalizeWindow(raw, fallbackPeriod, null);
    if (!win) return;
    const key = ["session", "day", "week", "month"].includes(win.period) ? win.period : null;
    if (!key || meters[key]) return;
    meters[key] = win;
  };
  put(container.primary_window ?? container.primaryWindow, "session");
  put(container.secondary_window ?? container.secondaryWindow, "week");
  return meters;
}

/**
 * OpenCode Go：GET https://opencode.ai/zen/go/v1/usage
 * 返回 { usage: { rolling, weekly, monthly } }，每档 { percent（已用百分比）, resetsAt }。
 */
function opencodeMeters(data) {
  const usage = data && typeof data === "object" ? data.usage : null;
  if (!usage || typeof usage !== "object") return {};
  const map = [
    ["rolling", "session", 300],
    ["weekly", "week", 10080],
    ["monthly", "month", 43200],
  ];
  const meters = {};
  for (const [source, period, minutes] of map) {
    const raw = usage[source];
    if (!raw || typeof raw !== "object") continue;
    const win = normalizeWindow(raw, period, minutes);
    if (!win) continue;
    const key = period;
    meters[key] = { ...win, period, windowMinutes: win.windowMinutes ?? minutes };
  }
  return meters;
}

// ── 网络请求（走宿主 net.fetch，受 manifest.net.domains 约束） ─────────────────

async function fetchCodexUsage(auth) {
  const headers = {
    accept: "application/json",
    authorization: `Bearer ${auth.token}`,
    "user-agent": USER_AGENT,
  };
  if (auth.accountId) headers["chatgpt-account-id"] = auth.accountId;

  let sawNetworkError = false;
  let lastHttpError = null;
  for (const url of CODEX_USAGE_URLS) {
    let response;
    try {
      response = await pi.net.fetch({
        url,
        method: "GET",
        headers,
        redirect: "error",
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
    } catch {
      sawNetworkError = true;
      continue;
    }
    const status = Number(response?.status ?? 0);
    if (status === 401 || status === 403) return { status: "unauthorized" };
    if (status === 404) {
      lastHttpError = "HTTP 404";
      continue;
    }
    if (status < 200 || status >= 300) return { status: "http", error: `HTTP ${status}` };
    let body;
    try {
      body = JSON.parse(String(response?.bodyText ?? ""));
    } catch {
      return { status: "malformed" };
    }
    const meters = codexMeters(body ?? {});
    if (Object.keys(meters).length === 0) return { status: "malformed" };
    const plan =
      typeof body?.plan_type === "string"
        ? body.plan_type
        : typeof body?.planType === "string"
          ? body.planType
          : null;
    return { status: "ready", meters, plan };
  }
  if (lastHttpError) return { status: "http", error: lastHttpError };
  return { status: sawNetworkError ? "network" : "http", error: sawNetworkError ? null : "HTTP error" };
}

async function fetchOpencodeUsage(apiKey) {
  let response;
  try {
    response = await pi.net.fetch({
      url: OPENCODE_USAGE_URL,
      method: "GET",
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: "application/json",
        "user-agent": USER_AGENT,
      },
      redirect: "error",
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
  } catch {
    return { status: "network" };
  }
  const status = Number(response?.status ?? 0);
  if (status === 401 || status === 403) return { status: "unauthorized" };
  if (status < 200 || status >= 300) return { status: "http", error: `HTTP ${status}` };
  let body;
  try {
    body = JSON.parse(String(response?.bodyText ?? ""));
  } catch {
    return { status: "malformed" };
  }
  const meters = opencodeMeters(body ?? {});
  if (Object.keys(meters).length === 0) return { status: "malformed" };
  return { status: "ready", meters, plan: null };
}

// ── 后台刷新（不阻塞渲染层调用：plugin.call 只有 2 秒预算） ─────────────────────

function buildSnapshot(kind, res, attemptAt) {
  if (res.status === "ready") {
    return {
      kind,
      status: "ready",
      meters: res.meters,
      plan: res.plan ?? null,
      fetchedAt: Date.now(),
      lastAttemptAt: attemptAt,
      error: null,
    };
  }
  return {
    kind,
    status: res.status,
    meters: null,
    plan: null,
    fetchedAt: 0,
    lastAttemptAt: attemptAt,
    error: res.error ?? null,
  };
}

function startRefresh(kind, token) {
  if (refreshing) return;
  refreshing = true;
  void (async () => {
    const attemptAt = Date.now();
    let next;
    try {
      if (kind === "opencode") {
        const settings = await getSettings();
        if (!settings.opencodeApiKey) {
          next = {
            kind,
            status: "no-key",
            meters: null,
            plan: null,
            fetchedAt: 0,
            lastAttemptAt: attemptAt,
            error: null,
          };
        } else {
          next = buildSnapshot(kind, await fetchOpencodeUsage(settings.opencodeApiKey), attemptAt);
        }
      } else {
        const auth = await readCodexAuth();
        if (!auth) {
          next = {
            kind,
            status: "no-auth",
            meters: null,
            plan: null,
            fetchedAt: 0,
            lastAttemptAt: attemptAt,
            error: null,
          };
        } else {
          next = buildSnapshot(kind, await fetchCodexUsage(auth), attemptAt);
        }
      }
    } catch {
      next = {
        kind,
        status: "error",
        meters: null,
        plan: null,
        fetchedAt: 0,
        lastAttemptAt: attemptAt,
        error: "unknown",
      };
    }

    const stillSame = activeState.active && activeState.key === token && activeState.kind === kind;
    if (!stillSame) {
      // 在途期间用户切了模型/供应商：丢弃这份结果并为新上下文重新取数
      snapshot = {
        kind: activeState.kind,
        status: "loading",
        meters: null,
        plan: null,
        fetchedAt: 0,
        lastAttemptAt: 0,
        error: null,
      };
      refreshing = false;
      if (activeState.active) startRefresh(activeState.kind, activeState.key);
      return;
    }

    if (next.status === "ready") {
      snapshot = next;
    } else if (snapshot.kind === kind && snapshot.status === "ready" && snapshot.meters) {
      // 保留上一次成功的读数，只把失败记在详情卡片里
      snapshot = {
        ...next,
        status: "ready",
        meters: snapshot.meters,
        plan: snapshot.plan,
        fetchedAt: snapshot.fetchedAt,
        error: next.status + (next.error ? ` ${next.error}` : ""),
      };
    } else {
      snapshot = next;
    }
    refreshing = false;
  })();
}

// ── 生命周期 ─────────────────────────────────────────────────────────────────

async function onLoad() {
  settingsCache = {
    at: 0,
    values: { refreshSeconds: DEFAULT_REFRESH_SECONDS, opencodeApiKey: "" },
  };
  modelsCache = { at: 0, items: [] };
  snapshot = {
    kind: null,
    status: "idle",
    meters: null,
    plan: null,
    fetchedAt: 0,
    lastAttemptAt: 0,
    error: null,
  };
  activeState = { active: false, key: "", kind: null };
  refreshing = false;
}

async function onUnload() {
  refreshing = false;
}

/**
 * 渲染层通过 plugin.call 调用的方法（见 manifest.rendererCallMethods）：
 *   - quota.get     → 快照 + 必要时在后台刷新；永远立即返回
 *   - quota.refresh → 强制在后台刷新一次；立即返回
 */
async function onRendererCall(method, args) {
  const name = String(method ?? "");
  if (name !== "quota.get" && name !== "quota.refresh") {
    throw new Error(`onRendererCall: unknown method ${name}`);
  }

  const models = await getModels();
  const context = resolveActive(models, args?.modelLabel);
  const now = Date.now();

  if (!context.active) {
    activeState = { active: false, key: "", kind: null };
    return { active: false, status: "hidden" };
  }

  const justActivated = !activeState.active || activeState.key !== context.key;
  activeState = { active: true, key: context.key, kind: context.kind };

  const settings = await getSettings();
  if (justActivated) {
    snapshot = {
      kind: context.kind,
      status: "loading",
      meters: null,
      plan: null,
      fetchedAt: 0,
      lastAttemptAt: 0,
      error: null,
    };
  }

  const stale = !snapshot.lastAttemptAt || now - snapshot.lastAttemptAt >= settings.refreshSeconds * 1000;
  const force = name === "quota.refresh";
  if ((stale || justActivated || force) && !refreshing) startRefresh(context.kind, context.key);

  return {
    active: true,
    kind: context.kind,
    status: snapshot.status,
    meters: snapshot.meters,
    plan: snapshot.plan,
    fetchedAt: snapshot.fetchedAt,
    error: snapshot.error,
    refreshing,
    refreshSeconds: settings.refreshSeconds,
    providerId: context.providerId,
  };
}

module.exports = { onLoad, onUnload, onRendererCall };
