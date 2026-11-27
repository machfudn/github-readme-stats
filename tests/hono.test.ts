import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Context } from "hono";

// ponytail: delete ambient machine env vars before importing app to keep module-level singletons isolated
delete process.env.GITHUB_USERNAME;
delete process.env.README_THEME;
delete process.env.README_LOCALE;
delete process.env.README_INCLUDE_ALL_COMMITS;
delete process.env.README_LANGS_COUNT;
delete process.env.CACHE_SECONDS;
delete process.env.EXCLUDE_REPO;
delete process.env.WHITELIST;

// Dynamic import required so env vars are deleted before app/envs module initialization
const { app } = await import("../functions/app.ts");
const { handleApi } = await import("../functions/adapter.ts");
const {
  executeWithEdgeCache,
  buildStaticFallbackUrls,
  buildNormalizedCacheQuery,
} = await import("../functions/edge-cache.ts");
test("GET /ui returns Swagger UI HTML", async () => {
  const res = await app.request("/ui");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Type") || "", /text\/html/);
  const text = await res.text();
  assert.match(text, /SwaggerUIBundle/);
});

test("GET /doc returns OpenAPI 3.0 JSON specification", async () => {
  const res = await app.request("/doc");
  assert.equal(res.status, 200);
  const data = (await res.json()) as {
    openapi: string;
    info: { title: string };
    paths: Record<string, unknown>;
  };
  assert.equal(data.openapi, "3.0.0");
  assert.equal(data.info.title, "GitHub Readme Stats API");
  assert.ok(data.paths["/api"]);
  assert.ok(data.paths["/api/pin"]);
  assert.ok(data.paths["/api/top-langs"]);
  assert.ok(data.paths["/api/wakatime"]);
  assert.ok(data.paths["/api/gist"]);
  assert.ok(data.paths["/api/streak"]);
  assert.ok(data.paths["/api/status/up"]);
  assert.ok(data.paths["/api/status/pat-info"]);
  assert.ok(data.paths["/"]);
  assert.ok(data.paths["/health"]);
});

