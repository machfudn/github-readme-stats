import type { Context } from "hono";
// @ts-ignore
import { getCardColors } from "../src/common/color.js";
import type { Bindings } from "../src/types/env.ts";

const DEFAULT_STALE_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
const FALLBACK_CACHE_SECONDS = 300; // 5 minutes for stale/degraded fallback
const DEFAULT_STATIC_FALLBACK_BRANCHES = ["svg-cards", "main", "master"];
const DEFAULT_STATIC_FALLBACK_DIR = "profile-cards";
const DEFAULT_STATIC_FALLBACK_TIMEOUT_MS = 2500;
const MAX_STATIC_FALLBACK_CANDIDATES = 12;
const HEADER_CACHED_AT = "X-GRS-Cached-At";
const HEADER_FRESH_TTL = "X-GRS-Fresh-TTL";

export type EdgeCacheStore = {
  match: (request: Request | string) => Promise<Response | undefined>;
  put: (request: Request | string, response: Response) => Promise<void>;
};

export type EdgeCacheOptions = {
  cache?: EdgeCacheStore | null;
  kv?: KVNamespace;
  now?: () => number;
  waitUntil?: (promise: Promise<unknown>) => void;
  fetcher?: typeof fetch;
};

type KvStoredSvg = {
  body: string;
  contentType: string;
  cachedAt: number;
  freshTtl?: number;
};

const CARD_PATHS = new Set([
  "/api",
  "/api/stats",
  "/api/pin",
  "/api/top-langs",
  "/api/streak",
  "/api/gist",
  "/api/wakatime",
]);

const CARD_STATIC_SLUGS: Record<string, string> = {
  "/api": "stats",
  "/api/top-langs": "top-langs",
  "/api/streak": "streak",
  "/api/wakatime": "wakatime",
};

const STATIC_FALLBACK_QUERY_KEYS = new Set([
  "fallback_repo",
  "fallback_branch",
  "fallback_dir",
]);

export function normalizeCardPath(pathname: string): string {
  const trimmed =
    pathname.length > 1 && pathname.endsWith("/")
      ? pathname.slice(0, -1)
      : pathname;
  return trimmed === "/api/stats" ? "/api" : trimmed;
}

export function isCacheableCardPath(pathname: string): boolean {
  return CARD_PATHS.has(normalizeCardPath(pathname));
}

export function buildNormalizedCacheQuery(
  query: Record<string, unknown>,
): string {
  const params = new URLSearchParams();
  const keys = Object.keys(query).sort();
  for (const key of keys) {
    if (STATIC_FALLBACK_QUERY_KEYS.has(key)) continue;
    const raw = query[key];
    if (raw === undefined || raw === null || raw === "") continue;
    if (Array.isArray(raw)) {
      const normalizedValues = raw
        .map((v) => String(v))
        .filter((v) => v !== "")
        .sort();
      for (const val of normalizedValues) {
        params.append(key, val);
      }
      continue;
    }
    const strVal = String(raw);
    const value =
      key === "username" || key === "user" ? strVal.toLowerCase() : strVal;
    params.append(key, value);
  }
  return params.toString();
}

export async function buildCacheKeys(
  pathname: string,
  query: Record<string, unknown>,
): Promise<{ freshUrl: string; staleUrl: string; kvKey: string }> {
  const canonicalPath = normalizeCardPath(pathname);
  const qs = buildNormalizedCacheQuery(query);
  const suffix = qs ? `${canonicalPath}?${qs}` : canonicalPath;
  const freshUrl = `https://grs-edge-cache.internal/fresh${suffix}`;
  const staleUrl = `https://grs-edge-cache.internal/stale${suffix}`;

  let kvKey = `svg:v1:${suffix}`;
  if (kvKey.length > 480 && typeof crypto !== "undefined" && crypto.subtle) {
    const encoded = new TextEncoder().encode(suffix);
    const digest = await crypto.subtle.digest("SHA-256", encoded);
    const hex = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    kvKey = `svg:v1:${canonicalPath}:${hex}`;
  }

  return { freshUrl, staleUrl, kvKey };
}

export function isErrorSvgResponse(body: string): boolean {
  return (
    body.includes("Something went wrong!") &&
    body.includes('data-testid="message"')
  );
}

