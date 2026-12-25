"use strict";

/**
 * 订阅额度圆环 — PI-Desktop 插件主进程
 *
 * 渲染层（renderer/codex-quota.mjs）每秒通过 plugin.call 询问 quota.get：
 *   - 传入当前输入框显示中的模型名（modelLabel）
 *   - 主进程对照 pi.models.list() 判断这个模型属于哪个订阅供应商：
 *       · openai-codex（ChatGPT 订阅）→ GET chatgpt.com/backend-api/wham/usage
 *         凭据：仅固定路径 ~/.codex/auth.json（不跟随符号链接、不读 CODEX_HOME 重定向）
 *       · opencode-go / opencode（OpenCode Go）→ GET opencode.ai/zen/go/v1/usage
 *         凭据：仅环境变量 OPENCODE_GO_API_KEY（不落插件设置/数据文件）
 *     两者都不是 → 返回 hidden，不发起任何请求
 *   - 命中时按需（首次 / 切换模型 / 超过刷新间隔）在后台请求额度接口，并立刻返回缓存快照
 *
 * 令牌只留在主进程内存里用于请求头，不进日志、不返回给渲染层。只读，不修改任何文件。
 */

const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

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
const MAX_RESPONSE_CHARS = 512 * 1024;
const SETTINGS_TTL_MS = 5 * 60_000;
const MODELS_TTL_MS = 30_000;
const MAX_MODELS = 1024;
const OPENCODE_KEY_ENV = "OPENCODE_GO_API_KEY";
const SECRET_FILE_NAME = "opencode-go.key";
const SECRET_SAVE_DEBOUNCE_MS = 600;
const DPAPI_TIMEOUT_MS = 8_000;
const MAX_SECRET_FILE_BYTES = 16 * 1024;
const USER_AGENT = "pi-desktop-quota-ring/0.6.0";
const DPAPI_ENCRYPT_SCRIPT =
  "$ErrorActionPreference='Stop';$utf8=[System.Text.UTF8Encoding]::new($false);[Console]::InputEncoding=$utf8;[Console]::OutputEncoding=$utf8;Add-Type -AssemblyName System.Security;$plain=[Console]::In.ReadToEnd();if([string]::IsNullOrEmpty($plain)){exit 2};$bytes=$utf8.GetBytes($plain);$enc=[System.Security.Cryptography.ProtectedData]::Protect($bytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);[Console]::Out.Write([Convert]::ToBase64String($enc))";
const DPAPI_DECRYPT_SCRIPT =
  "$ErrorActionPreference='Stop';$utf8=[System.Text.UTF8Encoding]::new($false);[Console]::InputEncoding=$utf8;[Console]::OutputEncoding=$utf8;Add-Type -AssemblyName System.Security;$b64=[Console]::In.ReadToEnd().Trim();if([string]::IsNullOrEmpty($b64)){exit 2};$enc=[Convert]::FromBase64String($b64);$bytes=[System.Security.Cryptography.ProtectedData]::Unprotect($enc,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);[Console]::Out.Write($utf8.GetString($bytes))";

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
let loaded = false;
let lifecycle = 0;
let eventsBound = false;
let secretKey = "";
let pendingSecret = null;
let secretSaveTimer = null;
let pendingSecretRefresh = false;
let activeDpapi = null;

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

function envOpencodeKey() {
  return typeof process.env?.[OPENCODE_KEY_ENV] === "string" ? process.env[OPENCODE_KEY_ENV].trim() : "";
}

function enteredOpencodeKey(raw) {
  return raw && typeof raw === "object" && typeof raw.opencodeApiKey === "string" ? raw.opencodeApiKey.trim() : "";
}

function effectiveOpencodeKey() {
  return secretKey || envOpencodeKey();
}

function normalizeRefreshSeconds(raw) {
  const secs = toNum(raw && typeof raw === "object" ? raw.refreshSeconds : null);
  return Math.min(
    MAX_REFRESH_SECONDS,
    Math.max(MIN_REFRESH_SECONDS, secs === null ? DEFAULT_REFRESH_SECONDS : Math.round(secs)),
  );
}