test("GET / returns interactive HTML UI with builder, preview, source tabs, docs, and valid scripts", async () => {
  const res = await app.request("/");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Type") || "", /text\/html/);
  const html = await res.text();
  assert.match(html, /id="builder-form"/);
  assert.match(html, /value="machfudn"/);
  assert.match(html, /data-endpoint="\/api\/streak"/);
  assert.match(html, /id="preview-img"/);
  assert.match(html, /id="source-code-output"/);
  assert.match(html, /data-code-tab="svg"/);
  assert.match(html, /id="theme-toggle-btn"/);
  assert.match(html, /id="lang-id-btn"/);
  assert.match(html, /href="\/ui"/);
  assert.match(html, /href="\/doc"/);
  assert.match(html, /PAT_1/);
  assert.equal(html.includes("\u2014"), false);
  assert.match(html, /--shadow-color:\s*#000000/);
  assert.match(html, /#383f4b/);
  assert.match(html, /clamp\(1\.75rem,\s*2\.5vw,\s*2\.35rem\)/);
  assert.match(html, /data-i18n-aria="aria\.langGroup"/);
  assert.match(html, /data-i18n-alt="preview\.imageAlt"/);

  const scripts = [
    ...html.matchAll(
      /<script(?![^>]*type="application\/json")[^>]*>([\s\S]*?)<\/script>/g,
    ),
  ];
  assert.ok(scripts.length >= 2);
  for (const match of scripts) {
    assert.doesNotThrow(() => new Function(match[1]));
    assert.equal(match[1].includes('"Request failed"'), false);
  }
});

test("GET / respects GITHUB_USERNAME env fallback in default UI value", async () => {
  const res = await app.request("/", {}, { GITHUB_USERNAME: "octocat" });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /id="input-username"[\s\S]*value="octocat"/);
});

test("GET / returns health check JSON when Accept explicitly requests application/json", async () => {
  const res = await app.request("/", {
    headers: { Accept: "application/json" },
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Type") || "", /application\/json/);
  const data = (await res.json()) as {
    status: string;
    message: string;
    timestamp: string;
  };
  assert.equal(data.status, "ok");
  assert.equal(data.message, "GitHub Readme Stats API is running");
  assert.ok(data.timestamp);
});

test("GET /i18n/en.json and /i18n/id.json serve matching translation key sets", async () => {
  const [enRes, idRes] = await Promise.all([
    app.request("/i18n/en.json"),
    app.request("/i18n/id.json"),
  ]);
  assert.equal(enRes.status, 200);
  assert.equal(idRes.status, 200);
  const enJson = (await enRes.json()) as Record<string, unknown>;
  const idJson = (await idRes.json()) as Record<string, unknown>;

  const collectKeys = (obj: unknown, prefix = ""): string[] => {
    if (Array.isArray(obj)) {
      return obj.flatMap((v, idx) => collectKeys(v, `${prefix}[${idx}]`));
    }
    if (obj && typeof obj === "object") {
      return Object.keys(obj)
        .sort()
        .flatMap((k) =>
          collectKeys(
            (obj as Record<string, unknown>)[k],
            prefix ? `${prefix}.${k}` : k,
          ),
        );
    }
    return [prefix];
  };

  assert.deepEqual(collectKeys(enJson), collectKeys(idJson));
});

test("public/index.html stays synced with interactive workbench UI", () => {
  const staticHtml = readFileSync(
    resolve(process.cwd(), "public/index.html"),
    "utf8",
  );
  assert.match(staticHtml, /id="builder-form"/);
  assert.match(staticHtml, /value="machfudn"/);
  assert.match(staticHtml, /data-endpoint="\/api\/streak"/);
  assert.match(staticHtml, /id="grs-bootstrap"/);
});

test("GET /health returns health check JSON with status ok", async () => {
  const res = await app.request("/health");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Type") || "", /application\/json/);
  const data = (await res.json()) as {
    status: string;
    message: string;
    timestamp: string;
  };
  assert.equal(data.status, "ok");
  assert.equal(data.message, "GitHub Readme Stats API is running");
  assert.ok(data.timestamp);
});

test("GET /swagger redirects to /ui", async () => {
  const res = await app.request("/swagger");
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("Location"), "/ui");
});

test("GET /api without username returns error SVG with 200 status and Cache-Control", async () => {
  const res = await app.request("/api");
  assert.match(res.headers.get("Content-Type") || "", /image\/svg\+xml/);
  assert.ok(res.headers.get("Cache-Control"));
  const svg = await res.text();
  assert.match(svg, /Missing param/);
});

test("GET /api/pin without params returns error SVG", async () => {
  const res = await app.request("/api/pin");
  assert.match(res.headers.get("Content-Type") || "", /image\/svg\+xml/);
  const svg = await res.text();
  assert.match(svg, /Missing param/);
});

test("GET /api/top-langs without username returns error SVG", async () => {
  const res = await app.request("/api/top-langs");
  assert.match(res.headers.get("Content-Type") || "", /image\/svg\+xml/);
  const svg = await res.text();
  assert.match(svg, /Missing param/);
});

test("GET /api/wakatime without username returns error SVG", async () => {
  const res = await app.request("/api/wakatime");
  assert.match(res.headers.get("Content-Type") || "", /image\/svg\+xml/);
  const svg = await res.text();
  assert.match(svg, /Missing param/);
});

test("GET /api/streak without username returns error SVG", async () => {
  const res = await app.request("/api/streak");
  assert.match(res.headers.get("Content-Type") || "", /image\/svg\+xml/);
  const svg = await res.text();
  assert.match(svg, /Missing param/);
});

test("GET /api/gist without id returns error SVG", async () => {
  const res = await app.request("/api/gist");
  assert.match(res.headers.get("Content-Type") || "", /image\/svg\+xml/);
  const svg = await res.text();
  assert.match(svg, /Missing param/);
});

test("GET /api with WHITELIST env rejects unauthorized user", async () => {
  const res = await app.request(
    "/api?username=unauthorized_user",
    {},
    { WHITELIST: "allowed_user" },
  );
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Type") || "", /image\/svg\+xml/);
  const svg = await res.text();
  assert.match(svg, /This username is not whitelisted/);
});

test("GET /api/status/up returns JSON response with HTTP 200", async () => {
  const res = await app.request("/api/status/up");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Type") || "", /application\/json/);
  const data = await res.json();
  assert.ok(data !== undefined);
});

test("GET /api/status/pat-info returns JSON response with HTTP 200", async () => {
  const res = await app.request("/api/status/pat-info");
  assert.equal(res.status, 200);
  assert.match(res.headers.get("Content-Type") || "", /application\/json/);
  const data = await res.json();
  assert.ok(data && typeof data === "object");
});

test("repeated query parameters correctly parse as arrays in req.query", async () => {
  let capturedQuery: Record<string, unknown> = {};
  const handler = handleApi((req, res) => {
    capturedQuery = req.query as Record<string, unknown>;
    res.send("ok");
  });
  const mockContext = {
    env: {},
    req: {
      queries: () => ({ arrayParam: ["val1", "val2"], singleParam: ["val3"] }),
      header: () => ({}),
      url: "http://localhost/test?arrayParam=val1&arrayParam=val2&singleParam=val3",
      path: "/test",
    },
  };
  await handler(mockContext as unknown as Context);
  assert.deepEqual(capturedQuery, {
    arrayParam: ["val1", "val2"],
    singleParam: "val3",
  });
});

test("handleApi applies environment fallbacks when URL query parameters are missing", async () => {
  let capturedQuery: Record<string, string> = {};
  const handler = handleApi((req, res) => {
    capturedQuery = req.query as Record<string, string>;
    res.send("ok");
  });
  const mockContext = {
    env: {
      GITHUB_USERNAME: "default_user",
      README_THEME: "dracula",
      README_LOCALE: "id",
      README_INCLUDE_ALL_COMMITS: "true",
      README_LANGS_COUNT: "6",
      CACHE_SECONDS: "1800",
      EXCLUDE_REPO: "hidden-repo",
    },
    req: {
      queries: () => ({}),
      header: () => ({}),
      url: "http://localhost/api",
      path: "/api",
    },
  };
  await handler(mockContext as unknown as Context);
  assert.equal(capturedQuery.username, "default_user");
  assert.equal(capturedQuery.theme, "dracula");
  assert.equal(capturedQuery.locale, "id");
  assert.equal(capturedQuery.include_all_commits, "true");
  assert.equal(capturedQuery.langs_count, "6");
  assert.equal(capturedQuery.cache_seconds, "1800");
  assert.equal(capturedQuery.exclude_repo, "hidden-repo");
});

test("handleApi prioritizes URL query parameters over environment fallbacks", async () => {
  let capturedQuery: Record<string, string> = {};
  const handler = handleApi((req, res) => {
    capturedQuery = req.query as Record<string, string>;
    res.send("ok");
  });
  const mockContext = {
    env: {
      GITHUB_USERNAME: "env_user",
      README_THEME: "env_theme",
      README_LOCALE: "en",
      README_INCLUDE_ALL_COMMITS: "true",
      README_LANGS_COUNT: "10",
      CACHE_SECONDS: "7200",
      EXCLUDE_REPO: "repo-env",
    },
    req: {
      queries: () => ({
        username: ["url_user"],
        theme: ["nord"],
        locale: ["ja"],
        include_all_commits: ["false"],
        langs_count: ["3"],
        cache_seconds: ["900"],
        exclude_repo: ["repo-url"],
      }),
      header: () => ({}),
      url: "http://localhost/api?username=url_user&theme=nord&locale=ja&include_all_commits=false&langs_count=3&cache_seconds=900&exclude_repo=repo-url",
      path: "/api",
    },
  };
  await handler(mockContext as unknown as Context);
  assert.equal(capturedQuery.username, "url_user");
  assert.equal(capturedQuery.theme, "nord");
  assert.equal(capturedQuery.locale, "ja");
  assert.equal(capturedQuery.include_all_commits, "false");
  assert.equal(capturedQuery.langs_count, "3");
  assert.equal(capturedQuery.cache_seconds, "900");
  assert.equal(capturedQuery.exclude_repo, "repo-url,repo-env");
});

test("GET /api with GITHUB_USERNAME env uses fallback instead of Missing param error", async () => {
  const res = await app.request(
    "/api",
    {},
    {
      GITHUB_USERNAME: "fallback_user",
      WHITELIST: "whitelisted_user_only",
    },
  );
  assert.equal(res.status, 200);
  const svg = await res.text();
  assert.doesNotMatch(svg, /Missing param/);
  assert.match(svg, /This username is not whitelisted/);
});

test("GET /api with unknown or empty theme returns HTTP 200 SVG instead of 500", async () => {
  for (const theme of ["nonexistent_theme_xyz", ""]) {
    const res = await app.request(`/api?theme=${encodeURIComponent(theme)}`);
    assert.equal(res.status, 200);
    assert.equal(
      res.headers.get("Content-Type"),
      "image/svg+xml; charset=utf-8",
    );
    assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
    const svg = await res.text();
    assert.match(svg, /<svg/);
  }
});

test("handleApi returns HTTP 200 SVG when card handler throws unexpected error", async () => {
  const failingHandler = handleApi(() => {
    throw new Error("Simulated upstream crash");
  });
  const res = await failingHandler({
    env: {},
    req: {
      queries: () => ({ username: ["alice"] }),
      header: () => ({}),
      url: "http://localhost/api?username=alice",
      path: "/api",
    },
  } as unknown as Context);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "image/svg+xml; charset=utf-8");
  const svg = await res.text();
  assert.match(svg, /Something went wrong!/);
});

test("executeWithEdgeCache isolates multi-user keys, serves HIT/SWR/STALE-FALLBACK, and uses KV backup", async () => {
  const l1Map = new Map<string, Response>();
  const kvMap = new Map<string, string>();
  const mockCache = {
    async match(req: Request | string) {
      const key = typeof req === "string" ? req : req.url;
      return l1Map.get(key)?.clone();
    },
    async put(req: Request | string, response: Response) {
      const key = typeof req === "string" ? req : req.url;
      l1Map.set(key, response.clone());
    },
  };
  const mockKv = {
    async get(key: string, type?: string) {
      const raw = kvMap.get(key);
      if (!raw) return null;
      return type === "json" ? JSON.parse(raw) : raw;
    },
    async put(key: string, value: string) {
      kvMap.set(key, value);
    },
  } as unknown as KVNamespace;

  let currentTime = 1_000_000;
  const bgTasks: Promise<unknown>[] = [];
  const baseCtx = { env: { STATS_CACHE: mockKv } } as unknown as Context<any>;

  // 1. Alice MISS -> stored in L1 + L2 KV
  let aliceCalls = 0;
  const aliceRes1 = await executeWithEdgeCache({
    c: baseCtx,
    pathname: "/api",
    query: { username: "Alice", theme: "dark" },
    runHandler: async () => {
      aliceCalls++;
      return new Response(`<svg>Alice v${aliceCalls}</svg>`, {
        status: 200,
        headers: {
          "Content-Type": "image/svg+xml",
          "Cache-Control": "max-age=60, s-maxage=60",
        },
      });
    },
    options: {
      cache: mockCache,
      kv: mockKv,
      now: () => currentTime,
      waitUntil: (p) => bgTasks.push(p),
    },
  });
  await Promise.all(bgTasks.splice(0));
  assert.equal(aliceRes1.status, 200);
  assert.equal(aliceRes1.headers.get("X-Cache"), "MISS");
  assert.equal(await aliceRes1.text(), "<svg>Alice v1</svg>");

  // 2. Bob MISS -> isolated from Alice
  const bobRes = await executeWithEdgeCache({
    c: baseCtx,
    pathname: "/api",
    query: { username: "bob", theme: "dark" },
    runHandler: async () =>
      new Response("<svg>Bob v1</svg>", {
        status: 200,
        headers: {
          "Content-Type": "image/svg+xml",
          "Cache-Control": "max-age=60, s-maxage=60",
        },
      }),
    options: {
      cache: mockCache,
      kv: mockKv,
      now: () => currentTime,
      waitUntil: (p) => bgTasks.push(p),
    },
  });
  await Promise.all(bgTasks.splice(0));
  assert.equal(bobRes.headers.get("X-Cache"), "MISS");
  assert.equal(await bobRes.text(), "<svg>Bob v1</svg>");

  // 3. Alice within TTL -> HIT
  currentTime += 10_000;
  const aliceRes2 = await executeWithEdgeCache({
    c: baseCtx,
    pathname: "/api",
    query: { theme: "dark", username: "alice" },
    runHandler: async () => {
      throw new Error("Should not hit upstream on fresh HIT");
    },
    options: {
      cache: mockCache,
      kv: mockKv,
      now: () => currentTime,
      waitUntil: (p) => bgTasks.push(p),
    },
  });
  assert.equal(aliceRes2.headers.get("X-Cache"), "HIT");
  assert.equal(await aliceRes2.text(), "<svg>Alice v1</svg>");

  // 4. Alice past TTL -> STALE-REVALIDATING & updates cache in background
  currentTime += 120_000;
  const aliceRes3 = await executeWithEdgeCache({
    c: baseCtx,
    pathname: "/api",
    query: { username: "alice", theme: "dark" },
    runHandler: async () => {
      aliceCalls++;
      return new Response(`<svg>Alice v${aliceCalls}</svg>`, {
        status: 200,
        headers: {
          "Content-Type": "image/svg+xml",
          "Cache-Control": "max-age=60, s-maxage=60",
        },
      });
    },
    options: {
      cache: mockCache,
      kv: mockKv,
      now: () => currentTime,
      waitUntil: (p) => bgTasks.push(p),
    },
  });
  assert.equal(aliceRes3.headers.get("X-Cache"), "STALE-REVALIDATING");
  assert.equal(await aliceRes3.text(), "<svg>Alice v1</svg>");
  await Promise.all(bgTasks.splice(0));

  // 5. L1 cleared (cold PoP or *.workers.dev) within TTL -> serves HIT-KV directly
  l1Map.clear();
  const aliceKvHit = await executeWithEdgeCache({
    c: baseCtx,
    pathname: "/api",
    query: { username: "alice", theme: "dark" },
    runHandler: async () => {
      throw new Error("Should not hit upstream while KV entry is fresh");
    },
    options: {
      cache: mockCache,
      kv: mockKv,
      now: () => currentTime,
      waitUntil: (p) => bgTasks.push(p),
    },
  });
  assert.equal(aliceKvHit.status, 200);
  assert.equal(aliceKvHit.headers.get("X-Cache"), "HIT-KV");
  assert.equal(await aliceKvHit.text(), "<svg>Alice v2</svg>");

  // 6. L1 cleared + past TTL -> serves STALE-REVALIDATING from KV and revalidates in background
  currentTime += 120_000;
  const aliceKvSWR = await executeWithEdgeCache({
    c: baseCtx,
    pathname: "/api",
    query: { username: "alice", theme: "dark" },
    runHandler: async () => {
      aliceCalls++;
      return new Response(`<svg>Alice v${aliceCalls}</svg>`, {
        status: 200,
        headers: {
          "Content-Type": "image/svg+xml",
          "Cache-Control": "max-age=60, s-maxage=60",
        },
      });
    },
    options: {
      cache: mockCache,
      kv: mockKv,
      now: () => currentTime,
      waitUntil: (p) => bgTasks.push(p),
    },
  });
  assert.equal(aliceKvSWR.status, 200);
  assert.equal(aliceKvSWR.headers.get("X-Cache"), "STALE-REVALIDATING");
  assert.equal(await aliceKvSWR.text(), "<svg>Alice v2</svg>");
  await Promise.all(bgTasks.splice(0));

  // 7. L1 disabled (workers.dev) + KV expired + upstream error -> serves STALE-REVALIDATING (200 OK)
  currentTime += 120_000;
  const aliceKvExpiredFallback = await executeWithEdgeCache({
    c: baseCtx,
    pathname: "/api",
    query: { username: "alice", theme: "dark" },
    runHandler: async () => {
      throw new Error("GitHub API timeout");
    },
    options: {
      cache: null,
      kv: mockKv,
      now: () => currentTime,
      waitUntil: (p) => bgTasks.push(p),
    },
  });
  await Promise.all(bgTasks.splice(0));
  assert.equal(aliceKvExpiredFallback.status, 200);
  assert.equal(
    aliceKvExpiredFallback.headers.get("X-Cache"),
    "STALE-REVALIDATING",
  );
  assert.match(
    aliceKvExpiredFallback.headers.get("Cache-Control") || "",
    /max-age=300/,
  );
  assert.equal(await aliceKvExpiredFallback.text(), "<svg>Alice v3</svg>");

  // 8. L1 fresh evicted (only stale entry remains) + upstream error -> STALE-FALLBACK
  l1Map.clear();
  l1Map.set(
    "https://grs-edge-cache.internal/stale/api?theme=dark&username=alice",
    new Response("<svg>Alice v3</svg>", {
      status: 200,
      headers: { "Content-Type": "image/svg+xml; charset=utf-8" },
    }),
  );
  const aliceStaleFallback = await executeWithEdgeCache({
    c: { env: {} } as unknown as Context<any>,
    pathname: "/api",
    query: { username: "alice", theme: "dark" },
    runHandler: async () => {
      throw new Error("GitHub API timeout");
    },
    options: {
      cache: mockCache,
      kv: undefined,
      now: () => currentTime,
      waitUntil: (p) => bgTasks.push(p),
    },
  });
  assert.equal(aliceStaleFallback.status, 200);
  assert.equal(aliceStaleFallback.headers.get("X-Cache"), "STALE-FALLBACK");
  assert.match(
    aliceStaleFallback.headers.get("Cache-Control") || "",
    /max-age=300/,
  );
  assert.equal(await aliceStaleFallback.text(), "<svg>Alice v3</svg>");
});

test("executeWithEdgeCache falls back to yearly commits only on cold miss for /api?include_all_commits=true", async () => {
  const l1Map = new Map<string, Response>();
  const mockCache = {
    async match(req: Request | string) {
      const key = typeof req === "string" ? req : req.url;
      return l1Map.get(key)?.clone();
    },
    async put(req: Request | string, response: Response) {
      const key = typeof req === "string" ? req : req.url;
      l1Map.set(key, response.clone());
    },
  };
  const ctx = { env: {} } as unknown as Context<any>;
  const res = await executeWithEdgeCache({
    c: ctx,
    pathname: "/api",
    query: { username: "charlie", include_all_commits: "true" },
    runHandler: async (overrideQuery) => {
      if (overrideQuery?.include_all_commits === "false") {
        return new Response("<svg>Charlie yearly commits</svg>", {
          status: 200,
          headers: {
            "Content-Type": "image/svg+xml",
            "Cache-Control": "max-age=3600",
          },
        });
      }
      return new Response(
        '<svg><text>Something went wrong!</text><text data-testid="message"><tspan>Could not fetch total commits.</tspan></text></svg>',
        {
          status: 200,
          headers: {
            "Content-Type": "image/svg+xml",
            "Cache-Control": "max-age=600",
          },
        },
      );
    },
    options: { cache: mockCache },
  });

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("X-Cache"), "DEGRADED-FALLBACK");
  assert.match(res.headers.get("Cache-Control") || "", /max-age=300/);
  assert.equal(await res.text(), "<svg>Charlie yearly commits</svg>");
  // Degraded fallback must NOT populate stale cache
  assert.equal(l1Map.size, 0);
});

