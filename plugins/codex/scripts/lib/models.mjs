import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveIsolatedCodexHome } from "./codex-home.mjs";
import { normalizeRequestedModel } from "./setup-config.mjs";

const MAX_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_MODELS = 1000;
const SNAPSHOT_FILE = "models-snapshot.json";
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const EFFORT_RE = /^[a-z][a-z0-9_-]{0,63}$/;

// Catalog strings are untrusted display text, including JSON consumed by agents.
const text = value => typeof value === "string"
  ? value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 1024) : "";
const contextWindow = value => Number.isSafeInteger(value) && value > 0 ? value : null;
const efforts = (values, key) => [...new Set((Array.isArray(values) ? values : [])
  .map(value => value?.[key]).filter(value => typeof value === "string" && value === value.trim() && EFFORT_RE.test(value)))];
const serviceTiers = values => {
  if (!Array.isArray(values)) return null;
  const ids = [...new Set(values
    .map(value => typeof value === "string" ? value : value?.id)
    .filter(value => typeof value === "string" && value === value.trim() && /^[a-z][a-z0-9_-]{0,63}$/.test(value)))];
  return values.length && !ids.length ? null : ids;
};

function normalizeModel(model, source) {
  if (!model || typeof model !== "object") return null;
  const cache = source === "cache", rawSlug = cache ? model.slug : model.model;
  const slug = typeof rawSlug === "string" ? normalizeRequestedModel(rawSlug) : null;
  // Slugs become dispatch arguments. Validate the full token after the same
  // alias normalization as saved preferences; never sanitize or truncate it.
  if (!slug || !SLUG_RE.test(slug)) return null;
  // Whitelist public catalog fields: never forward cache identity or runtime/account data.
  return {
    slug,
    displayName: text(cache ? model.display_name : model.displayName) || slug,
    description: text(model.description),
    efforts: efforts(cache ? model.supported_reasoning_levels : model.supportedReasoningEfforts, cache ? "effort" : "reasoningEffort"),
    defaultEffort: text(cache ? model.default_reasoning_level : model.defaultReasoningEffort) || null,
    serviceTiers: serviceTiers(cache ? (model.service_tiers ?? model.serviceTiers) : model.serviceTiers),
    contextWindow: contextWindow(cache ? model.context_window : model.contextWindow),
    visibility: (cache ? model.visibility === "hide" : model.hidden === true) ? "hide" : "list"
  };
}

function readCacheText(file, { noFollow = false } = {}) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (noFollow ? (fs.constants.O_NOFOLLOW ?? 0) : 0);
  const fd = fs.openSync(file, flags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_CACHE_BYTES) return null;
    // One extra byte detects growth after fstat without an unbounded read.
    const buffer = Buffer.alloc(stat.size + 1);
    let bytes = 0, count;
    while (bytes < buffer.length && (count = fs.readSync(fd, buffer, bytes, buffer.length - bytes, null)) > 0) bytes += count;
    if (bytes > stat.size) return null;
    return buffer.toString("utf8", 0, bytes);
  } finally { fs.closeSync(fd); }
}

function safeSnapshotPath(env) {
  const home = resolveIsolatedCodexHome(env);
  const duetDir = path.join(home, "duet");
  const file = path.join(duetDir, SNAPSHOT_FILE);
  const check = target => {
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) return null;
    return stat;
  };
  const homeStat = check(home);
  if (homeStat === null || (homeStat && !homeStat.isDirectory())) return null;
  const duetStat = check(duetDir);
  if (duetStat === null || (duetStat && !duetStat.isDirectory())) return null;
  const fileStat = check(file);
  if (fileStat === null || (fileStat && (!fileStat.isFile() || fileStat.nlink > 1))) return null;
  return { home, duetDir, file };
}