export function parseMaxAgeSeconds(cacheControl: string | null): number {
  if (!cacheControl) return 0;
  const lower = cacheControl.toLowerCase();
  if (lower.includes("no-store") || lower.includes("no-cache")) {
    return 0;
  }
  const match = /(?:^|,\s*)max-age=(\d+)/i.exec(cacheControl);
  if (!match) return 0;
  const parsed = parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function getDefaultCacheStorage(): EdgeCacheStore | null {
  try {
    const cacheStorage = (
      globalThis as unknown as { caches?: { default?: EdgeCacheStore } }
    ).caches;
    return cacheStorage?.default ?? null;
  } catch {
    return null;
  }
}

function scheduleBackgroundTask(
  c: Context<{ Bindings: Bindings }>,
  task: Promise<unknown>,
  customWaitUntil?: (promise: Promise<unknown>) => void,
): void {
  const safeTask = task.catch(() => undefined);
  if (customWaitUntil) {
    customWaitUntil(safeTask);
    return;
  }
  try {
    c.executionCtx.waitUntil(safeTask);
  } catch {
    // Outside Cloudflare Workers runtime (e.g. Node.js tests)
  }
}

export function withSvgHeaders(headers: Headers): Headers {
  const next = new Headers(headers);
  const contentType = next.get("Content-Type") || "";
  if (!contentType || contentType.toLowerCase() === "image/svg+xml") {
    next.set("Content-Type", "image/svg+xml; charset=utf-8");
  }
  if (!next.has("X-Content-Type-Options")) {
    next.set("X-Content-Type-Options", "nosniff");
  }
  return next;
}

function buildClientResponseFromCached(
  body: string,
  contentType: string,
  cacheControl: string,
  xCache: string,
): Response {
  const headers = withSvgHeaders(
    new Headers({
      "Content-Type": contentType || "image/svg+xml; charset=utf-8",
      "Cache-Control": cacheControl,
      "X-Cache": xCache,
    }),
  );
  return new Response(body, { status: 200, headers });
}

async function storeValidSvgCaches({
  cache,
  kv,
  freshUrl,
  staleUrl,
  kvKey,
  body,
  contentType,
  freshTtlSeconds,
  nowMs,
}: {
  cache: EdgeCacheStore | null;
  kv?: KVNamespace;
  freshUrl: string;
  staleUrl: string;
  kvKey: string;
  body: string;
  contentType: string;
  freshTtlSeconds: number;
  nowMs: number;
}): Promise<void> {
  const tasks: Promise<unknown>[] = [];
  if (cache && freshTtlSeconds > 0) {
    const l1Headers = withSvgHeaders(
      new Headers({
        "Content-Type": contentType,
        // Keep in Cloudflare Cache API longer so SWR can serve stale while revalidating
        "Cache-Control": `public, max-age=${DEFAULT_STALE_TTL_SECONDS}`,
        [HEADER_CACHED_AT]: String(nowMs),
        [HEADER_FRESH_TTL]: String(freshTtlSeconds),
      }),
    );
    tasks.push(
      cache.put(
        freshUrl,
        new Response(body, { status: 200, headers: new Headers(l1Headers) }),
      ),
    );
    tasks.push(
      cache.put(
        staleUrl,
        new Response(body, { status: 200, headers: new Headers(l1Headers) }),
      ),
    );
  }
  if (kv) {
    const payload: KvStoredSvg = {
      body,
      contentType,
      cachedAt: nowMs,
      freshTtl: freshTtlSeconds,
    };
    tasks.push(
      kv.put(kvKey, JSON.stringify(payload), {
        expirationTtl: DEFAULT_STALE_TTL_SECONDS,
      }),
    );
  }
  await Promise.allSettled(tasks);
}

async function readStaleBackup({
  cache,
  kv,
  staleUrl,
  kvKey,
}: {
  cache: EdgeCacheStore | null;
  kv?: KVNamespace;
  staleUrl: string;
  kvKey: string;
}): Promise<{ body: string; contentType: string } | null> {
  if (cache) {
    try {
      const staleRes = await cache.match(staleUrl);
      if (staleRes) {
        const body = await staleRes.text();
        if (body && !isErrorSvgResponse(body)) {
          return {
            body,
            contentType:
              staleRes.headers.get("Content-Type") ||
              "image/svg+xml; charset=utf-8",
          };
        }
      }
    } catch {
      // Ignore cache read failure and fall through to KV
    }
  }

  if (kv) {
    try {
      const stored = (await kv.get(kvKey, "json")) as KvStoredSvg | null;
      if (stored?.body && !isErrorSvgResponse(stored.body)) {
        return {
          body: stored.body,
          contentType: stored.contentType || "image/svg+xml; charset=utf-8",
        };
      }
    } catch {
      // Ignore KV read failure
    }
  }

  return null;
}

function firstQueryString(value: unknown): string {
  if (Array.isArray(value)) {
    return typeof value[0] === "string" ? value[0].trim() : "";
  }
  return typeof value === "string" ? value.trim() : "";
}

function isValidGitHubRepo(repo: string): boolean {
  return (
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) && !repo.includes("..")
  );
}

