var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// netlify/functions/music.mjs
var ORIGIN = "https://www.gequbao.com";
var UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
var CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};
var json = /* @__PURE__ */ __name((data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
}), "json");
var fail = /* @__PURE__ */ __name((msg, status = 500) => json({ code: 0, msg: String(msg || "\u8BF7\u6C42\u5931\u8D25") }, status), "fail");
async function get(url, { timeout = 2e4, headers = {} } = {}) {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "text/html,application/json,*/*", ...headers },
    signal: AbortSignal.timeout(timeout),
    redirect: "follow"
  });
  if (!res.ok) throw new Error(`\u4E0A\u6E38\u8FD4\u56DE HTTP ${res.status}`);
  return res;
}
__name(get, "get");
async function postForm(path, fields, { timeout = 2e4 } = {}) {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) body.append(k, String(v ?? ""));
  const res = await fetch(ORIGIN + path, {
    method: "POST",
    headers: {
      "User-Agent": UA,
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      "X-Requested-With": "XMLHttpRequest",
      Origin: ORIGIN,
      Referer: ORIGIN + "/",
      Accept: "application/json, text/plain, */*"
    },
    body,
    signal: AbortSignal.timeout(timeout)
  });
  if (!res.ok) throw new Error(`\u4E0A\u6E38\u8FD4\u56DE HTTP ${res.status}`);
  return res.json();
}
__name(postForm, "postForm");
var decodeEntities = /* @__PURE__ */ __name((s) => String(s || "").replace(/<br\s*\/?>/gi, "\n").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/<[^>]*>/g, "").trim(), "decodeEntities");
function splitTitle(raw) {
  const text = decodeEntities(raw).replace(/\s+/g, " ");
  const i = text.indexOf(" - ");
  if (i === -1) return { title: text || "\u672A\u547D\u540D\u6B4C\u66F2", artist: "" };
  return { title: text.slice(0, i).trim() || "\u672A\u547D\u540D\u6B4C\u66F2", artist: text.slice(i + 3).trim() };
}
__name(splitTitle, "splitTitle");
function parseSearchPage(html) {
  const re = /<a href="\/music\/(\d+)"\s+class="hover-zoom[^"]*"\s+title="([^"]*)"/g;
  const seen = /* @__PURE__ */ new Set();
  const songs = [];
  let m;
  while ((m = re.exec(html)) !== null) {
    const id = m[1];
    if (seen.has(id)) continue;
    seen.add(id);
    const { title, artist } = splitTitle(m[2]);
    songs.push({ id, title, artist, url: `${ORIGIN}/music/${id}` });
  }
  return songs;
}
__name(parseSearchPage, "parseSearchPage");
async function search(keyword) {
  const kw = String(keyword || "").trim();
  if (!kw) return fail("\u8BF7\u8F93\u5165\u6B4C\u66F2\u540D\u6216\u6B4C\u624B\u540D", 400);
  let result = await postForm("/api/s", { keyword: kw }, { timeout: 12e3 });
  let path = result?.data?.u || "";
  if (result?.code === 2 && result?.data?.task_id) {
    for (let i = 0; i < 4 && !path; i++) {
      await new Promise((r) => setTimeout(r, 700));
      const polled = await postForm("/api/query-map", { task_id: result.data.task_id }, { timeout: 1e4 });
      if (polled?.code === 1 && polled?.data?.u) path = polled.data.u;
      if (["failed", "expired"].includes(polled?.data?.state)) break;
    }
  }
  if (path) {
    try {
      const html = await (await get(ORIGIN + path, { timeout: 12e3 })).text();
      const songs2 = parseSearchPage(html);
      if (songs2.length) return json({ code: 1, data: { keyword: kw, songs: songs2 } });
    } catch (e) {
      console.warn("search page failed:", e.message);
    }
  }
  const [pre, guess] = await Promise.allSettled([
    postForm("/api/pre-s", { keyword: kw }, { timeout: 14e3 }),
    postForm("/api/guess-musics", { keyword: kw }, { timeout: 14e3 })
  ]);
  const songs = [];
  const seen = /* @__PURE__ */ new Set();
  const add = /* @__PURE__ */ __name((id, title, artist) => {
    if (!id || seen.has(String(id))) return;
    seen.add(String(id));
    songs.push({ id: String(id), title: title || "\u672A\u547D\u540D\u6B4C\u66F2", artist: artist || "", url: `${ORIGIN}/music/${id}` });
  }, "add");
  if (guess.status === "fulfilled" && guess.value?.code === 1) {
    for (const item of guess.value.data || []) {
      add(item.business_key || item.id, item.title, item.author);
    }
  }
  if (pre.status === "fulfilled" && pre.value?.code === 1) {
    const buckets = pre.value.data?.data || {};
    for (const item of buckets["1"] || []) {
      const { title, artist } = splitTitle(item.keyword || "");
      add(item.business_key || item.id, title, artist || splitTitle(item.sub_keyword || "").artist);
    }
  }
  if (!songs.length) return fail("\u6CA1\u6709\u627E\u5230\u76F8\u5173\u6B4C\u66F2\uFF0C\u6362\u4E2A\u5173\u952E\u8BCD\u8BD5\u8BD5");
  return json({ code: 1, data: { keyword: kw, songs, partial: true } });
}
__name(search, "search");
function parseDetail(html, id) {
  const m = html.match(/window\.appData\s*=\s*JSON\.parse\('((?:\\.|[^'\\])*)'\);/);
  if (!m) throw new Error("\u672A\u80FD\u89E3\u6790\u6B4C\u66F2\u4FE1\u606F\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5");
  const escaped = m[1].replace(/\\'/g, "'");
  const data = JSON.parse(JSON.parse('"' + escaped + '"'));
  const lrcBlock = html.match(/id="content-lrc"[^>]*>([\s\S]*?)<\/div>/i);
  const lrc = lrcBlock ? decodeEntities(lrcBlock[1]) : "";
  return {
    id: String(data.mp3_id || id),
    playId: data.play_id || "",
    title: data.mp3_title || "",
    artist: data.mp3_author || "",
    cover: data.mp3_cover ? String(data.mp3_cover).replace(/^http:\/\//, "https://") : "",
    duration: data.mp3_duration || "",
    type: data.mp3_type ?? 0,
    errorMsg: data.error_msg || "",
    lrc,
    extraUrls: Array.isArray(data.mp3_extra_urls) ? data.mp3_extra_urls.map((u) => ({ type: u.type, url: u.share_link, pwd: u.pwd || "" })) : []
  };
}
__name(parseDetail, "parseDetail");
async function detail(id) {
  if (!/^\d{1,12}$/.test(String(id || ""))) return fail("\u6B4C\u66F2 ID \u4E0D\u6B63\u786E", 400);
  try {
    const html = await (await get(`${ORIGIN}/music/${id}`, { timeout: 16e3 })).text();
    return json({ code: 1, data: parseDetail(html, id) });
  } catch (e) {
    return fail(e.message);
  }
}
__name(detail, "detail");
async function play(id, purpose) {
  if (!id) return fail("\u7F3A\u5C11 play_id", 400);
  try {
    const data = await postForm(
      "/member/common-play-url",
      { id, purpose: purpose === "download" ? "direct-download" : "play" },
      { timeout: 16e3 }
    );
    if (data?.code !== 1 || !data?.data?.url) return fail(data?.msg || "\u83B7\u53D6\u64AD\u653E\u94FE\u63A5\u5931\u8D25");
    return json({ code: 1, data: { url: data.data.url, isWhiteUrl: !!data.data.is_white_url } });
  } catch (e) {
    return fail(e.message);
  }
}
__name(play, "play");
var ALLOWED_HOST = /(^|\.)(gequbao\.com|kuwo\.cn|kugou\.com|qq\.com|qmusic\.cn|qmusic9\.com)$/i;
async function proxyMedia(rawUrl, disposition) {
  let target;
  try {
    target = new URL(String(rawUrl || ""));
  } catch {
    return fail("\u94FE\u63A5\u4E0D\u6B63\u786E", 400);
  }
  if (target.protocol !== "https:" && target.protocol !== "http:") return fail("\u4E0D\u652F\u6301\u7684\u94FE\u63A5", 400);
  if (!ALLOWED_HOST.test(target.hostname)) return fail("\u4E0D\u652F\u6301\u7684\u5A92\u4F53\u6765\u6E90", 403);
  try {
    const res = await get(target.href, { timeout: 4e4, headers: { Referer: ORIGIN + "/" } });
    const type = res.headers.get("content-type") || (disposition ? "audio/mpeg" : "image/jpeg");
    const buf = await res.arrayBuffer();
    const headers = {
      ...CORS,
      "Content-Type": type,
      "Cache-Control": "public, max-age=3600",
      "Content-Length": String(buf.byteLength)
    };
    if (disposition) headers["Content-Disposition"] = `attachment; filename="music.mp3"`;
    return new Response(buf, { status: 200, headers });
  } catch (e) {
    return fail(e.message);
  }
}
__name(proxyMedia, "proxyMedia");
async function handler(request) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const url = new URL(request.url);
  const action = url.searchParams.get("action") || "search";
  try {
    if (action === "search") return await search(url.searchParams.get("keyword") || url.searchParams.get("q"));
    if (action === "detail") return await detail(url.searchParams.get("id"));
    if (action === "play") {
      let body = {};
      if (request.method === "POST") {
        try {
          body = await request.json();
        } catch {
          body = {};
        }
      }
      return await play(body.id || url.searchParams.get("id"), body.purpose || url.searchParams.get("purpose"));
    }
    if (action === "file") return await proxyMedia(url.searchParams.get("url"), true);
    if (action === "image") return await proxyMedia(url.searchParams.get("url"), false);
    if (action === "health") return json({ code: 1, msg: "ok" });
    return fail("\u672A\u77E5\u64CD\u4F5C", 400);
  } catch (e) {
    console.error("music proxy error:", e);
    return fail(e?.message || "\u670D\u52A1\u6682\u4E0D\u53EF\u7528");
  }
}
__name(handler, "handler");

// worker.js
var worker_default = {
  fetch(request) {
    return handler(request);
  }
};

// ../../../../../../private/tmp/npm-cache-wrangler/_npx/c943b712072b77c4/node_modules/wrangler/templates/middleware/middleware-ensure-req-body-drained.ts
var drainBody = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } finally {
    try {
      if (request.body !== null && !request.bodyUsed) {
        const reader = request.body.getReader();
        while (!(await reader.read()).done) {
        }
      }
    } catch (e) {
      console.error("Failed to drain the unused request body.", e);
    }
  }
}, "drainBody");
var middleware_ensure_req_body_drained_default = drainBody;