// Persist a sanitized snapshot of a successful live model/list response under
// <isolated>/duet/models-snapshot.json so offline setup can validate newly
// advertised slugs even when Codex leaves an older fresh models_cache.json.
function writeModelSnapshot(catalog, env = process.env) {
  let temp;
  try {
    const target = safeSnapshotPath(env);
    if (!target) return;
    fs.mkdirSync(target.duetDir, { recursive: true, mode: 0o700 });
    if (!safeSnapshotPath(env)) return;
    const payload = {
      version: 1,
      source: "app-server",
      fetchedAt: catalog.fetchedAt,
      models: catalog.models.map(({ slug, efforts: supportedEfforts, visibility }) => ({
        slug,
        efforts: supportedEfforts,
        visibility
      }))
    };
    temp = path.join(target.duetDir, `.${SNAPSHOT_FILE}.${process.pid}.${randomUUID()}.tmp`);
    fs.writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    if (!safeSnapshotPath(env)) return;
    fs.renameSync(temp, target.file);
    temp = null;
  } catch { /* Advisory snapshot write must never fail model discovery. */ }
  finally {
    if (temp) try { fs.rmSync(temp, { force: true }); } catch { /* best effort */ }
  }
}

// Malformed, oversized, or unsafe snapshots are ignored and never fatal.
export function readModelSnapshot(env = process.env) {
  try {
    const target = safeSnapshotPath(env);
    if (!target) return null;
    const raw = readCacheText(target.file, { noFollow: true });
    if (raw === null) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (parsed.version !== 1 || parsed.source !== "app-server") return null;
    const fetchedMs = typeof parsed.fetchedAt === "string" ? Date.parse(parsed.fetchedAt) : NaN;
    if (!Number.isFinite(fetchedMs)) return null;
    if (!Array.isArray(parsed.models) || parsed.models.length > MAX_MODELS) return null;
    const models = [];
    for (const item of parsed.models) {
      if (!item || typeof item !== "object" || Array.isArray(item) || typeof item.slug !== "string") return null;
      const slug = normalizeRequestedModel(item.slug);
      if (!slug || !SLUG_RE.test(slug)) return null;
      if (item.efforts !== undefined && (!Array.isArray(item.efforts) ||
        item.efforts.some(value => typeof value !== "string" || value !== value.trim() || !EFFORT_RE.test(value)))) return null;
      if (item.visibility !== undefined && item.visibility !== "list" && item.visibility !== "hide") return null;
      models.push({
        slug,
        efforts: item.efforts ? [...new Set(item.efforts)] : [],
        visibility: item.visibility === "hide" ? "hide" : "list"
      });
    }
    return { source: "app-server", fetchedAt: new Date(fetchedMs).toISOString(), models };
  } catch { return null; }
}

// Setup and hooks use only these read-only local catalog paths; neither starts a runtime.
export function readModelCache(env = process.env) {
  try {
    const cache = JSON.parse(readCacheText(path.join(resolveIsolatedCodexHome(env), "models_cache.json")));
    // Oversized catalogs are unavailable rather than silently incomplete.
    if (!Array.isArray(cache?.models) || cache.models.length > MAX_MODELS) return null;
    const models = [...cache.models].sort((a, b) => (a?.priority ?? Infinity) - (b?.priority ?? Infinity))
      .map(model => normalizeModel(model, "cache")).filter(Boolean);
    const droppedInvalid = cache.models.length - models.length;
    const fetchedMs = typeof cache.fetched_at === "string" ? Date.parse(cache.fetched_at) : NaN;
    const fetchedAt = Number.isFinite(fetchedMs) ? new Date(fetchedMs).toISOString() : null;
    return { source: "cache", fetchedAt, models, droppedInvalid };
  } catch { return null; }
}

export function cachedReasoningEfforts(env = process.env) {
  return new Set([
    ...(readModelCache(env)?.models.flatMap(model => model.efforts) ?? []),
    ...(readModelSnapshot(env)?.models.flatMap(model => model.efforts) ?? [])
  ]);
}

