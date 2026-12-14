// 歌曲宝代理：博客音乐页通过它请求 www.gequbao.com。
// 歌曲宝只有 /api/* 开放 CORS，搜索结果页、详情页和播放链接接口都受浏览器同源策略限制，
// 同时详情页的 mp3 地址需要带加密 play_id 的 POST 请求，因此这里做一层服务端转发。

const ORIGIN = "https://www.gequbao.com";
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });

const fail = (msg, status = 500) => json({ code: 0, msg: String(msg || "请求失败") }, status);

async function get(url, { timeout = 20000, headers = {} } = {}) {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "text/html,application/json,*/*", ...headers },
    signal: AbortSignal.timeout(timeout),
    redirect: "follow",
  });
  if (!res.ok) throw new Error(`上游返回 HTTP ${res.status}`);
  return res;
}

async function postForm(path, fields, { timeout = 20000 } = {}) {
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
      Accept: "application/json, text/plain, */*",
    },
    body,
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new Error(`上游返回 HTTP ${res.status}`);
  return res.json();
}

const decodeEntities = (s) =>
  String(s || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/<[^>]*>/g, "")
    .trim();

function splitTitle(raw) {
  const text = decodeEntities(raw).replace(/\s+/g, " ");
  const i = text.indexOf(" - ");
  if (i === -1) return { title: text || "未命名歌曲", artist: "" };
  return { title: text.slice(0, i).trim() || "未命名歌曲", artist: text.slice(i + 3).trim() };
}

function parseSearchPage(html) {
  const re = /<a href="\/music\/(\d+)"\s+class="hover-zoom[^"]*"\s+title="([^"]*)"/g;
  const seen = new Set();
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

async function search(keyword) {
  const kw = String(keyword || "").trim();
  if (!kw) return fail("请输入歌曲名或歌手名", 400);

  let result = await postForm("/api/s", { keyword: kw }, { timeout: 12000 });
  let path = result?.data?.u || "";
  if (result?.code === 2 && result?.data?.task_id) {
    for (let i = 0; i < 4 && !path; i++) {
      await new Promise((r) => setTimeout(r, 700));
      const polled = await postForm("/api/query-map", { task_id: result.data.task_id }, { timeout: 10000 });
      if (polled?.code === 1 && polled?.data?.u) path = polled.data.u;
      if (["failed", "expired"].includes(polled?.data?.state)) break;
    }
  }

  // 优先解析完整搜索结果页（通常上百首）；失败时退回 /api/* 的联想接口。
  if (path) {
    try {
      const html = await (await get(ORIGIN + path, { timeout: 12000 })).text();
      const songs = parseSearchPage(html);
      if (songs.length) return json({ code: 1, data: { keyword: kw, songs } });
    } catch (e) {
      console.warn("search page failed:", e.message);
    }
  }

  const [pre, guess] = await Promise.allSettled([
    postForm("/api/pre-s", { keyword: kw }, { timeout: 14000 }),
    postForm("/api/guess-musics", { keyword: kw }, { timeout: 14000 }),
  ]);
  const songs = [];
  const seen = new Set();
  const add = (id, title, artist) => {
    if (!id || seen.has(String(id))) return;
    seen.add(String(id));
    songs.push({ id: String(id), title: title || "未命名歌曲", artist: artist || "", url: `${ORIGIN}/music/${id}` });
  };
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
  if (!songs.length) return fail("没有找到相关歌曲，换个关键词试试");
  return json({ code: 1, data: { keyword: kw, songs, partial: true } });
}

function parseDetail(html, id) {
  const m = html.match(/window\.appData\s*=\s*JSON\.parse\('((?:\\.|[^'\\])*)'\);/);
  if (!m) throw new Error("未能解析歌曲信息，请稍后重试");
  // 站点把 JSON 放进单引号字符串，内部使用 \u0022 / \/ / \' 转义。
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
    extraUrls: Array.isArray(data.mp3_extra_urls)
      ? data.mp3_extra_urls.map((u) => ({ type: u.type, url: u.share_link, pwd: u.pwd || "" }))
      : [],
  };
}

async function detail(id) {
  if (!/^\d{1,12}$/.test(String(id || ""))) return fail("歌曲 ID 不正确", 400);
  try {
    const html = await (await get(`${ORIGIN}/music/${id}`, { timeout: 16000 })).text();
    return json({ code: 1, data: parseDetail(html, id) });
  } catch (e) {
    return fail(e.message);
  }
}

async function play(id, purpose) {
  if (!id) return fail("缺少 play_id", 400);
  try {
    const data = await postForm(
      "/member/common-play-url",
      { id, purpose: purpose === "download" ? "direct-download" : "play" },
      { timeout: 16000 },
    );
    if (data?.code !== 1 || !data?.data?.url) return fail(data?.msg || "获取播放链接失败");
    return json({ code: 1, data: { url: data.data.url, isWhiteUrl: !!data.data.is_white_url } });
  } catch (e) {
    return fail(e.message);
  }
}

const ALLOWED_HOST = /(^|\.)(gequbao\.com|kuwo\.cn|kugou\.com|qq\.com|qmusic\.cn|qmusic9\.com)$/i;

async function proxyMedia(rawUrl, disposition) {
  let target;
  try {
    target = new URL(String(rawUrl || ""));
  } catch {
    return fail("链接不正确", 400);
  }
  if (target.protocol !== "https:" && target.protocol !== "http:") return fail("不支持的链接", 400);
  if (!ALLOWED_HOST.test(target.hostname)) return fail("不支持的媒体来源", 403);
  try {
    const res = await get(target.href, { timeout: 40000, headers: { Referer: ORIGIN + "/" } });
    const type = res.headers.get("content-type") || (disposition ? "audio/mpeg" : "image/jpeg");
    const buf = await res.arrayBuffer();
    const headers = {
      ...CORS,
      "Content-Type": type,
      "Cache-Control": "public, max-age=3600",
      "Content-Length": String(buf.byteLength),
    };
    if (disposition) headers["Content-Disposition"] = `attachment; filename="music.mp3"`;
    return new Response(buf, { status: 200, headers });
  } catch (e) {
    return fail(e.message);
  }
}

export default async function handler(request) {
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
    return fail("未知操作", 400);
  } catch (e) {
    console.error("music proxy error:", e);
    return fail(e?.message || "服务暂不可用");
  }
}