// .wrangler/tmp/bundle-0iPuMu/middleware-insertion-facade.js
var __INTERNAL_WRANGLER_MIDDLEWARE__ = [
  middleware_ensure_req_body_drained_default
];
var middleware_insertion_facade_default = worker_default;

// ../../../../../../private/tmp/npm-cache-wrangler/_npx/c943b712072b77c4/node_modules/wrangler/templates/middleware/common.ts
var __facade_middleware__ = [];
function __facade_register__(...args) {
  __facade_middleware__.push(...args.flat());
}
__name(__facade_register__, "__facade_register__");
function __facade_invokeChain__(request, env, ctx, dispatch, middlewareChain) {
  const [head, ...tail] = middlewareChain;
  const middlewareCtx = {
    dispatch,
    next(newRequest, newEnv) {
      return __facade_invokeChain__(newRequest, newEnv, ctx, dispatch, tail);
    }
  };
  return head(request, env, ctx, middlewareCtx);
}
__name(__facade_invokeChain__, "__facade_invokeChain__");
function __facade_invoke__(request, env, ctx, dispatch, finalMiddleware) {
  return __facade_invokeChain__(request, env, ctx, dispatch, [
    ...__facade_middleware__,
    finalMiddleware
  ]);
}
__name(__facade_invoke__, "__facade_invoke__");