/**
 * 设置快照：opencodeApiKey 字段是用户刚输入（或旧版残留）的明文 Key，只在内存与待加密队列中存在。
 * 有效密钥优先级：刚输入 > DPAPI 加密文件解密值 > 环境变量。
 */
function applyHostSettings(raw, at) {
  const source = raw && typeof raw === "object" ? raw : {};
  const entered = enteredOpencodeKey(source);
  const values = {
    refreshSeconds: normalizeRefreshSeconds(source),
    opencodeApiKey: entered || effectiveOpencodeKey(),
  };
  settingsCache = { at, values };
  return { entered, values };
}

function cacheSettings(raw, at) {
  const result = applyHostSettings(raw, at);
  if (result.entered) scheduleSecretSave(result.entered);
  return result.values;
}

// ── DPAPI 加密保存（仅 Windows；非 Windows 使用环境变量） ──────────────────────

function runDpapi(mode, input) {
  if (process.platform !== "win32") return Promise.resolve(null);
  const script = mode === "encrypt" ? DPAPI_ENCRYPT_SCRIPT : DPAPI_DECRYPT_SCRIPT;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      resolve(null);
      return;
    }
    activeDpapi = child;
    let out = "";
    let err = "";
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (activeDpapi === child) activeDpapi = null;
      if (value === null) {
        try {
          child.kill();
        } catch {
          // 忽略结束子进程失败
        }
      }
      resolve(value);
    };
    timer = setTimeout(() => finish(null), DPAPI_TIMEOUT_MS);
    child.on("error", () => finish(null));
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.length > MAX_SECRET_FILE_BYTES * 2) finish(null);
    });
    child.stderr.on("data", (chunk) => {
      err += chunk;
      if (err.length > 4096) finish(null);
    });
    child.on("close", (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      const value = out.trim();
      finish(value || null);
    });
    try {
      child.stdin.end(String(input ?? ""), "utf8");
    } catch {
      finish(null);
    }
  });
}

async function getDataDir() {
  if (typeof pi?.plugin?.getDataPath !== "function") return null;
  try {
    const dir = await pi.plugin.getDataPath();
    return typeof dir === "string" && dir ? dir : null;
  } catch {
    return null;
  }
}

async function readEncryptedSecret(dir) {
  try {
    const file = path.join(dir, SECRET_FILE_NAME);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_SECRET_FILE_BYTES) return "";
    const enc = (await fs.readFile(file, "utf8")).trim();
    return enc && /^[A-Za-z0-9+/=]+$/.test(enc) ? enc : "";
  } catch {
    return "";
  }
}

async function loadStoredSecret(generation) {
  if (process.platform !== "win32") return;
  const dir = await getDataDir();
  if (!dir || generation !== lifecycle || !loaded) return;
  const enc = await readEncryptedSecret(dir);
  if (!enc || generation !== lifecycle || !loaded) return;
  const key = await runDpapi("decrypt", enc);
  if (generation !== lifecycle || !loaded || typeof key !== "string") return;
  const clean = key.trim();
  if (!clean) return;
  secretKey = clean;
  if (!pendingSecret && !secretSaveTimer) settingsCache.values.opencodeApiKey = effectiveOpencodeKey();
}

function scheduleSecretSave(key) {
  pendingSecret = key;
  if (secretSaveTimer) clearTimeout(secretSaveTimer);
  secretSaveTimer = setTimeout(() => {
    secretSaveTimer = null;
    const pending = pendingSecret;
    pendingSecret = null;
    if (pending) void persistSecret(pending);
  }, SECRET_SAVE_DEBOUNCE_MS);
}

