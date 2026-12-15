// 本地写作台服务（仅绑定 127.0.0.1）
//
// 页面：
//   /publish     发布文章
//   /manage      文章管理
//   /edit/about  编辑首页介绍正文（content/_index.md）
//   /admin       站点设置（头像 / 名称 / 副标题 / 社交链接）
//   /            预览构建后的站点（public/index.html）
//
// 用法：双击根目录的「写作台.app」，或命令行 `bun run publish` / `npm run publish`。

import http from "node:http";
import nodeFs from "node:fs";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  ROOT,
  readSiteSettings,
  saveSiteSettings,
  saveAvatarFile,
  saveUploadedImage,
  saveMusicAudio,
  avatarExtFor,
} from "./lib/site-config.mjs";
import { listPosts, deletePosts, readPost, savePost, postPermalink, siteBaseURL } from "./lib/posts.mjs";
import { readAboutPage, saveAboutPage } from "./lib/about.mjs";
import { suggestTags } from "./lib/auto-tags.mjs";
import {
  readAuth as readCommentsAuth,
  saveAuth as saveCommentsAuth,
  walineServerURL,
  verifyAuth,
  listComments,
  setCommentStatus,
  deleteComment,
} from "./lib/comments.mjs";
import {
  readDeployConfig,
  saveDeployConfig,
  triggerDeploy,
  deployState,
  deploysPageURL,
  siteName,
} from "./lib/netlify.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, "public");
const WEB_DIR = path.join(ROOT, "web");
const CONTENT_DIR = path.join(ROOT, "content", "posts");
const PORT = Number(process.env.PORT) || 4321;
const HOST = "127.0.0.1";

// 双击 .app 启动时 PATH 里不会有 Homebrew / bun 的目录，这里补齐
const EXTRA_PATH = ["/opt/homebrew/bin", "/usr/local/bin", path.join(process.env.HOME || "", ".bun/bin")];
const PATH_ENV = { ...process.env, PATH: [...EXTRA_PATH, process.env.PATH || "/usr/bin:/bin"].join(":") };

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".lrc": "text/plain; charset=utf-8",
};

const PAGES = {
  "/publish": "publish.html",
  "/manage": "manage.html",
  // 不能直接用 /about：会和构建产物预览里的 /about/ 跳转页抢路由
  "/edit/about": "about.html",
  "/admin": "admin.html",
  "/comments": "comments.html",
};

// ---------- 基础工具 ----------

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readBody(req, limit = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on("data", (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        const err = new Error(`请求体过大（上限 ${Math.round(limit / 1024 / 1024)}MB）`);
        err.status = 413;
        // 不 destroy 连接，让上层还能把 413 回给浏览器；只是不再收数据
        req.pause();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!done) resolve(Buffer.concat(chunks));
    });
    req.on("error", (e) => {
      if (!done) reject(e);
    });
  });
}

async function readJSON(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString("utf-8"));
  } catch {
    throw new Error("无效的 JSON 请求体");
  }
}