// .wrangler/tmp/bundle-0iPuMu/middleware-loader.entry.ts
var __Facade_ScheduledController__ = class ___Facade_ScheduledController__ {
  constructor(scheduledTime, cron, noRetry) {
    this.scheduledTime = scheduledTime;
    this.cron = cron;
    this.#noRetry = noRetry;
  }
  scheduledTime;
  cron;
  static {
    __name(this, "__Facade_ScheduledController__");
  }
  #noRetry;
  noRetry() {
    if (!(this instanceof ___Facade_ScheduledController__)) {
      throw new TypeError("Illegal invocation");
    }
    this.#noRetry();
  }
};
function wrapExportedHandler(worker) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return worker;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  const fetchDispatcher = /* @__PURE__ */ __name(function(request, env, ctx) {
    if (worker.fetch === void 0) {
      throw new Error("Handler does not export a fetch() function.");
    }
    return worker.fetch(request, env, ctx);
  }, "fetchDispatcher");
  return {
    ...worker,
    fetch(request, env, ctx) {
      const dispatcher = /* @__PURE__ */ __name(function(type, init) {
        if (type === "scheduled" && worker.scheduled !== void 0) {
          const controller = new __Facade_ScheduledController__(
            Date.now(),
            init.cron ?? "",
            () => {
            }
          );
          return worker.scheduled(controller, env, ctx);
        }
      }, "dispatcher");
      return __facade_invoke__(request, env, ctx, dispatcher, fetchDispatcher);
    }
  };
}
__name(wrapExportedHandler, "wrapExportedHandler");
function wrapWorkerEntrypoint(klass) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return klass;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  return class extends klass {
    #fetchDispatcher = /* @__PURE__ */ __name((request, env, ctx) => {
      this.env = env;
      this.ctx = ctx;
      if (super.fetch === void 0) {
        throw new Error("Entrypoint class does not define a fetch() function.");
      }
      return super.fetch(request);
    }, "#fetchDispatcher");
    #dispatcher = /* @__PURE__ */ __name((type, init) => {
      if (type === "scheduled" && super.scheduled !== void 0) {
        const controller = new __Facade_ScheduledController__(
          Date.now(),
          init.cron ?? "",
          () => {
          }
        );
        return super.scheduled(controller);
      }
    }, "#dispatcher");
    fetch(request) {
      return __facade_invoke__(
        request,
        this.env,
        this.ctx,
        this.#dispatcher,
        this.#fetchDispatcher
      );
    }
  };
}
__name(wrapWorkerEntrypoint, "wrapWorkerEntrypoint");
var WRAPPED_ENTRY;
if (typeof middleware_insertion_facade_default === "object") {
  WRAPPED_ENTRY = wrapExportedHandler(middleware_insertion_facade_default);
} else if (typeof middleware_insertion_facade_default === "function") {
  WRAPPED_ENTRY = wrapWorkerEntrypoint(middleware_insertion_facade_default);
}
var middleware_loader_entry_default = WRAPPED_ENTRY;
export {
  __INTERNAL_WRANGLER_MIDDLEWARE__,
  middleware_loader_entry_default as default
};
//# sourceMappingURL=worker.js.map