async function persistSecret(key) {
  if (process.platform !== "win32") return; // 非 Windows 不从明文设置保存；保留环境变量回退。
  const generation = lifecycle;
  const dir = await getDataDir();
  if (!dir || generation !== lifecycle || !loaded) return;
  const encrypted = await runDpapi("encrypt", key);
  if (generation !== lifecycle || !loaded) return;
  const enc = typeof encrypted === "string" ? encrypted.trim() : "";
  if (!enc || enc.length > MAX_SECRET_FILE_BYTES || !/^[A-Za-z0-9+/=]+$/.test(enc)) return;
  try {
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, SECRET_FILE_NAME);
    await fs.writeFile(file, enc, { encoding: "utf8", mode: 0o600 });
  } catch {
    return;
  }
  if (generation !== lifecycle || !loaded) return;
  secretKey = key;
  settingsCache.values.opencodeApiKey = effectiveOpencodeKey();
  // 加密成功后清空设置框，避免明文长期留在宿主设置里；若失败，下次启动会再次尝试迁移。
  try {
    await pi.plugin.setSettings?.({ opencodeApiKey: "" });
  } catch {
    // 保留内存中的有效 Key；明文设置下次加载时仍会被重新加密
  }
  if (generation !== lifecycle || !loaded) return;
  if (activeState.active && activeState.kind === "opencode") {
    if (refreshing) {
      pendingSecretRefresh = true;
    } else {
      snapshot = {
        kind: "opencode",
        status: "loading",
        meters: null,
        plan: null,
        fetchedAt: 0,
        lastAttemptAt: 0,
        error: null,
      };
      startRefresh("opencode", activeState.key);
    }
  }
}

async function preloadSecrets() {
  const generation = lifecycle;
  let raw = {};
  try {
    raw = (await pi.plugin.getSettings?.()) ?? {};
  } catch {
    raw = {};
  }
  if (generation !== lifecycle || !loaded) return;
  const { entered } = applyHostSettings(raw, Date.now());
  if (entered) {
    // 旧版明文设置或刚输入的 Key：先使用它，并尽快加密保存 + 清空设置框。
    scheduleSecretSave(entered);
    return;
  }
  await loadStoredSecret(generation);
}

async function getSettings() {
  const now = Date.now();
  if (now - settingsCache.at > SETTINGS_TTL_MS) {
    let raw = {};
    try {
      raw = (await pi.plugin.getSettings()) ?? {};
    } catch {
      raw = {};
    }
    return cacheSettings(raw, Date.now());
  }
  return settingsCache.values;
}

async function getModels() {
  const now = Date.now();
  if (now - modelsCache.at > MODELS_TTL_MS) {
    let items = [];
    try {
      const res = await pi.models.list();
      // 有界缓存：只保留前 MAX_MODELS 条并复制为只读快照，避免长期持有宿主返回的数组。
      if (Array.isArray(res)) items = res.slice(0, MAX_MODELS);
    } catch {
      items = [];
    }
    modelsCache = { at: Date.now(), items };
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

/**
 * Codex CLI 凭据只读固定路径 ~/.codex/auth.json。
 * 不接受环境变量改路径；先 lstat 拒绝符号链接/目录，再用同一文件描述符校验并限长读取。
 */
async function readCodexAuth() {
  const file = path.join(os.homedir(), ".codex", "auth.json");
  let handle = null;
  try {
    const linkStat = await fs.lstat(file);
    if (!linkStat.isFile() || linkStat.size === 0 || linkStat.size > MAX_AUTH_BYTES) return null;
    handle = await fs.open(file, "r");
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_AUTH_BYTES) return null;
    if (stat.dev !== linkStat.dev || stat.ino !== linkStat.ino) return null;
    const buffer = Buffer.allocUnsafe(stat.size);
    const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
    if (!bytesRead) return null;
    const data = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
    const tokens = data && data.tokens && typeof data.tokens === "object" ? data.tokens : {};
    const token =
      (typeof tokens.access_token === "string" && tokens.access_token.trim()) ||
      (typeof data?.access_token === "string" && data.access_token.trim()) ||
      "";
    if (!token) return null;
    const accountId =
      typeof tokens.account_id === "string" && tokens.account_id.trim() ? tokens.account_id.trim() : null;
    return { token, accountId };
  } catch {
    return null;
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // 忽略关闭失败
      }
    }
  }
}