function sanitizeFilename(name) {
  const s = String(name)
    .trim()
    // 路径分隔符与控制字符会让文件写到 content/posts 外面，先彻底剔掉
    // eslint-disable-next-line no-control-regex
    .replace(/[/\\:*?"<>|\u0000-\u001f]/g, "")
    .replace(/\s+/g, "-")
    // 前导点会变成隐藏文件，前导横线在命令行里会被当成参数
    .replace(/^[.\-]+|[.\-]+$/g, "")
    // macOS 单个文件名上限 255 字节，中文一个字 3 字节，留足余量
    .slice(0, 80);
  return s || "untitled";
}

// 分类名会成为 content/posts 下的目录名，规则同文件名，另外不允许只剩点号
function sanitizeDirName(name) {
  const s = sanitizeFilename(name);
  return s === "untitled" ? "" : s;
}

// 建目录前先按「忽略大小写」找现成的：仓库里是 Vue3，用户打成 vue3 时
// 不能再建一个 vue3 目录——Hugo 会把两者小写成同一个 URL，直接互相覆盖
async function resolveCategoryDir(category) {
  const safe = sanitizeDirName(category);
  if (!safe) {
    const e = new Error("分类名不合法（不能为空，也不能只由符号组成）");
    e.status = 400;
    throw e;
  }
  let entries = [];
  try {
    entries = await fsp.readdir(CONTENT_DIR, { withFileTypes: true });
  } catch {
    /* 目录还不存在 */
  }
  const hit = entries.find((e) => e.isDirectory() && e.name.toLowerCase() === safe.toLowerCase());
  return hit ? hit.name : safe;
}

function nowLocal() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  // 时区偏移按本机算，别写死 +08:00（换台机器或改了时区就会写错时间）
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

// ---------- 文章 ----------

async function readCategories() {
  const cats = new Set();
  try {
    const top = await fsp.readdir(CONTENT_DIR, { withFileTypes: true });
    for (const e of top) if (e.isDirectory()) cats.add(e.name);
  } catch {
    /* content/posts 可能不存在 */
  }

  async function walk(dir) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        await walk(p);
      } else if (e.name.endsWith(".md")) {
        try {
          const txt = await fsp.readFile(p, "utf-8");
          // 内联数组：categories: [a, b]
          const m = txt.match(/categories:\s*\[([^\]]*)\]/);
          if (m) {
            for (const part of m[1].split(",")) {
              const c = part.trim().replace(/^["']|["']$/g, "");
              if (c) cats.add(c);
            }
          } else {
            // 块状列表：categories:\n  - a\n  - b（手改过的文章可能是这种写法）
            const b = txt.match(/categories:\s*\r?\n((?:\s*-\s+.+\r?\n?)+)/);
            if (b) {
              for (const line of b[1].split(/\r?\n/)) {
                const c = line.replace(/^\s*-\s+/, "").trim().replace(/^["']|["']$/g, "");
                if (c) cats.add(c);
              }
            }
          }
        } catch {
          /* ignore */
        }
      }
    }
  }
  await walk(CONTENT_DIR);
  return [...cats].sort((a, b) => a.localeCompare(b, "zh"));
}

// 标签统一去重、去空白，并限制数量：标签太多详情页会挤成一片。
// 去重按小写比：vue3 和 Vue3 在 Hugo 里是同一个 term，留两个会让标签页出现重复项
function cleanTags(tags, max = 8) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(tags) ? tags : []) {
    const t = String(raw == null ? "" : raw).replace(/[\r\n\t]/g, " ").trim();
    if (!t || t.length > 24) continue;
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

async function createPost({ category, title, content, tags, draft }) {
  const slug = sanitizeFilename(title);
  const catDir = await resolveCategoryDir(category);
  const dir = path.join(CONTENT_DIR, catDir);
  await fsp.mkdir(dir, { recursive: true });

  let file = path.join(dir, slug + ".md");
  let n = 2;
  for (;;) {
    try {
      await fsp.access(file);
      file = path.join(dir, `${slug}-${n}.md`);
      n++;
    } catch {
      break;
    }
  }

  const tagList = cleanTags(tags)
    .map((t) => JSON.stringify(t))
    .join(", ");

  const fm =
    `---\ntitle: ${JSON.stringify(title)}\n` +
    `date: ${nowLocal()}\n` +
    `categories: [${JSON.stringify(catDir)}]\n` +
    (tagList ? `tags: [${tagList}]\n` : "") +
    `${draft ? "draft: true" : "draft: false"}\n---\n\n${String(content).replace(/\s+$/, "")}\n`;

  await fsp.writeFile(file, fm, "utf-8");

  const rel = path.relative(ROOT, file).split(path.sep).join("/");
  return { file: rel, permalink: postPermalink(file), absFile: file, category: catDir };
}

// ---------- 部署 ----------

// 部署异常（超时 / 崩溃）后 .git/index.lock 可能残留，会卡死后续所有 git 操作。
// 因为发布是串行的（deployQueue），此刻没有别的 git 在跑，删掉它是安全的。
function cleanupGitLock() {
  const lock = path.join(ROOT, ".git", "index.lock");
  fsp.rm(lock, { force: true }).catch(() => {});
}

function doDeploy() {
  return new Promise((resolve) => {
    const started = Date.now();
    // detached 让 bash 成为独立进程组的组长；超时杀「整个组」，
    // 否则只 kill bash，它拉起来的 hugo/git 会变成孤儿继续跑，还会留下 index.lock。
    const child = spawn("bash", ["deploy.sh"], {
      cwd: ROOT,
      env: PATH_ENV,
      detached: true,
    });
    let out = "";
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupGitLock();
      resolve(r);
    };
    // 网络卡住时 git push 可能一直不返回，别让请求和后续发布无限等下去
    const timer = setTimeout(() => {
      try {
        // 负 pid = 整个进程组；优先用这个，确保 hugo/git 一起被清掉
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }
      finish({ ok: false, code: -1, output: out + "\n部署超时（超过 5 分钟），已终止", ms: Date.now() - started });
    }, 5 * 60 * 1000);

    const push = (d) => {
      out += d;
      if (out.length > 200000) out = out.slice(-100000);
    };
    child.stdout.on("data", push);
    child.stderr.on("data", push);
    child.on("error", (e) =>
      finish({ ok: false, code: -1, output: out + "\n" + e.message, ms: Date.now() - started })
    );
    child.on("close", (code) =>
      finish({ ok: code === 0, code, output: out.slice(-8000), ms: Date.now() - started })
    );
  });
}

// 发布串行化：两次点击/两个标签页同时保存时，第二份 git 操作会撞上
// .git/index.lock，或者把前一次的 commit 顶掉。这里排队执行。
let deployQueue = Promise.resolve();
function runDeploy() {
  const task = deployQueue.then(doDeploy, doDeploy);
  deployQueue = task.then(
    () => undefined,
    () => undefined
  );
  return task;
}

// 前端历史上用了两种字段：publish 传 dryRun（true=不发布），
// site/about/delete 传 deploy（true=发布）。两种都认，避免改一处漏一处。
function shouldDeploy(payload) {
  const p = payload || {};
  if (typeof p.dryRun === "boolean") return !p.dryRun;
  if (typeof p.deploy === "boolean") return p.deploy;
  return true;
}

async function deployOrSkip(skip) {
  if (skip) return { ok: true, code: 0, skipped: true, output: "(已跳过部署，仅在本地生成文件)", ms: 0 };
  return runDeploy();
}

// ---------- 静态文件 ----------

function sendFile(res, filePath, cache = "no-store") {
  const ext = path.extname(filePath).toLowerCase();
  const stream = nodeFs.createReadStream(filePath);
  stream.on("open", () => {
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": cache });
    // HEAD 只回头部，别把整个文件也流出去
    if (res.req && res.req.method === "HEAD") {
      stream.destroy();
      res.end();
    }
  });
  stream.on("error", () => {
    if (!res.headersSent) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
}

async function resolveFile(baseDir, relPath) {
  let clean;
  try {
    clean = decodeURIComponent(relPath);
  } catch {
    return null; // 非法百分号编码，按「不存在」处理，别一路冒到 500
  }
  if (clean.includes("\u0000")) return null;

  const base = path.resolve(baseDir);
  const target = path.resolve(base, clean);
  // 用 relative 判断包含关系：startsWith 会把 sibling 目录（/web-evil）误判成在 /web 内
  const rel = path.relative(base, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;

  try {
    const stat = await fsp.stat(target);
    if (stat.isDirectory()) {
      const idx = path.join(target, "index.html");
      await fsp.access(idx);
      return idx;
    }
    return target;
  } catch {
    return null;
  }
}

// ---------- 同源保护 ----------
//
// 服务只监听 127.0.0.1，但浏览器里任何一个网页都能往 127.0.0.1 发 POST
// （CSRF），也能靠 DNS rebinding 把本站伪装成同源。写操作一旦被别的站点触发，
// 就等于让外部网页替我们发文章、改配置、关服务。
// 这里要求：Host 必须是本机地址，且带上来的 Origin 也必须是本机地址。
const LOCAL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function isLocalHostname(value) {
  const h = String(value || "").trim().toLowerCase();
  if (!h) return false;
  return LOCAL_HOSTNAMES.has(h);
}

function isLocalRequest(req) {
  const host = String(req.headers.host || "").toLowerCase().replace(/:\d+$/, "");
  if (!isLocalHostname(host)) return false;
  const origin = req.headers.origin;
  if (!origin) return true; // 同源导航、curl、本地脚本都不带 Origin
  try {
    return isLocalHostname(new URL(origin).hostname);
  } catch {
    return false;
  }
}

// ---------- 路由 ----------

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  } catch {
    res.writeHead(400);
    return res.end("Bad Request");
  }
  const pathname = url.pathname;

  if (!isLocalRequest(req)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Forbidden：只接受来自本机的请求");
  }

  try {
    // —— 页面
    if (PAGES[pathname]) {
      const file = path.join(WEB_DIR, PAGES[pathname]);
      return sendFile(res, file);
    }

    if (pathname === "/" || pathname === "") {
      const index = path.join(PUBLIC_DIR, "index.html");
      try {
        await fsp.access(index);
        return sendFile(res, index, "no-cache");
      } catch {
        res.writeHead(302, { Location: "/publish" });
        return res.end();
      }
    }

    // —— UI 资源
    if (pathname.startsWith("/ui/")) {
      const file = await resolveFile(WEB_DIR, pathname.slice("/ui/".length));
      if (!file) {
        res.writeHead(404);
        return res.end("Not Found");
      }
      return sendFile(res, file);
    }

    // —— 静态图片：优先读 static/，让刚换的头像不用等构建就能预览
    if (pathname.startsWith("/images/")) {
      const rel = pathname.slice("/images/".length);
      const fromStatic = await resolveFile(path.join(ROOT, "static", "images"), rel);
      if (fromStatic) return sendFile(res, fromStatic, "no-cache");
      const fromPublic = await resolveFile(path.join(PUBLIC_DIR, "images"), rel);
      if (fromPublic) return sendFile(res, fromPublic, "no-cache");
      res.writeHead(404);
      return res.end("Not Found");
    }

    // —— 本地学习用音频：直接读 static/audio/，不经过构建产物。
    // 只监听 127.0.0.1，且 .gitignore 排除该目录，音频不会被部署到公开站点。
    if (pathname.startsWith("/audio/")) {
      const rel = pathname.slice("/audio/".length);
      const fromStatic = await resolveFile(path.join(ROOT, "static", "audio"), rel);
      if (fromStatic) return sendFile(res, fromStatic, "no-cache");
      const fromPublic = await resolveFile(path.join(PUBLIC_DIR, "audio"), rel);
      if (fromPublic) return sendFile(res, fromPublic, "no-cache");
      res.writeHead(404);
      return res.end("Not Found");
    }

    // —— API
    if (pathname === "/api/ping") {
      return sendJSON(res, 200, { ok: true, app: "写作台", root: ROOT, port: PORT, pid: process.pid });
    }

    if (pathname === "/api/categories") {
      return sendJSON(res, 200, { ok: true, categories: await readCategories() });
    }

    if (pathname === "/api/site" && req.method === "GET") {
      const { site, social, analytics, catalog, music } = await readSiteSettings();
      return sendJSON(res, 200, { ok: true, site, social, analytics, catalog, music });
    }

    if (pathname === "/api/site" && req.method === "POST") {
      const payload = await readJSON(req);
      if (!String(payload.siteTitle || "").trim()) {
        return sendJSON(res, 400, { ok: false, error: "站点名称不能为空" });
      }
      const result = await saveSiteSettings(payload);
      const deploy = await deployOrSkip(!shouldDeploy(payload));
      return sendJSON(res, 200, {
        ok: true,
        site: result.site,
        social: result.social,
        analytics: result.analytics,
        catalog: result.catalog,
        music: result.music,
        deployed: deploy.ok,
        error: deploy.ok ? undefined : `部署失败（退出码 ${deploy.code}）`,
        deploy,
      });
    }

    if (pathname === "/api/about" && req.method === "GET") {
      return sendJSON(res, 200, { ok: true, about: await readAboutPage() });
    }

    if (pathname === "/api/about" && req.method === "POST") {
      const payload = await readJSON(req);
      if (!String(payload.body || "").trim()) {
        return sendJSON(res, 400, { ok: false, error: "首页介绍正文不能全是空白" });
      }
      const about = await saveAboutPage(payload);
      const deploy = await deployOrSkip(!shouldDeploy(payload));
      return sendJSON(res, 200, {
        ok: true,
        about,
        // 前端要拿它做「线上地址」链接，必须是绝对地址，别在页面里写死域名
        permalink: `${siteBaseURL()}/#about`,
        deployed: deploy.ok,
        error: deploy.ok ? undefined : `部署失败（退出码 ${deploy.code}）`,
        deploy,
      });
    }

    if (pathname === "/api/avatar" && req.method === "POST") {
      const type = req.headers["content-type"] || "";
      if (!avatarExtFor(type)) {
        return sendJSON(res, 400, { ok: false, error: "只支持 JPG / PNG / WebP / GIF" });
      }
      const buf = await readBody(req, 13 * 1024 * 1024);
      const { avatarURL, file } = await saveAvatarFile(buf, type);
      return sendJSON(res, 200, { ok: true, avatarURL, file });
    }

    // 文章配图上传：写进 static/images/uploads/，返回可直接插进正文的站内路径。
    // 不部署——配图单独推上去没有意义，等文章发布时由 deploy.sh 的 git add -A 一起带上。
    if (pathname === "/api/upload" && req.method === "POST") {
      const type = req.headers["content-type"] || "";
      if (!avatarExtFor(type)) {
        return sendJSON(res, 400, { ok: false, error: "只支持 JPG / PNG / WebP / GIF" });
      }
      const buf = await readBody(req, 13 * 1024 * 1024);
      const saved = await saveUploadedImage(buf, type);
      return sendJSON(res, 200, { ok: true, ...saved });
    }

    // 每日一首歌：上传音频文件（raw body），返回站内 /audio/ 地址。
    if (pathname === "/api/music/upload" && req.method === "POST") {
      const buf = await readBody(req, 30 * 1024 * 1024);
      const filename = url.searchParams.get("filename") || "";
      const saved = await saveMusicAudio(buf, req.headers["content-type"], filename);
      return sendJSON(res, 200, { ok: true, ...saved });
    }

    // 发布前给标签框补位：不足 5 个时按标题/正文/分类算出建议
    if (pathname === "/api/suggest-tags" && req.method === "POST") {
      const payload = await readJSON(req);
      const tags = suggestTags({
        title: payload.title,
        content: payload.content,
        category: payload.category,
        existing: Array.isArray(payload.existing) ? payload.existing : [],
        need: 5,
      });
      return sendJSON(res, 200, { ok: true, tags });
    }

    if (pathname === "/api/publish" && req.method === "POST") {
      const payload = await readJSON(req);
      const category = String(payload.category || "").trim();
      const title = String(payload.title || "").trim();
      const content = String(payload.content || "");
      if (!category || !title) return sendJSON(res, 400, { ok: false, error: "分类和标题必填" });
      if (!content.trim()) return sendJSON(res, 400, { ok: false, error: "正文不能为空" });

      const created = await createPost({
        category,
        title,
        content,
        tags: cleanTags(payload.tags),
        draft: payload.draft === true,
      });
      // 草稿只写本地文件、不推送；正式发布才部署。
      // 关键：文件已落地就视为「保存成功」（HTTP 200 + ok:true），部署失败只通过
      // deployed 字段反馈，前端据此提示「已保存但发布失败、可重试」，而不会误判成
      // 保存失败进而重复发布生成 标题-2.md（A3）。
      const deploy = await deployOrSkip(payload.draft === true);
      return sendJSON(res, 200, {
        ok: true,
        saved: true,
        file: created.file,
        permalink: created.permalink,
        deployed: deploy.ok,
        error: deploy.ok ? undefined : `部署失败（退出码 ${deploy.code}）`,
        deploy,
      });
    }

    if (pathname === "/api/deploy" && req.method === "POST") {
      const deploy = await runDeploy();
      return sendJSON(res, deploy.ok ? 200 : 500, {
        ok: deploy.ok,
        error: deploy.ok ? undefined : `部署失败（退出码 ${deploy.code}）`,
        deploy,
      });
    }

    // —— 评论管理（转发 Waline 管理接口，凭证只存在本机）
    if (pathname === "/api/comments" && req.method === "GET") {
      const auth = await readCommentsAuth();
      const serverURL = await walineServerURL().catch(() => "");
      const base = {
        ok: true,
        serverURL,
        siteURL: siteBaseURL(),
        hasAuth: !!(auth.email && auth.password),
        email: auth.email,
      };
      if (!serverURL) return sendJSON(res, 200, { ...base, error: "hugo.toml 里还没有配置评论服务地址" });
      if (!base.hasAuth) return sendJSON(res, 200, { ...base, error: "还没有配置评论管理员账号" });
      try {
        const data = await listComments({
          status: url.searchParams.get("status") || "approved",
          keyword: url.searchParams.get("keyword") || "",
          page: Number(url.searchParams.get("page")) || 1,
        });
        return sendJSON(res, 200, { ...base, data });
      } catch (e) {
        return sendJSON(res, 200, { ...base, error: e.message });
      }
    }

    if (pathname === "/api/comments/auth" && req.method === "POST") {
      const payload = await readJSON(req);
      const email = String(payload.email || "").trim();
      const password = String(payload.password || "");
      if (!email || !password) return sendJSON(res, 400, { ok: false, error: "邮箱和密码都要填" });
      try {
        await verifyAuth(email, password);
        await saveCommentsAuth(email, password);
        return sendJSON(res, 200, { ok: true, email });
      } catch (e) {
        return sendJSON(res, 200, { ok: false, error: e.message || "登录失败" });
      }
    }

    if (pathname === "/api/comments/update" && req.method === "POST") {
      const payload = await readJSON(req);
      const ids = (Array.isArray(payload.ids) ? payload.ids : [payload.id]).filter((v) => v !== undefined && v !== null);
      const status = String(payload.status || "");
      if (!ids.length || !status) return sendJSON(res, 400, { ok: false, error: "缺少 id 或 status" });
      try {
        const done = [];
        for (const id of ids) {
          await setCommentStatus(id, status);
          done.push(id);
        }
        return sendJSON(res, 200, { ok: true, updated: done.length });
      } catch (e) {
        return sendJSON(res, 200, { ok: false, error: e.message, updated: 0 });
      }
    }

    if (pathname === "/api/comments/delete" && req.method === "POST") {
      const payload = await readJSON(req);
      const ids = (Array.isArray(payload.ids) ? payload.ids : [payload.id]).filter((v) => v !== undefined && v !== null);
      if (!ids.length) return sendJSON(res, 400, { ok: false, error: "缺少 id" });
      try {
        const done = [];
        const failed = [];
        for (const id of ids) {
          try {
            await deleteComment(id);
            done.push(id);
          } catch (e) {
            failed.push({ id, error: e.message });
          }
        }
        // 把逐条失败原因拼进顶层 error，前端才不会只看到一句没信息量的「删除失败」
        const errText = failed.map((f) => `#${f.id}：${f.error}`).join("；");
        return sendJSON(res, 200, {
          ok: failed.length === 0,
          deleted: done.length,
          failed,
          error: errText || "",
        });
      } catch (e) {
        return sendJSON(res, 200, { ok: false, error: e.message, deleted: 0 });
      }
    }

    // —— Netlify 部署（评论服务端推到 GitHub 不会自动构建，需要手动触发）
    if (pathname === "/api/netlify" && req.method === "GET") {
      const cfg = await readDeployConfig();
      const name = await siteName().catch(() => "");
      return sendJSON(res, 200, {
        ok: true,
        site: name,
        hasHook: !!cfg.buildHook,
        hasToken: !!cfg.token,
        deploysURL: await deploysPageURL().catch(() => "https://app.netlify.com/"),
      });
    }

    if (pathname === "/api/netlify/config" && req.method === "POST") {
      const payload = await readJSON(req);
      const old = await readDeployConfig();
      const reset = payload.reset === true;
      // 前端不回显已保存的密钥，输入框留空表示「保持原样」；
      // 只有显式 reset 才清空。
      await saveDeployConfig({
        buildHook: reset ? "" : String(payload.buildHook || "").trim() || old.buildHook,
        token: reset ? "" : String(payload.token || "").trim() || old.token,
      });
      return sendJSON(res, 200, { ok: true });
    }

    if (pathname === "/api/netlify/deploy" && req.method === "POST") {
      try {
        const data = await triggerDeploy();
        return sendJSON(res, 200, { ok: true, ...data });
      } catch (e) {
        return sendJSON(res, 200, { ok: false, error: e.message });
      }
    }

    if (pathname === "/api/netlify/state" && req.method === "GET") {
      try {
        const data = await deployState();
        return sendJSON(res, 200, data);
      } catch (e) {
        return sendJSON(res, 200, { ok: false, error: e.message });
      }
    }

    // —— 文章管理
    if (pathname === "/api/posts" && req.method === "GET") {
      const posts = await listPosts();
      return sendJSON(res, 200, {
        ok: true,
        posts: posts.map(({ abs, mtime, ...rest }) => rest),
        stats: {
          total: posts.length,
          drafts: posts.filter((p) => p.draft).length,
          words: posts.reduce((n, p) => n + p.words, 0),
        },
      });
    }

    if (pathname === "/api/post" && req.method === "GET") {
      const file = url.searchParams.get("file") || "";
      if (!file) return sendJSON(res, 400, { ok: false, error: "缺少 file 参数" });
      try {
        const post = await readPost(file);
        return sendJSON(res, 200, { ok: true, post, categories: await readCategories() });
      } catch (e) {
        if (e && e.code === "ENOENT") return sendJSON(res, 404, { ok: false, error: "文件不存在，可能已被删除" });
        throw e;
      }
    }

    if (pathname === "/api/post" && req.method === "POST") {
      const payload = await readJSON(req);
      const file = String(payload.file || "").trim();
      const category = String(payload.category || "").trim();
      const title = String(payload.title || "").trim();
      const content = String(payload.content || "");
      if (!file) return sendJSON(res, 400, { ok: false, error: "缺少 file 参数" });
      if (!title) return sendJSON(res, 400, { ok: false, error: "标题不能为空" });
      if (!category) return sendJSON(res, 400, { ok: false, error: "分类不能为空" });
      if (!content.trim()) return sendJSON(res, 400, { ok: false, error: "正文不能为空" });

      const saved = await savePost({
        file,
        category,
        title,
        content,
        tags: cleanTags(payload.tags),
        draft: typeof payload.draft === "boolean" ? payload.draft : undefined,
      });
      // 草稿只在本地落盘、不推送（公开仓库不该出现没写完的稿子）。
      // 但「已发布 → 草稿」这种状态翻转必须推上线：draft:true 只改本地文件的话，
      // 线上那篇还在，界面上写着「已转为草稿」其实是假的。
      const draftNow = typeof payload.draft === "boolean" ? payload.draft : saved.draftBefore;
      const flipped = typeof payload.draft === "boolean" && payload.draft !== saved.draftBefore;
      const deploy = await deployOrSkip(draftNow && !flipped);
      // 同 /api/publish：保存成功即 200，部署失败只通过 deployed 反馈（A3）
      return sendJSON(res, 200, {
        ok: true,
        saved: true,
        file: saved.file,
        permalink: saved.permalink,
        draftBefore: saved.draftBefore,
        deployed: deploy.ok,
        error: deploy.ok ? undefined : `部署失败（退出码 ${deploy.code}）`,
        deploy,
      });
    }

    if (pathname === "/api/posts/delete" && req.method === "POST") {
      const payload = await readJSON(req);
      const { deleted, missing } = await deletePosts(payload.files);
      const deploy = await deployOrSkip(!shouldDeploy(payload));
      // 删除成功即 200；部署失败也照常回 200，但带 deployed:false，前端会提示
      // 「已删除但发布失败」（文件已删，只是没推上去），而不是误判删除失败（A3）
      return sendJSON(res, 200, {
        ok: true,
        deleted,
        missing,
        deployed: deploy.ok,
        error: deploy.ok ? undefined : `已删除 ${deleted.length} 篇，但部署失败（退出码 ${deploy.code}）`,
        deploy,
      });
    }

    if (pathname === "/api/shutdown" && req.method === "POST") {
      sendJSON(res, 200, { ok: true });
      setTimeout(() => process.exit(0), 120);
      return;
    }

    // —— 其余按构建产物预览
    const file = await resolveFile(PUBLIC_DIR, pathname.replace(/^\//, ""));
    if (file) return sendFile(res, file, "no-cache");

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
  } catch (e) {
    const msg = String((e && e.message) || e);
    const status = (e && e.status) || 500;
    if (!res.headersSent) sendJSON(res, status, { ok: false, error: msg });
    else {
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`写作台已启动 → http://${HOST}:${PORT}/publish`);
});

server.on("error", (e) => {
  if (e.code === "EADDRINUSE") {
    console.error(
      `端口 ${PORT} 已被占用：写作台可能已经在运行（直接打开 http://${HOST}:${PORT}/publish），` +
        `或者换个端口启动：PORT=4333 bun publish-server.mjs`
    );
  } else {
    console.error(`服务启动失败：${e.message}`);
  }
  process.exit(1);
});

process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