test("handleApi preserves ?user= alias on /api/streak when GITHUB_USERNAME env is set", async () => {
  let capturedQuery: Record<string, string> = {};
  const handler = handleApi((req, res) => {
    capturedQuery = req.query as Record<string, string>;
    res.send("<svg>streak</svg>");
  });
  const mockContext = {
    env: {
      GITHUB_USERNAME: "machfudn",
    },
    req: {
      queries: () => ({ user: ["other_user"], theme: ["react"] }),
      header: () => ({}),
      url: "http://localhost/api/streak?user=other_user&theme=react",
      path: "/api/streak",
    },
  };
  await handler(mockContext as unknown as Context);
  assert.equal(capturedQuery.user, "other_user");
  assert.equal(capturedQuery.username, undefined);
});

test("executeWithEdgeCache isolates dual-theme <picture> variants and trailing-slash /api/top-langs/ with long hide list", async () => {
  const l1Map = new Map<string, Response>();
  const mockCache = {
    async match(req: Request | string) {
      const key = typeof req === "string" ? req : req.url;
      return l1Map.get(key)?.clone();
    },
    async put(req: Request | string, response: Response) {
      const key = typeof req === "string" ? req : req.url;
      l1Map.set(key, response.clone());
    },
  };
  const ctx = { env: {} } as unknown as Context<any>;
  const hideList =
    "html,css,scss,less,blade,svelte,tex,bibtex style,nunjucks,cmake,makefile,dockerfile,vue,shell,powershell,coffeescript,markdown,json,yaml,xml,toml,sql,batchfile";

  for (const theme of ["react", "default"]) {
    const res = await executeWithEdgeCache({
      c: ctx,
      pathname: "/api/top-langs/",
      query: {
        username: "machfudn",
        layout: "compact",
        theme,
        langs_count: "6",
        hide: hideList,
      },
      runHandler: async () =>
        new Response(`<svg>top-langs-${theme}</svg>`, {
          status: 200,
          headers: {
            "Content-Type": "image/svg+xml",
            "Cache-Control": "max-age=3600",
          },
        }),
      options: { cache: mockCache },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("X-Cache"), "MISS");
    assert.equal(await res.text(), `<svg>top-langs-${theme}</svg>`);
  }

  // Subsequent request without trailing slash hits cached react entry
  const hitRes = await executeWithEdgeCache({
    c: ctx,
    pathname: "/api/top-langs",
    query: {
      username: "machfudn",
      layout: "compact",
      theme: "react",
      langs_count: "6",
      hide: hideList,
    },
    runHandler: async () => {
      throw new Error("Should hit cache");
    },
    options: { cache: mockCache },
  });
  assert.equal(hitRes.headers.get("X-Cache"), "HIT");
  assert.equal(await hitRes.text(), "<svg>top-langs-react</svg>");
});

test("buildStaticFallbackUrls supports default branches (main/master), custom external branches, custom/root dirs, and blocks traversal", () => {
  const defaultUrls = buildStaticFallbackUrls({
    pathname: "/api/streak",
    query: { username: "machfudn", theme: "react" },
  });
  assert.equal(
    defaultUrls[0],
    "https://raw.githubusercontent.com/machfudn/machfudn/svg-cards/profile-cards/streak-react.svg",
  );
  assert.ok(
    defaultUrls.includes(
      "https://raw.githubusercontent.com/machfudn/machfudn/svg-cards/profile-cards/streak-dark.svg",
    ),
  );
  assert.ok(
    defaultUrls.includes(
      "https://raw.githubusercontent.com/machfudn/machfudn/main/profile-cards/streak-dark.svg",
    ),
  );
  assert.ok(
    defaultUrls.includes(
      "https://raw.githubusercontent.com/machfudn/machfudn/master/profile-cards/streak-dark.svg",
    ),
  );

  const customBranchAndRootDir = buildStaticFallbackUrls({
    pathname: "/api",
    query: {
      username: "octocat",
      theme: "default",
      fallback_repo: "octocat/profile-stats",
      fallback_branch: "output",
      fallback_dir: ".",
    },
  });
  assert.deepEqual(customBranchAndRootDir, [
    "https://raw.githubusercontent.com/octocat/profile-stats/output/stats-default.svg",
    "https://raw.githubusercontent.com/octocat/profile-stats/output/stats-light.svg",
    "https://raw.githubusercontent.com/octocat/profile-stats/output/stats.svg",
  ]);

  // Rejects path traversal and invalid repo names
  assert.deepEqual(
    buildStaticFallbackUrls({
      pathname: "/api",
      query: {
        username: "octocat",
        fallback_branch: "../secrets",
      },
    }),
    [],
  );
  assert.deepEqual(
    buildStaticFallbackUrls({
      pathname: "/api",
      query: {
        username: "octocat",
        fallback_repo: "badrepo",
      },
    }),
    [],
  );

  // Cache keys ignore fallback_* parameters
  assert.equal(
    buildNormalizedCacheQuery({
      username: "machfudn",
      theme: "react",
      fallback_branch: "output",
      fallback_dir: "assets",
    }),
    "theme=react&username=machfudn",
  );
});

test("executeWithEdgeCache serves STATIC-FALLBACK from default or external branch on cold-miss failure and skips error SVGs", async () => {
  const ctx = {
    env: {
      STATIC_FALLBACK_BRANCHES: "svg-cards,main,master",
      STATIC_FALLBACK_DIR: "profile-cards",
    },
  } as unknown as Context<any>;

  const requestedUrls: string[] = [];
  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url.includes("/svg-cards/")) {
      return new Response(
        '<svg><text>Something went wrong!</text><text data-testid="message">rate limit</text></svg>',
        { status: 200, headers: { "Content-Type": "image/svg+xml" } },
      );
    }
    if (url.endsWith("/main/profile-cards/streak-dark.svg")) {
      return new Response("<svg>healthy-main-streak-dark</svg>", {
        status: 200,
        headers: { "Content-Type": "image/svg+xml" },
      });
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  const res = await executeWithEdgeCache({
    c: ctx,
    pathname: "/api/streak",
    query: { username: "machfudn", theme: "react" },
    runHandler: async () => {
      throw new Error("GitHub API unreachable");
    },
    options: {
      cache: null,
      kv: undefined,
      fetcher: mockFetch,
    },
  });

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("X-Cache"), "STATIC-FALLBACK");
  assert.match(res.headers.get("Cache-Control") || "", /max-age=300/);
  assert.equal(await res.text(), "<svg>healthy-main-streak-dark</svg>");
  assert.ok(
    requestedUrls.some((u) =>
      u.includes("/svg-cards/profile-cards/streak-dark.svg"),
    ),
  );
  assert.ok(
    requestedUrls.some((u) =>
      u.includes("/main/profile-cards/streak-dark.svg"),
    ),
  );
});
