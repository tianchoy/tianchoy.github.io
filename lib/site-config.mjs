// hugo.toml 的定点读写 + 主题社交图标清单解析
//
// 设计原则：不整体解析再序列化 TOML——那会丢掉 hugo.toml 里的注释、空行和顺序。
// 这里只按「段名 + 键」定位到具体行做替换，找不到才追加，其余内容原样保留。

import path from "node:path";
import { promises as fsp } from "node:fs";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, "..");
export const TOML_PATH = path.join(ROOT, "hugo.toml");
export const SOCIAL_YML = path.join(ROOT, "assets", "data", "social.yml");

// ---------- TOML 扫描 ----------

const SECTION_RE = /^(\s*)\[(\[)?([^\[\]]+)\](\])?\s*(?:#.*)?$/;

function scan(text) {
  const lines = text.split("\n");
  const sections = [{ name: "", array: false, headerIdx: -1, start: 0, end: lines.length, indent: "" }];
  let cur = sections[0];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trimStart()[0] !== "[") continue; // 绝大多数行快速跳过
    const m = line.match(SECTION_RE);
    if (!m) continue;
    cur.end = i;
    const decl = {
      name: m[3].trim(),
      array: Boolean(m[2]),
      headerIdx: i,
      start: i + 1,
      end: lines.length,
      indent: null,
    };
    sections.push(decl);
    cur = decl;
  }

  // 每个段内部键的统一缩进：取第一行 key = value 的缩进
  for (const sec of sections) {
    for (let i = sec.start; i < sec.end; i++) {
      const line = lines[i];
      if (!line.trim() || /^\s*#/.test(line)) continue;
      const m = line.match(/^(\s*)[A-Za-z0-9_."'-]+\s*=/);
      if (m) {
        sec.indent = m[1];
        break;
      }
    }
    if (sec.indent === null) sec.indent = "  ";
  }

  return { lines, sections };
}

function findSection(sections, name) {
  const target = String(name).toLowerCase();
  return sections.find((s) => s.name.toLowerCase() === target) || null;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// TOML basic string：JSON 的转义规则在这里是安全的子集
export function tomlString(value) {
  return JSON.stringify(String(value == null ? "" : value));
}

function unquote(raw) {
  let v = String(raw).trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1);
  }
  return v.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

function stripComment(raw) {
  // 只在字符串之外遇到 # 才当注释
  let inDq = false;
  let inSq = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '"' && !inSq && raw[i - 1] !== "\\") inDq = !inDq;
    else if (c === "'" && !inDq) inSq = !inSq;
    else if (c === "#" && !inDq && !inSq) return raw.slice(0, i);
  }
  return raw;
}

// TOML 内联表 { url = "…" } —— 主题用它来直接指定完整地址，绕过 Prefix 拼接
function parseInlineTable(raw) {
  const m = String(raw).trim().match(/^\{([\s\S]*)\}$/);
  if (!m) return null;
  const out = {};
  const re = /([A-Za-z0-9_-]+)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*'|[^,]+)/g;
  let x;
  while ((x = re.exec(m[1])) !== null) out[x[1].toLowerCase()] = unquote(x[2].trim());
  return out;
}

