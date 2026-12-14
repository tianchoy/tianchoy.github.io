// Cloudflare Worker 入口：复用 Netlify Function 的同一套 Fetch 风格逻辑。
import handler from "./netlify/functions/music.mjs";

export default {
  fetch(request) {
    return handler(request);
  },
};