function classifyModelFallback(error) {
  if (error?.code === "ETIMEDOUT") return "timeout";
  if (error?.code === "INVALID_MODEL_CATALOG" || error?.data?.line !== undefined) return "invalid";
  return "unavailable";
}

export async function listModels({ env = process.env, cwd = process.cwd(), all = false, timeoutMs = 10000 } = {}) {
  // Validate isolation before even attempting runtime startup or cache fallback.
  resolveIsolatedCodexHome(env);
  let client, catalog, fallbackReason;
  const deadline = Date.now() + timeoutMs;
  try {
    const { CodexAppServerClient } = await import("./app-server.mjs");
    client = await CodexAppServerClient.connect(cwd, { env, disableBroker: true, connectTimeoutMs: timeoutMs, connectDeadline: deadline });
    const models = [], cursors = new Set();
    let processed = 0, droppedInvalid = 0;
    let cursor = null;
    do {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw Object.assign(new Error("Model listing timed out."), { code: "ETIMEDOUT" });
      // Codex 0.146.0 exposes this API; the local dispatch-only method map omits it.
      const page = await client.request(/** @type {any} */ ("model/list"), { cursor, limit: 100, includeHidden: true }, { timeoutMs: remaining });
      if (!Array.isArray(page?.data)) throw Object.assign(new Error("Invalid model list."), { code: "INVALID_MODEL_CATALOG" });
      if (page.data.length > MAX_MODELS - processed) throw Object.assign(new Error("Model catalog exceeds the entry limit."), { code: "INVALID_MODEL_CATALOG" });
      processed += page.data.length;
      for (const item of page.data) {
        const model = normalizeModel(item, "app-server");
        if (model) models.push(model);
        else droppedInvalid++;
      }
      cursor = page.nextCursor ?? null;
      if (cursor !== null && (typeof cursor !== "string" || cursors.has(cursor))) throw Object.assign(new Error("Invalid model cursor."), { code: "INVALID_MODEL_CATALOG" });
      cursors.add(cursor);
    } while (cursor !== null);
    catalog = { source: "app-server", fetchedAt: new Date().toISOString(), models, droppedInvalid };
    writeModelSnapshot(catalog, env);
  } catch (error) {
    // Errors can contain runtime diagnostics/account details. Never print them here.
    fallbackReason = classifyModelFallback(error);
  } finally {
    if (client) await client.close();
  }
  if (!catalog) {
    const cached = readModelCache(env);
    if (cached) catalog = { ...cached, fallbackReason };
  }
  if (!catalog) throw new Error("Codex models are unavailable from the app-server and isolated model cache. Run /fugato:setup to check the runtime and sign in, then retry fugato models.");
  return { ...catalog, models: catalog.models.filter(model => all || model.visibility !== "hide") };
}

export function renderModels(report) {
  const clean = value => text(String(value ?? "unknown"));
  const rows = report.models.map(model => [model.slug, model.displayName, model.efforts.join(", ") || "none listed", model.defaultEffort,
    model.contextWindow, model.inUse.join(", ") || "—", model.description].map(clean).join(" | "));
  const { strong, effort, routine } = report.tiers;
  const claudeRows = report.roles?.roles?.filter(row => row.backend === "claude").map(row => `${row.id} claude/inherit`) ?? [];
  return [`Models source: ${clean(report.source)}; fetched: ${clean(report.fetchedAt)}; invalid entries dropped: ${clean(report.droppedInvalid)}`,
    "Slug | Display name | Supported efforts | Default effort | Context window | In use | Description", ...rows,
    `Roleless defaults: model ${clean(strong.value)}/${clean(effort.value)} (model: ${clean(strong.source)}, effort: ${clean(effort.source)}); ultra routine model ${clean(routine.value)} (${clean(routine.source)})`,
    ...(claudeRows.length ? [`Claude role rows: ${claudeRows.join(", ")}`] : []), ""].join("\n");
}
