// 把当前目录部署为一个独立的 Netlify 站点（只承载音乐代理函数）。
// 用法：node tools/music-proxy/deploy.mjs
// 复用写作台的 .deploy-auth.json 里的 Netlify Personal Access Token。
//
// 注意：Netlify 的 zip 上传接口只做静态文件后处理，不会打包 Functions，
// 所以这里在拿到站点 id 后调用 Netlify CLI（npx）完成带函数的部署。

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const TOKEN_FILE = path.join(ROOT, ".deploy-auth.json");
const STATE_FILE = path.join(HERE, ".site.json");
const SITE_NAME = "tianchoy-music-proxy";
const API = "https://api.netlify.com/api/v1";

const token = JSON.parse(readFileSync(TOKEN_FILE, "utf8")).token;
if (!token) throw new Error(".deploy-auth.json 里没有 token");

async function api(p, options = {}) {
  const res = await fetch(API + p, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) },
    signal: AbortSignal.timeout(60000),
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  if (!res.ok) {
    const err = new Error(body?.message || body?.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

let site;
if (existsSync(STATE_FILE)) {
  const saved = JSON.parse(readFileSync(STATE_FILE, "utf8"));
  try {
    site = await api(`/sites/${saved.id}`);
  } catch {
    site = null;
  }
}
if (!site) {
  let name = SITE_NAME;
  for (let i = 0; i < 5; i++) {
    try {
      site = await api("/sites", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      break;
    } catch (e) {
      if (e.status !== 409) throw e;
      name = `${SITE_NAME}-${i + 2}`;
    }
  }
  if (!site) throw new Error("无法创建 Netlify 站点");
  writeFileSync(STATE_FILE, JSON.stringify({ id: site.id, name: site.name }, null, 2));
}

console.log(`部署函数到 ${site.name} ...`);
execFileSync(
  "npx",
  [
    "--yes",
    "netlify-cli@17",
    "deploy",
    "--site",
    site.id,
    "--prod",
    "--dir",
    "public",
    "--functions",
    "netlify/functions",
  ],
  {
    cwd: HERE,
    stdio: "inherit",
    env: {
      ...process.env,
      NETLIFY_AUTH_TOKEN: token,
      // 避开 ~/.npm 缓存的 safe-delete 问题（写权限受限时尤其需要）
      npm_config_cache: process.env.npm_config_cache || "/tmp/npm-cache-music",
    },
    timeout: 600000,
  },
);

const url = `https://${site.name}.netlify.app/.netlify/functions/music`;
console.log("代理地址：" + url);
writeFileSync(STATE_FILE, JSON.stringify({ id: site.id, name: site.name, url }, null, 2));