// 读取某段下的所有键值（同段重复出现时以第一次为准，[[menu.main]] 这种数组表只取第一块）
export function readSection(text, sectionName) {
  const { lines, sections } = scan(text);
  const sec = findSection(sections, sectionName);
  const out = {};
  if (!sec) return out;
  for (let i = sec.start; i < sec.end; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const m = line.match(/^(\s*)([A-Za-z0-9_."'-]+)\s*=\s*(.*)$/);
    if (!m) continue;
    const key = m[2].replace(/^["']|["']$/g, "");
    const lower = key.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(out, lower)) continue;
    const raw = stripComment(m[3]).trim();
    const table = parseInlineTable(raw);
    out[lower] = {
      key,
      raw,
      table,
      value: table ? table.url || table.id || "" : unquote(raw),
    };
  }
  return out;
}

export function getValue(text, sectionName, key) {
  const sec = readSection(text, sectionName);
  const hit = sec[String(key).toLowerCase()];
  return hit ? hit.value : undefined;
}

// 在指定段里设置 key：命中就改值（保留原缩进与键名大小写），否则追加到段末
// 输入走 TOML 字符串编码；需要写内联表等原始表达式时用 setRaw
export function setValue(text, sectionName, key, value) {
  return setRaw(text, sectionName, key, tomlString(value));
}

// expr 必须是已经编码好的 TOML 值表达式，例如 `"abc"` 或 `{ url = "https://…" }`
export function setRaw(text, sectionName, key, expr) {
  const { lines, sections } = scan(text);
  const sec = findSection(sections, sectionName);

  if (!sec) {
    // 段不存在：追加到文件末尾（仅支持一级 params.xxx 形式，够本项目用）
    const block = [`[${sectionName}]`, `  ${key} = ${expr}`, ""];
    const base = text.endsWith("\n") ? text : text + "\n";
    return base + "\n" + block.join("\n");
  }

  const re = new RegExp("^(\\s*)" + escapeRe(key) + "\\s*=", "i");
  for (let i = sec.start; i < sec.end; i++) {
    if (re.test(lines[i])) {
      const indent = lines[i].match(re)[1];
      lines[i] = `${indent}${key} = ${expr}`;
      return lines.join("\n");
    }
  }

  let insertAt = sec.start;
  for (let i = sec.start; i < sec.end; i++) {
    if (lines[i].trim() && !/^\s*#/.test(lines[i])) insertAt = i + 1;
  }
  lines.splice(insertAt, 0, `${sec.indent}${key} = ${expr}`);
  return lines.join("\n");
}

export function applyEdits(text, edits) {
  let out = text;
  for (const [section, key, value] of edits) out = setValue(out, section, key, value);
  return out;
}

// ---------- 站点设置读写 ----------

export const AVATAR_DIR = path.join(ROOT, "static", "images");

export async function readToml() {
  return fsp.readFile(TOML_PATH, "utf-8");
}

export async function writeToml(text) {
  // 写前做个最小校验，避免把 hugo.toml 写坏
  const { sections } = scan(text);
  const hasParams = sections.some((s) => s.name.toLowerCase() === "params");
  if (!hasParams) throw new Error("hugo.toml 结构异常（缺少 [params]），已放弃写入");
  await fsp.writeFile(TOML_PATH, text, "utf-8");
}

// 主题支持的社交平台清单（读 assets/data/social.yml）
//
// 主题里同一个平台可能登记了多种 URL 形态（YouTube 就占了三项：user/、c/、channel/），
// 直接丢给下拉框会出现三个「YouTube」。这里按显示名合并成一项，其余记为 aliases：
//   - 下拉只看到一项；
//   - 已有配置里写成别名键（Youtubelegacy 等）的仍能读出来、写回去。
const LABEL_LOWER_KEEP = new Set(["bilibili", "deviantart", "flickr", "slideshare", "soundcloud"]);

function prettyLabel(raw, key) {
  const s = String(raw || key || "").trim();
  if (!s) return key;
  if (/^[a-z0-9.+ ]+$/.test(s) && !LABEL_LOWER_KEEP.has(s) && s.length > 1) {
    return s.replace(/\b[a-z]/g, (c) => c.toUpperCase());
  }
  return s;
}

let catalogCache = null;

// 社交平台品牌色（兜底用；social.yml 里写了 Color 的优先）。
// 写作台与博客共用这份取值，保证「添加即彩色、风格统一」。
const BRAND_COLORS = {
  github: "#24292f", linkedin: "#0a66c2", twitter: "#1da1f2", instagram: "#e4405f",
  facebook: "#1877f2", telegram: "#26a5e4", medium: "#000000", gitlab: "#fc6d26",
  youtubelegacy: "#ff0000", youtubecustom: "#ff0000", youtubechannel: "#ff0000",
  tumblr: "#36465d", quora: "#b92b27", keybase: "#33a0ff", pinterest: "#bd081c",
  reddit: "#ff4500", codepen: "#000000", freecodecamp: "#0a0a23", bitbucket: "#0052cc",
  stackoverflow: "#f48024", weibo: "#e6162d", odnoklassniki: "#ee8208", vk: "#0077ff",
  flickr: "#ff0084", xing: "#026466", snapchat: "#fffc00", soundcloud: "#ff5500",
  spotify: "#1db954", bandcamp: "#1ea0c3", paypal: "#003087", fivehundredpx: "#0099e5",
  mix: "#ff8226", goodreads: "#f3c61d", lastfm: "#d51007", foursquare: "#f94877",
  hackernews: "#ff6600", kickstarter: "#05ce78", patreon: "#f96854", steam: "#1b2838",
  twitch: "#9146ff", strava: "#fc4c02", skype: "#00aff0", whatsapp: "#25d366",
  zhihu: "#0084ff", douban: "#2e9b4c", angellist: "#1c7eff", slideshare: "#00a0dc",
  jsfiddle: "#0084ff", deviantart: "#05cc47", behance: "#1769ff", dribbble: "#ea4c89",
  wordpress: "#21759b", vine: "#00b489", googlescholar: "#4285f4", researchgate: "#00ccbb",
  mastodon: "#6364ff", thingiverse: "#248bfb", devto: "#0a0a0a", gitea: "#609926",
  xmpp: "#444444", matrix: "#0dbd8b", bilibili: "#fb7299", email: "#e8503a",
  rss: "#ffa500", fanfou: "#009fe3",
};

export async function readSocialCatalog() {
  if (catalogCache) return catalogCache;
  const raw = await fsp.readFile(SOCIAL_YML, "utf-8");
  const all = [];
  let cur = null;
  for (const line of raw.split("\n")) {
    const l = line.replace(/\s+$/, "");
    if (!l || /^\s*#/.test(l)) continue;
    let m = l.match(/^([A-Za-z0-9_]+):\s*$/);
    if (m) {
      cur = { key: m[1], weight: 999, prefix: "", template: "", url: "", label: m[1], icon: "" };
      all.push(cur);
      continue;
    }
    if (!cur) continue;
    m = l.match(/^\s{2}(Weight|Prefix|Template|Url|Title|Newtab|Icon):\s*(.*)$/);
    if (m) {
      const k = m[1].toLowerCase();
      const v = m[2].trim();
      if (k === "weight") cur.weight = Number(v) || 999;
      else if (k === "title") cur.label = v;
      else if (k === "prefix") cur.prefix = v;
      else if (k === "template") cur.template = v;
      else if (k === "url") cur.url = v;
      continue;
    }
    m = l.match(/^\s{4}(Class|Color|Simpleicons):\s*(.*)$/);
    if (m) {
      const v = m[2].trim().replace(/^["']|["']$/g, "");
      if (m[1] === "Class") cur.icon = v;
      else if (m[1] === "Color") cur.color = v;
      else cur.simpleicons = v;
    }
  }

  // 没有显式 Color 的平台，用内置品牌色兜底；再没有就用中性灰
  for (const c of all) {
    if (!c.color) c.color = BRAND_COLORS[c.key.toLowerCase()] || "#6b7280";
  }

  all.sort((a, b) => a.weight - b.weight || a.key.localeCompare(b.key));

  // simple-icons 平台（social.yml 用 Icon.Simpleicons 声明）：把本地 SVG 读进来，
  // 统一把 fill 改成 currentColor，方便前端用 CSS color 上品牌色。
  // 本地源：themes/liubai/assets/lib/simple-icons/icons/<name>.svg（2240 个全集）。
  const SI_DIR = path.join(ROOT, "themes/liubai/assets/lib/simple-icons/icons");
  await Promise.all(
    all.map(async (c) => {
      if (!c.simpleicons) return;
      try {
        const file = path.join(SI_DIR, `${c.simpleicons}.svg`);
        let svg = await fsp.readFile(file, "utf-8");
        // 保证 SVG 用 currentColor 填充，便于前端用 CSS color 上品牌色。
        // 有的 simple-icons 没写 fill（默认黑色），有的写了 fill="#000"，统一处理。
        if (/<svg[^>]*\bfill=/.test(svg)) {
          svg = svg.replace(/fill="(#[0-9a-fA-F]{3,8}|currentColor|black|white)"/g, 'fill="currentColor"');
        } else {
          svg = svg.replace(/<svg(\s|>)/, '<svg fill="currentColor"$1');
        }
        c.svg = svg;
      } catch {
        c.svg = "";
      }
    })
  );

  // 按显示名分组去重，保留权重最小的一项作为主键
  const groups = new Map();
  for (const c of all) {
    const gk = c.label.trim().toLowerCase();
    if (!groups.has(gk)) groups.set(gk, []);
    groups.get(gk).push(c);
  }

  const merged = [];
  const aliasOf = new Map(); // 别名小写 → 主键小写
  const labelOf = new Map(); // 显示名小写 → 主键小写（前端按显示名提交时也能认）
  for (const [, arr] of groups) {
    const primary = arr[0];
    const aliases = arr.slice(1).map((a) => a.key);
    for (const a of aliases) aliasOf.set(a.toLowerCase(), primary.key.toLowerCase());
    labelOf.set(primary.label.trim().toLowerCase(), primary.key.toLowerCase());
    merged.push({
      ...primary,
      label: prettyLabel(primary.label, primary.key),
      aliases,
    });
  }

  catalogCache = {
    all,
    merged,
    byKey: new Map(all.map((c) => [c.key.toLowerCase(), c])),
    byMerged: new Map(merged.map((c) => [c.key.toLowerCase(), c])),
    aliasOf,
    labelOf,
  };
  return catalogCache;
}

// 把任意写法（含别名）归一到主键，写回 hugo.toml 时用
function resolveKey(rawKey) {
  if (!catalogCache) return null;
  const k = String(rawKey || "").trim().toLowerCase();
  if (!k) return null;
  const primary =
    catalogCache.aliasOf.get(k) ||
    (catalogCache.byKey.has(k) ? k : null) ||
    catalogCache.labelOf.get(k) ||
    null;
  if (!primary) return null;
  const hit = catalogCache.byKey.get(primary);
  return hit ? hit.key : null;
}

// 名字转成 hugo.toml 里惯用的键名：github → Github（查找大小写不敏感）
function canonicalKey(rawKey) {
  const key = resolveKey(rawKey);
  if (!key) return "";
  return key.charAt(0).toUpperCase() + key.slice(1);
}

export function tomlSocialKeyLabel(key) {
  const k = String(key || "").trim();
  return k.charAt(0).toUpperCase() + k.slice(1);
}

export function normalizeSocialKey(rawKey) {
  return canonicalKey(rawKey);
}

// 当前配置的社交平台（保持 hugo.toml 里的原始键名与顺序）
export function listSocial(text, catalog) {
  const sec = readSection(text, "params.social");
  const entries = [];
  for (const item of Object.values(sec)) {
    if (!item.value) continue;
    const primary = catalog.merged.find((c) => c.key.toLowerCase() === item.key.toLowerCase())
      || catalog.merged.find((c) => (c.aliases || []).some((a) => a.toLowerCase() === item.key.toLowerCase()))
      || catalog.merged.find((c) => c.label.toLowerCase() === item.key.toLowerCase());
    const entry = { key: item.key, label: primary ? primary.label : item.key, value: item.value };
    if (item.raw.trim().startsWith("{")) {
      entry.form = "url";
      entry.table = item.table;
    }
    entries.push(entry);
  }
  return entries;
}

export function socialUrl(entry, catalog) {
  if (entry && entry.table && entry.table.url) return entry.table.url;
  const c = catalog.merged.find(
    (x) =>
      x.key.toLowerCase() === String(entry.key).toLowerCase() ||
      (x.aliases || []).some((a) => a.toLowerCase() === String(entry.key).toLowerCase())
  );
  const v = String(entry.value || "");
  if (!c) return v;
  if (/^https?:\/\//i.test(v) || /^mailto:/i.test(v) || v.startsWith("/")) return v;
  if (c.template) return c.template.replace("%v", v);
  if (c.prefix) return c.prefix.replace(/\/+$/, "") + "/" + v.replace(/^\/+/, "");
  return v;
}

// 值可能是「账号」，也可能是用户直接粘的完整地址。
// 主题会把账号用 Prefix/Template 拼成链接，所以完整地址必须写成 { url = "…" } 内联表，
// 否则 https://github.com/foo 会被拼成 https://github.com/https://github.com/foo。
function socialValueExpr(entry, value) {
  const v = String(value || "").trim();
  if (!v) return tomlString("");
  const looksAbsolute = /^(https?:\/\/|mailto:|tel:|skype:|xmpp:|\/)/i.test(v);
  if (!looksAbsolute) return tomlString(v);

  // 完整地址里正好是平台自己的前缀时，还原成账号，hugo.toml 更整洁、主题行为不变
  const prefix = String(entry.prefix || "").replace(/\/+$/, "");
  if (prefix && v.toLowerCase().startsWith(prefix.toLowerCase() + "/")) {
    return tomlString(v.slice(prefix.length + 1));
  }
  const scheme = String(entry.template || "").match(/^([a-z]+:(?:\/\/)?)/i);
  if (scheme && v.toLowerCase().startsWith(scheme[1].toLowerCase())) {
    return tomlString(v.slice(scheme[1].length));
  }
  return `{ url = ${tomlString(v)} }`;
}

// ---------- 访问统计 ----------

export const ANALYTICS_PROVIDERS = ["none", "goatcounter", "umami", "ga4", "cloudflare", "busuanzi"];

/* GoatCounter 的 site 只该是子域名本身（tianchao）。模板里会拼成
   https://<site>.goatcounter.com，所以用户把整条 URL 粘进来必须剥掉协议、
   路径和 .goatcounter.com 后缀，否则会拼出 https://https://x.goatcounter.com.goatcounter.com。 */
export function normalizeGoatSite(raw) {
  let s = String(raw == null ? "" : raw).trim();
  if (!s) return "";
  s = s.replace(/^https?:\/\//i, "").replace(/^\/\//, "");
  s = s.split(/[/?#\s]/)[0];
  s = s.replace(/\.goatcounter\.com\.?$/i, "");
  return s.toLowerCase().replace(/[^a-z0-9-]/g, "");
}

export function readAnalytics(text) {
  const countersRaw = getValue(text, "params.analytics.goatcounter", "counters");
  return {
    provider: (getValue(text, "params.analytics", "provider") || "none").toLowerCase(),
    goatcounterSite: normalizeGoatSite(getValue(text, "params.analytics.goatcounter", "site")),
    goatcounterCounters: countersRaw === undefined ? true : String(countersRaw).toLowerCase() !== "false",
    umamiScript: getValue(text, "params.analytics.umami", "script") || "https://cloud.umami.is/script.js",
    umamiWebsiteId: getValue(text, "params.analytics.umami", "websiteId") || "",
    ga4MeasurementId: getValue(text, "params.analytics.ga4", "measurementId") || "",
    cloudflareToken: getValue(text, "params.analytics.cloudflare", "token") || "",
  };
}

export function readMusic(text) {
  return {
    title: getValue(text, "params.music", "title") || "",
    artist: getValue(text, "params.music", "artist") || "",
    audioURL: getValue(text, "params.music", "audioURL") || "",
  };
}

function saveAnalytics(text, input) {
  const a = input || {};
  const provider = ANALYTICS_PROVIDERS.includes(String(a.provider || "").toLowerCase())
    ? String(a.provider).toLowerCase()
    : "none";

  // 先写 provider，保证 [params.analytics] 段存在，后续子表才有地方插
  let out = setValue(text, "params.analytics", "provider", provider);
  out = setValue(out, "params.analytics.goatcounter", "site", normalizeGoatSite(a.goatcounterSite));
  out = setRaw(out, "params.analytics.goatcounter", "counters", a.goatcounterCounters === false ? "false" : "true");
  out = setValue(out, "params.analytics.umami", "script", String(a.umamiScript || "").trim() || "https://cloud.umami.is/script.js");
  out = setValue(out, "params.analytics.umami", "websiteId", String(a.umamiWebsiteId || "").trim());
  out = setValue(out, "params.analytics.ga4", "measurementId", String(a.ga4MeasurementId || "").trim());
  out = setValue(out, "params.analytics.cloudflare", "token", String(a.cloudflareToken || "").trim());
  return out;
}

export async function readSiteSettings() {
  const text = await readToml();
  const catalog = await readSocialCatalog();
  const social = listSocial(text, catalog);
  return {
    toml: text,
    site: {
      title: getValue(text, "", "title") || "",
      description: getValue(text, "params", "description") || "",
      keywords: getValue(text, "params", "keywords") || "",
      profileTitle: getValue(text, "params.home.profile", "title") || "",
      subtitle: getValue(text, "params.home.profile", "subtitle") || "",
      avatarURL: getValue(text, "params.home.profile", "avatarURL") || "",
      typeit: getValue(text, "params.home.profile", "typeit") === "true",
      titleImage: null,
    },
    social,
    analytics: readAnalytics(text),
    music: readMusic(text),
    // 下拉框用去重后的清单；同一平台的其它写法在 aliases 里
    catalog: catalog.merged.map((c) => ({
      key: c.key.charAt(0).toUpperCase() + c.key.slice(1),
      raw: c.key,
      label: c.label,
      icon: c.icon,
      color: c.color,
      simpleicons: c.simpleicons || "",
      svg: c.svg || "",
      prefix: c.prefix,
      template: c.template,
      url: c.url,
      aliases: c.aliases,
    })),
  };
}

export async function saveSiteSettings(payload) {
  const catalog = await readSocialCatalog();
  const mergedByKey = catalog.byMerged;
  let text = await readToml();

  const title = String(payload.siteTitle || "").trim();
  const description = String(payload.description || "").trim();
  const profileTitle = String(payload.profileTitle || "").trim();
  const subtitle = String(payload.subtitle || "").trim();

  const edits = [["", "title", title]];
  edits.push(["params", "title", title]);
  edits.push(["params", "description", description]);
  edits.push(["params.header.title", "name", title]);
  // 首页大标题留空时回落到站点名称，避免首页只剩副标题
  edits.push(["params.home.profile", "title", profileTitle || title]);
  edits.push(["params.home.profile", "subtitle", subtitle]);

  for (const [section, key, value] of edits) {
    if (payload.only && !payload.only.includes(`${section}.${key}`)) continue;
    text = setValue(text, section, key, value);
  }

  // 社交平台：以提交的整份清单为准，未提交的旧条目清空（主题会跳过空值）
  if (Array.isArray(payload.social)) {
    const wanted = new Map(); // 主键小写 → { key, value, meta }
    for (const item of payload.social) {
      const value = String(item && item.value != null ? item.value : "").trim();
      if (!value) continue;
      const key = canonicalKey(item.key);
      if (!key) throw new Error(`不支持的社交平台：${item.key}`);
      const meta = mergedByKey.get(key.toLowerCase()) || {};
      wanted.set(key.toLowerCase(), { key, value, meta });
    }

    const existing = readSection(text, "params.social");
    const seen = new Set();
    for (const item of Object.values(existing)) {
      const primary = canonicalKey(item.key);
      if (!primary) continue;
      const k = primary.toLowerCase();
      if (seen.has(k)) {
        // 同一平台的别名键（如 Youtubecustom）留着也是重复项，直接清掉
        if (item.value) text = setRaw(text, "params.social", item.key, tomlString(""));
        continue;
      }
      seen.add(k);
      const hit = wanted.get(k);
      if (hit) {
        text = setRaw(text, "params.social", item.key, socialValueExpr(hit.meta, hit.value));
        wanted.delete(k);
      } else if (item.value) {
        text = setRaw(text, "params.social", item.key, tomlString(""));
      }
    }
    for (const { key, value, meta } of wanted.values()) {
      text = setRaw(text, "params.social", key, socialValueExpr(meta, value));
    }
  }

  if (payload.analytics) {
    text = saveAnalytics(text, payload.analytics);
  }

  let oldMusicFile = "";
  if (payload.music) {
    const m = payload.music || {};
    const oldURL = getValue(text, "params.music", "audioURL") || "";
    const nextURL = String(m.audioURL || "").trim();
    if (nextURL && !nextURL.startsWith("/audio/") && !/^https?:\/\//i.test(nextURL)) {
      throw userError("音乐地址不合法");
    }
    if (nextURL !== oldURL) oldMusicFile = musicFileFromURL(oldURL);
    text = setValue(text, "params.music", "title", String(m.title || "").trim().slice(0, 80));
    text = setValue(text, "params.music", "artist", String(m.artist || "").trim().slice(0, 80));
    text = setValue(text, "params.music", "audioURL", nextURL);
  }

  await writeToml(text);
  if (oldMusicFile) await fsp.rm(oldMusicFile, { force: true }).catch(() => {});
  return readSiteSettings();
}

// ---------- 头像 ----------

const AVATAR_EXT = { "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };

export function avatarExtFor(contentType) {
  return AVATAR_EXT[String(contentType || "").split(";")[0].trim().toLowerCase()] || null;
}

// 用户输入错误（格式不对、超大小）带 400，路由层才能回给浏览器而不是 500
function userError(message) {
  const e = new Error(message);
  e.status = 400;
  return e;
}

export async function saveAvatarFile(buffer, contentType) {
  const ext = avatarExtFor(contentType);
  if (!ext) throw userError("只支持 JPG / PNG / WebP / GIF 格式的图片");
  if (!buffer || !buffer.length) throw userError("图片内容为空");
  if (buffer.length > 12 * 1024 * 1024) throw userError("图片超过 12MB，请先压缩");

  await fsp.mkdir(AVATAR_DIR, { recursive: true });
  const target = path.join(AVATAR_DIR, `profile.${ext}`);
  await fsp.writeFile(target, buffer);

  // 其余格式的旧头像清掉，避免 static/images 里堆垃圾
  for (const other of ["jpg", "png", "webp", "gif"]) {
    if (other === ext) continue;
    await fsp.rm(path.join(AVATAR_DIR, `profile.${other}`), { force: true });
  }

  // 顺手用 macOS 自带的 sips 压到合理尺寸；压不了不影响主流程
  await shrinkWithSips(target).catch(() => {});
  const version = Date.now().toString(36);
  const avatarURL = `/images/profile.${ext}?v=${version}`;
  let text = await readToml();
  text = setValue(text, "params.home.profile", "avatarURL", avatarURL);
  await writeToml(text);
  return { avatarURL, file: path.relative(ROOT, target).split(path.sep).join("/") };
}

// 头像不该有 4MB 原图：超过 512px 才用 sips 缩放，小图原样保留（避免无意义重编码掉画质）
function sipsRun(args) {
  return new Promise((resolve, reject) => {
    const child = spawn("sips", args, { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error("sips 执行失败"))));
  });
}

async function shrinkWithSips(file, maxPx = 512) {
  const info = await sipsRun(["-g", "pixelWidth", "-g", "pixelHeight", file]);
  const w = Number((info.match(/pixelWidth:\s*(\d+)/) || [])[1] || 0);
  const h = Number((info.match(/pixelHeight:\s*(\d+)/) || [])[1] || 0);
  if (!w || !h || Math.max(w, h) <= maxPx) return;
  await sipsRun(["-Z", String(maxPx), file, "--out", file]);
}

// ---------- 文章配图上传 ----------

export const UPLOAD_DIR = path.join(ROOT, "static", "images", "uploads");

// 按内容哈希命名：同一张图重复上传不会在仓库里堆出多份，
// 前面带日期只是为了在 Finder 里按时间排得顺。
export async function saveUploadedImage(buffer, contentType) {
  const ext = avatarExtFor(contentType);
  if (!ext) throw userError("只支持 JPG / PNG / WebP / GIF 格式的图片");
  if (!buffer || !buffer.length) throw userError("图片内容为空");
  if (buffer.length > 12 * 1024 * 1024) throw userError("图片超过 12MB，请先压缩");

  const now = new Date();
  const p = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}`;
  const sub = `${now.getFullYear()}${p(now.getMonth() + 1)}`;
  const dir = path.join(UPLOAD_DIR, sub);
  await fsp.mkdir(dir, { recursive: true });

  const hash = createHash("sha1").update(buffer).digest("hex").slice(0, 10);
  const name = `${stamp}-${hash}.${ext}`;
  const target = path.join(dir, name);
  await fsp.writeFile(target, buffer);

  // 手机上拍的原图动辄 4MB，Hugo 只是原样拷过去，压一下省流量；压不了不影响主流程。
  // 文章配图上限 1600px（比头像的 512 宽松，正文宽 800 左右还有 2 倍余量给高分屏）
  await shrinkWithSips(target, 1600).catch(() => {});

  return {
    url: `/images/uploads/${sub}/${name}`,
    file: path.relative(ROOT, target).split(path.sep).join("/"),
    bytes: buffer.length,
  };
}

// ---------- 每日一首歌 ----------

export const AUDIO_DIR = path.join(ROOT, "static", "audio");

const AUDIO_MIME_EXT = {
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/m4a": "m4a",
  "audio/aac": "aac",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
};

const AUDIO_EXTS = new Set(["mp3", "m4a", "aac", "ogg", "wav", "flac"]);

function audioExtFor(contentType, filename) {
  const ext = path.extname(String(filename || "")).slice(1).toLowerCase();
  if (AUDIO_EXTS.has(ext)) return ext;
  const mime = String(contentType || "").split(";")[0].trim().toLowerCase();
  return AUDIO_MIME_EXT[mime] || null;
}

function musicFileFromURL(url) {
  const clean = String(url || "").split(/[?#]/)[0];
  if (!clean.startsWith("/audio/")) return "";
  const name = clean.slice("/audio/".length);
  if (!name || name.includes("/") || name.includes("\\") || name.startsWith(".")) return "";
  return path.join(AUDIO_DIR, name);
}

export async function saveMusicAudio(buffer, contentType, filename) {
  const ext = audioExtFor(contentType, filename);
  if (!ext) throw userError("只支持 MP3 / M4A / AAC / OGG / WAV / FLAC 格式的音频");
  if (!buffer || !buffer.length) throw userError("音频内容为空");
  if (buffer.length > 30 * 1024 * 1024) throw userError("音频超过 30MB，请压缩后再上传");

  await fsp.mkdir(AUDIO_DIR, { recursive: true });
  const now = new Date();
  const p = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}`;
  const hash = createHash("sha1").update(buffer).digest("hex").slice(0, 10);
  const name = `daily-${stamp}-${hash}.${ext}`;
  const target = path.join(AUDIO_DIR, name);
  await fsp.writeFile(target, buffer);

  return {
    audioURL: `/audio/${name}`,
    file: path.relative(ROOT, target).split(path.sep).join("/"),
    bytes: buffer.length,
  };
}