/** 响应只接受有限大小的 JSON；超限或非 JSON 一律按 malformed 处理。 */
function parseJsonResponse(response) {
  const text = typeof response?.bodyText === "string" ? response.bodyText : "";
  if (!text || text.length > MAX_RESPONSE_CHARS) return null;
  try {
    const data = JSON.parse(text);
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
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
    const body = parseJsonResponse(response);
    if (!body) return { status: "malformed" };
    const meters = codexMeters(body);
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
  const body = parseJsonResponse(response);
  if (!body) return { status: "malformed" };
  const meters = opencodeMeters(body);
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
  if (refreshing || !loaded) return;
  refreshing = true;
  const generation = lifecycle;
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

    // 卸载/重载后丢弃在途请求的结果，避免旧生命周期写回新状态。
    if (generation !== lifecycle || !loaded) return;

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
      pendingSecretRefresh = false;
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
    if (pendingSecretRefresh) {
      pendingSecretRefresh = false;
      if (activeState.active && activeState.kind === "opencode") {
        snapshot = {
          kind: "opencode",
          status: "loading",
          meters: null,
          plan: null,
          fetchedAt: 0,
          lastAttemptAt: 0,
          error: null,
        };
        startRefresh("opencode", activeState.key);
      }
    }
  })();
}

// ── 生命周期与设置变更 ───────────────────────────────────────────────────────

function onSettingsChanged(next) {
  if (!loaded) return;
  const entered = enteredOpencodeKey(next);
  if (!entered && pendingSecret) {
    // 用户在防抖窗口内自己清空了设置框：取消尚未加密的旧输入。
    pendingSecret = null;
    if (secretSaveTimer) {
      clearTimeout(secretSaveTimer);
      secretSaveTimer = null;
    }
  }
  cacheSettings(next, Date.now());
}

async function onLoad() {
  if (loaded) await onUnload();
  loaded = true;
  lifecycle++;
  secretKey = "";
  pendingSecret = null;
  pendingSecretRefresh = false;
  if (secretSaveTimer) {
    clearTimeout(secretSaveTimer);
    secretSaveTimer = null;
  }
  if (activeDpapi) {
    try {
      activeDpapi.kill();
    } catch {
      // 忽略旧子进程结束失败
    }
    activeDpapi = null;
  }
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
  if (pi?.events && typeof pi.events.on === "function") {
    try {
      pi.events.on("plugin:settingsChanged", onSettingsChanged);
      eventsBound = true;
    } catch {
      eventsBound = false;
    }
  }
  await preloadSecrets();
}

async function onUnload() {
  loaded = false;
  lifecycle++;
  refreshing = false;
  pendingSecretRefresh = false;
  pendingSecret = null;
  if (secretSaveTimer) {
    clearTimeout(secretSaveTimer);
    secretSaveTimer = null;
  }
  if (activeDpapi) {
    try {
      activeDpapi.kill();
    } catch {
      // 忽略卸载阶段结束子进程失败
    }
    activeDpapi = null;
  }
  secretKey = "";
  if (eventsBound) {
    try {
      pi?.events?.off?.("plugin:settingsChanged", onSettingsChanged);
    } catch {
      // 忽略卸载阶段的事件解绑错误
    }
    eventsBound = false;
  }
  // 释放缓存与快照引用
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
  if (!loaded) return { active: false, status: "hidden" };

  const generation = lifecycle;
  const models = await getModels();
  if (generation !== lifecycle || !loaded) return { active: false, status: "hidden" };
  const context = resolveActive(models, args?.modelLabel);
  const now = Date.now();

  if (!context.active) {
    activeState = { active: false, key: "", kind: null };
    return { active: false, status: "hidden" };
  }

  const justActivated = !activeState.active || activeState.key !== context.key;
  activeState = { active: true, key: context.key, kind: context.kind };

  const settings = await getSettings();
  if (generation !== lifecycle || !loaded) return { active: false, status: "hidden" };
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
    lastAttemptAt: snapshot.lastAttemptAt,
    error: snapshot.error,
    refreshing,
    refreshSeconds: settings.refreshSeconds,
    providerId: context.providerId,
  };
}

module.exports = { onLoad, onUnload, onRendererCall };