function isValidGitSegment(segment: string): boolean {
  if (!/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(segment)) {
    return false;
  }
  return !segment.split("/").some((part) => part === "." || part === "..");
}

function normalizeFallbackDir(rawDir: string): string | null {
  const trimmed = rawDir.trim().replace(/^\/+|\/+$/g, "");
  if (trimmed === "" || trimmed === ".") {
    return "";
  }
  return isValidGitSegment(trimmed) ? trimmed : null;
}

function parseHexLuminance(hexColor: string): number | null {
  const clean = hexColor.replace(/^#/, "");
  let rgbHex = clean;
  if (clean.length === 3 || clean.length === 4) {
    if (clean.length === 4 && clean[3].toLowerCase() === "0") {
      return null;
    }
    rgbHex = clean
      .slice(0, 3)
      .split("")
      .map((ch) => ch + ch)
      .join("");
  } else if (clean.length === 8) {
    if (clean.slice(6, 8).toLowerCase() === "00") {
      return null;
    }
    rgbHex = clean.slice(0, 6);
  } else if (clean.length !== 6) {
    return null;
  }

  const r = parseInt(rgbHex.slice(0, 2), 16);
  const g = parseInt(rgbHex.slice(2, 4), 16);
  const b = parseInt(rgbHex.slice(4, 6), 16);
  if ([r, g, b].some(Number.isNaN)) return null;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

function resolveThemePolarity(themeName: string): "dark" | "light" {
  try {
    const colors = getCardColors({ theme: themeName || "default" });
    const bgHex = Array.isArray(colors.bgColor)
      ? colors.bgColor[1] || ""
      : colors.bgColor;
    const bgLum = parseHexLuminance(bgHex);
    if (bgLum !== null) {
      return bgLum < 0.5 ? "dark" : "light";
    }
    // Transparent backgrounds rely on text luminance (dark text implies light mode)
    const textLum = parseHexLuminance(colors.textColor);
    if (textLum !== null) {
      return textLum >= 0.5 ? "dark" : "light";
    }
  } catch {
    // Fall back to light polarity if color lookup fails
  }
  return "light";
}

function parseCommaList(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Build candidate raw.githubusercontent.com URLs for static SVG fallback,
 * supporting both default branches (main/master) and custom external branches/folders.
 */
export function buildStaticFallbackUrls({
  pathname,
  query,
  env,
}: {
  pathname: string;
  query: Record<string, unknown>;
  env?: Bindings;
}): string[] {
  const canonicalPath = normalizeCardPath(pathname);
  const cardSlug = CARD_STATIC_SLUGS[canonicalPath];
  if (!cardSlug) return [];

  const username =
    firstQueryString(query.username) || firstQueryString(query.user);
  const requestedRepo =
    firstQueryString(query.fallback_repo) ||
    (env?.STATIC_FALLBACK_REPO || "").trim() ||
    (username ? `${username}/${username}` : "");
  if (!requestedRepo || !isValidGitHubRepo(requestedRepo)) {
    return [];
  }

  const explicitBranch = firstQueryString(query.fallback_branch);
  const rawBranches = explicitBranch
    ? [explicitBranch]
    : env?.STATIC_FALLBACK_BRANCHES
      ? parseCommaList(env.STATIC_FALLBACK_BRANCHES)
      : DEFAULT_STATIC_FALLBACK_BRANCHES;
  const branches = Array.from(new Set(rawBranches)).filter(isValidGitSegment);
  if (branches.length === 0) return [];

  const rawDirInput =
    query.fallback_dir !== undefined
      ? firstQueryString(query.fallback_dir)
      : env?.STATIC_FALLBACK_DIR !== undefined
        ? env.STATIC_FALLBACK_DIR
        : DEFAULT_STATIC_FALLBACK_DIR;
  const rawDirs = rawDirInput.includes(",")
    ? parseCommaList(rawDirInput)
    : [rawDirInput];
  const dirs = Array.from(
    new Set(
      rawDirs.map(normalizeFallbackDir).filter((d): d is string => d !== null),
    ),
  );
  if (dirs.length === 0) return [];

  const theme = firstQueryString(query.theme);
  const polarity = resolveThemePolarity(theme);
  const fileCandidates: string[] = [];
  if (theme && /^[A-Za-z0-9_-]+$/.test(theme)) {
    fileCandidates.push(`${cardSlug}-${theme.toLowerCase()}.svg`);
  }
  fileCandidates.push(`${cardSlug}-${polarity}.svg`);
  fileCandidates.push(`${cardSlug}.svg`);
  const uniqueFiles = Array.from(new Set(fileCandidates));

  const urls: string[] = [];
  for (const branch of branches) {
    for (const dir of dirs) {
      for (const file of uniqueFiles) {
        const pathPart = dir ? `${dir}/${file}` : file;
        urls.push(
          `https://raw.githubusercontent.com/${requestedRepo}/${branch}/${pathPart}`,
        );
        if (urls.length >= MAX_STATIC_FALLBACK_CANDIDATES) {
          return urls;
        }
      }
    }
  }
  return urls;
}

async function readStaticGitHubFallback({
  pathname,
  query,
  env,
  fetcher,
}: {
  pathname: string;
  query: Record<string, unknown>;
  env?: Bindings;
  fetcher?: typeof fetch;
}): Promise<{ body: string; contentType: string } | null> {
  const urls = buildStaticFallbackUrls({ pathname, query, env });
  const fetchFn = fetcher ?? (typeof fetch === "function" ? fetch : undefined);
  if (urls.length === 0 || !fetchFn) return null;

  const parsedTimeout = Number(env?.STATIC_FALLBACK_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(parsedTimeout) && parsedTimeout > 0
      ? parsedTimeout
      : DEFAULT_STATIC_FALLBACK_TIMEOUT_MS;

  const controller =
    typeof AbortController !== "undefined" ? new AbortController() : undefined;
  const timer = controller
    ? setTimeout(() => controller.abort(), timeoutMs)
    : undefined;

  try {
    const results = await Promise.all(
      urls.map(async (url) => {
        try {
          const res = await fetchFn(url, {
            signal: controller?.signal,
            headers: { Accept: "image/svg+xml, text/plain;q=0.9, */*;q=0.8" },
          });
          if (!res.ok) return null;
          const body = await res.text();
          if (!body || !body.includes("<svg") || isErrorSvgResponse(body)) {
            return null;
          }
          return {
            body,
            contentType:
              res.headers.get("Content-Type") || "image/svg+xml; charset=utf-8",
          };
        } catch {
          return null;
        }
      }),
    );

    return results.find((item) => item !== null) ?? null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function executeWithEdgeCache({
  c,
  pathname,
  query,
  runHandler,
  options = {},
}: {
  c: Context<{ Bindings: Bindings }>;
  pathname: string;
  query: Record<string, unknown>;
  runHandler: (overrideQuery?: Record<string, unknown>) => Promise<Response>;
  options?: EdgeCacheOptions;
}): Promise<Response> {
  const cache =
    options.cache !== undefined ? options.cache : getDefaultCacheStorage();
  const kv = options.kv ?? c.env?.STATS_CACHE;
  const now = options.now ?? (() => Date.now());
  const nowMs = now();

  const { freshUrl, staleUrl, kvKey } = await buildCacheKeys(pathname, query);

  // 1. Check L1 Fresh / SWR cache, then L2 KV (important on *.workers.dev where caches.default is a no-op)
  const triggerBackgroundRevalidate = () => {
    const revalidatePromise = (async () => {
      const freshRes = await runHandler();
      const freshBody = await freshRes.text();
      const freshMaxAge = parseMaxAgeSeconds(
        freshRes.headers.get("Cache-Control"),
      );
      if (
        freshRes.status === 200 &&
        freshMaxAge > 0 &&
        freshBody &&
        !isErrorSvgResponse(freshBody)
      ) {
        await storeValidSvgCaches({
          cache,
          kv,
          freshUrl,
          staleUrl,
          kvKey,
          body: freshBody,
          contentType:
            freshRes.headers.get("Content-Type") ||
            "image/svg+xml; charset=utf-8",
          freshTtlSeconds: freshMaxAge,
          nowMs: now(),
        });
      }
    })();

    scheduleBackgroundTask(c, revalidatePromise, options.waitUntil);
  };

  if (cache) {
    try {
      const cached = await cache.match(freshUrl);
      if (cached) {
        const body = await cached.text();
        if (body && !isErrorSvgResponse(body)) {
          const cachedAt = Number(cached.headers.get(HEADER_CACHED_AT) || 0);
          const freshTtl = Number(cached.headers.get(HEADER_FRESH_TTL) || 0);
          const ageSeconds =
            cachedAt > 0 ? Math.max(0, (nowMs - cachedAt) / 1000) : 0;
          const contentType =
            cached.headers.get("Content-Type") ||
            "image/svg+xml; charset=utf-8";

          if (freshTtl > 0 && ageSeconds <= freshTtl) {
            const remaining = Math.max(1, Math.floor(freshTtl - ageSeconds));
            return buildClientResponseFromCached(
              body,
              contentType,
              `max-age=${remaining}, s-maxage=${remaining}, stale-while-revalidate=86400`,
              "HIT",
            );
          }

          // Expired fresh window: serve stale immediately & revalidate in background
          triggerBackgroundRevalidate();

          return buildClientResponseFromCached(
            body,
            contentType,
            `max-age=${FALLBACK_CACHE_SECONDS}, s-maxage=${FALLBACK_CACHE_SECONDS}, stale-while-revalidate=86400`,
            "STALE-REVALIDATING",
          );
        }
      }
    } catch {
      // Continue to L2 KV / live execution if cache.match fails
    }
  }

  if (kv) {
    try {
      const stored = (await kv.get(kvKey, "json")) as KvStoredSvg | null;
      if (stored?.body && !isErrorSvgResponse(stored.body)) {
        const freshTtl = Number(stored.freshTtl || 0);
        const ageSeconds =
          stored.cachedAt > 0
            ? Math.max(0, (nowMs - stored.cachedAt) / 1000)
            : 0;
        const contentType =
          stored.contentType || "image/svg+xml; charset=utf-8";

        if (freshTtl > 0 && ageSeconds <= freshTtl) {
          const remaining = Math.max(1, Math.floor(freshTtl - ageSeconds));
          return buildClientResponseFromCached(
            stored.body,
            contentType,
            `max-age=${remaining}, s-maxage=${remaining}, stale-while-revalidate=86400`,
            "HIT-KV",
          );
        }

        triggerBackgroundRevalidate();

        return buildClientResponseFromCached(
          stored.body,
          contentType,
          `max-age=${FALLBACK_CACHE_SECONDS}, s-maxage=${FALLBACK_CACHE_SECONDS}, stale-while-revalidate=86400`,
          "STALE-REVALIDATING",
        );
      }
    } catch {
      // Continue to live execution if KV get fails
    }
  }

  // 2. Cache miss: execute live handler
  let liveRes: Response | null = null;
  let liveBody = "";
  let handlerThrew = false;

  try {
    liveRes = await runHandler();
    liveBody = await liveRes.text();
  } catch {
    handlerThrew = true;
  }

  const isHealthySvg =
    !handlerThrew &&
    liveRes !== null &&
    liveRes.status === 200 &&
    liveBody.length > 0 &&
    !isErrorSvgResponse(liveBody);

  if (isHealthySvg && liveRes) {
    const contentType =
      liveRes.headers.get("Content-Type") || "image/svg+xml; charset=utf-8";
    const freshTtlSeconds = parseMaxAgeSeconds(
      liveRes.headers.get("Cache-Control"),
    );

    if (freshTtlSeconds > 0 && (cache || kv)) {
      scheduleBackgroundTask(
        c,
        storeValidSvgCaches({
          cache,
          kv,
          freshUrl,
          staleUrl,
          kvKey,
          body: liveBody,
          contentType,
          freshTtlSeconds,
          nowMs: now(),
        }),
        options.waitUntil,
      );
    }

    const headers = withSvgHeaders(liveRes.headers);
    headers.set("X-Cache", freshTtlSeconds > 0 ? "MISS" : "BYPASS");
    return new Response(liveBody, { status: 200, headers });
  }

  // 3. Error or timeout: serve L1 Stale or L2 KV backup if available
  const backup = await readStaleBackup({ cache, kv, staleUrl, kvKey });
  if (backup) {
    return buildClientResponseFromCached(
      backup.body,
      backup.contentType,
      `public, max-age=${FALLBACK_CACHE_SECONDS}, s-maxage=${FALLBACK_CACHE_SECONDS}`,
      "STALE-FALLBACK",
    );
  }

  // 4. Cold miss fallback for /api when include_all_commits=true fails on /search/commits
  const canonicalPath = normalizeCardPath(pathname);
  const includeAllCommits =
    String(query.include_all_commits ?? "").toLowerCase() === "true";
  if (
    canonicalPath === "/api" &&
    includeAllCommits &&
    (handlerThrew || liveBody.includes("Could not fetch total commits"))
  ) {
    try {
      const degradedRes = await runHandler({
        ...query,
        include_all_commits: "false",
      });
      const degradedBody = await degradedRes.text();
      if (
        degradedRes.status === 200 &&
        degradedBody &&
        !isErrorSvgResponse(degradedBody)
      ) {
        const headers = withSvgHeaders(degradedRes.headers);
        headers.set(
          "Cache-Control",
          `public, max-age=${FALLBACK_CACHE_SECONDS}, s-maxage=${FALLBACK_CACHE_SECONDS}`,
        );
        headers.set("X-Cache", "DEGRADED-FALLBACK");
        // Do NOT save degraded stats into L1 Stale / L2 KV
        return new Response(degradedBody, { status: 200, headers });
      }
    } catch {
      // Fall through to static fallback / error SVG response
    }
  }

  // 5. Static SVG fallback from GitHub (supports svg-cards, main, master, or custom branches/dirs)
  const staticFallback = await readStaticGitHubFallback({
    pathname,
    query,
    env: c.env,
    fetcher: options.fetcher,
  });
  if (staticFallback) {
    return buildClientResponseFromCached(
      staticFallback.body,
      staticFallback.contentType,
      `public, max-age=${FALLBACK_CACHE_SECONDS}, s-maxage=${FALLBACK_CACHE_SECONDS}`,
      "STATIC-FALLBACK",
    );
  }

  // 6. No stale or static backup available: always return HTTP 200 SVG so GitHub Camo renders the card cleanly
  if (liveRes && liveBody) {
    const headers = withSvgHeaders(liveRes.headers);
    headers.set("X-Cache", "ERROR");
    return new Response(liveBody, { status: 200, headers });
  }

  return new Response(
    `<svg width="576.5" height="120" viewBox="0 0 576.5 120" fill="#fffefe" xmlns="http://www.w3.org/2000/svg"><rect x="0.5" y="0.5" width="575.5" height="99%" rx="4.5" fill="#fffefe" stroke="#e4e2e2"/><text x="25" y="45" style="font:600 16px 'Segoe UI',Ubuntu,Sans-Serif;fill:#2f80ed">Something went wrong!</text><text x="25" y="73" style="font:600 12px 'Segoe UI',Ubuntu,Sans-Serif;fill:#858585">Please try again later</text></svg>`,
    {
      status: 200,
      headers: withSvgHeaders(
        new Headers({
          "Cache-Control": "no-cache, no-store, must-revalidate",
          "X-Cache": "ERROR",
        }),
      ),
    },
  );
}
