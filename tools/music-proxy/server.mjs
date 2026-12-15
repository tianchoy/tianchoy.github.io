// 独立 Node 代理服务：可在家里常开的电脑/NAS 上运行。
// 用途：让代理的出口 IP 是住宅宽带，避免歌曲宝 Cloudflare 拦截数据中心 IP。
// 用法：PORT=8787 node tools/music-proxy/server.mjs
// 再用 Cloudflare Tunnel 暴露：cloudflared tunnel --url http://localhost:8787

import http from "node:http";
import handler from "./netlify/functions/music.mjs";

const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || "127.0.0.1";

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);

  try {
    const request = new Request(url, {
      method: req.method,
      headers: req.headers,
      body: body.length && !["GET", "HEAD"].includes(req.method) ? body : undefined,
    });
    const out = await handler(request);
    const headers = {};
    out.headers.forEach((value, key) => {
      headers[key] = value;
    });
    res.writeHead(out.status, headers);
    res.end(Buffer.from(await out.arrayBuffer()));
  } catch (e) {
    res.writeHead(500, { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" });
    res.end(JSON.stringify({ code: 0, msg: e?.message || "代理服务异常" }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`音乐代理已启动：http://${HOST}:${PORT}/?action=health`);
});
