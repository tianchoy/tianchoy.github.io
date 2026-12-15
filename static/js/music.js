// 音乐页：搜索 / 播放 / 下载，全部通过 hugo.toml 里 [params.music].proxy 指定的代理转发。
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  // Hugo 的 jsonify 经 HTML 管道后可能输出成字符串（线上实测），两种形态都兼容。
  let config = window.MUSIC_CONFIG || {};
  if (typeof config === "string") {
    try {
      config = JSON.parse(config);
    } catch {
      config = {};
    }
  }
  const proxy = String(config.proxy || "").replace(/\/+$/, "");
  const GQB = "https://www.gequbao.com";

  const form = $("music-search-form");
  const input = $("music-query");
  const searchBtn = $("music-search-btn");
  const statusEl = $("music-status");
  const resultsEl = $("music-results");
  const player = $("music-player");
  const playBtn = $("music-play-btn");
  const progress = $("music-progress");
  const volume = $("music-volume");
  const timeCurrent = $("music-time-current");
  const timeTotal = $("music-time-total");
  const titleEl = $("music-player-title");
  const artistEl = $("music-player-artist");
  const coverEl = $("music-cover");
  const sourceEl = $("music-source");
  const downloadBtn = $("music-download");
  const closeBtn = $("music-close");
  const lyricsBox = $("music-lyrics");
  const lyricsText = $("music-lyrics-text");
  const embedBox = $("music-embed");
  const iframe = $("music-iframe");
  const embedClose = $("music-embed-close");
  const embedOpen = $("music-embed-open");
  const embedOpenBig = $("music-embed-open-big");
  const embedTry = $("music-embed-try");
  const embedFallback = $("music-embed-fallback");

  const audio = new Audio();
  audio.preload = "metadata";
  audio.volume = 0.8;

  const state = {
    songs: [], current: null, detail: null, playUrl: "", usedProxyFile: false, token: 0,
    // 代理不可用时自动切到嵌入模式：搜索用歌曲宝开放的 /api/*，播放下载走站内 iframe。
    mode: "proxy",
  };

  function setStatus(text, isError = false) {
    statusEl.textContent = text;
    statusEl.classList.toggle("is-error", !!isError);
  }

  function formatTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return "0:00";
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  async function api(action, params = {}, options = {}) {
    if (!proxy) throw new Error("音乐代理未配置，请在 hugo.toml 的 [params.music].proxy 填写代理地址");
    const url = new URL(proxy, window.location.origin);
    url.searchParams.set("action", action);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, v);
    }
    const res = await fetch(url.href, {
      method: options.method || "GET",
      headers: options.body ? { "Content-Type": "application/json" } : {},
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(options.timeout || 45000),
      cache: "no-store",
    });
    if (!res.ok) {
      let payload = null;
      try {
        payload = await res.json();
      } catch {
        /* 非 JSON 错误页 */
      }
      throw new Error(payload?.msg || `代理返回 HTTP ${res.status}`);
    }
    return res.json();
  }

  function renderResults(songs, keyword, partial) {
    state.songs = songs || [];
    resultsEl.replaceChildren();
    if (!state.songs.length) {
      setStatus("没有找到相关歌曲，换个关键词试试。", true);
      return;
    }
    const frag = document.createDocumentFragment();
    state.songs.forEach((song, i) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "music-row";
      row.dataset.id = song.id;
      if (state.current && String(state.current.id) === String(song.id)) row.classList.add("is-current");
      row.innerHTML =
        `<span class="music-row-index">${String(i + 1).padStart(2, "0")}</span>` +
        `<span class="music-row-main"><span class="music-row-title"></span><span class="music-row-artist"></span></span>` +
        `<i class="fas fa-play-circle music-row-icon" aria-hidden="true"></i>`;
      row.querySelector(".music-row-title").textContent = song.title || "未命名歌曲";
      row.querySelector(".music-row-artist").textContent = song.artist || "歌手未知";
      row.addEventListener("click", () => playSong(song));
      frag.appendChild(row);
    });
    resultsEl.appendChild(frag);
    setStatus(`「${keyword}」找到 ${state.songs.length} 首歌曲${partial ? "（联想结果）" : ""}，点击即可播放。`);
  }

  async function postGQB(path, fields, timeout = 20000) {
    // 用 FormData（multipart/form-data）触发 CORS 安全请求，避免 OPTIONS 预检：
    // 歌曲宝的 OPTIONS 响应没有 Access-Control-Allow-Origin，预检必失败。
    const body = new FormData();
    for (const [k, v] of Object.entries(fields)) body.append(k, String(v));
    const res = await fetch(GQB + path, {
      method: "POST",
      body,
      signal: AbortSignal.timeout(timeout),
    });
    if (!res.ok) throw new Error(`歌曲宝返回 HTTP ${res.status}`);
    return res.json();
  }

  function showEmbed(url, tip) {
    state.mode = "embed";
    // 歌曲宝在挑战页会返回 X-Frame-Options: sameorigin，内嵌会失败。
    // 默认只显示「新标签打开」兜底；用户愿意时再尝试内嵌。
    iframe.removeAttribute("src");
    iframe.hidden = true;
    embedFallback.hidden = false;
    embedOpen.href = url;
    embedOpenBig.href = url;
    embedBox.hidden = false;
    embedBox.scrollIntoView({ behavior: "smooth", block: "nearest" });
    if (tip) setStatus(tip);
  }

  // 无后端兜底：歌曲宝 /api/* 开放 CORS，可直接取到歌曲 id；播放/下载交给站内 iframe。
  async function searchEmbed(keyword, token) {
    const [pre, guess, route] = await Promise.allSettled([
      postGQB("/api/pre-s", { keyword }),
      postGQB("/api/guess-musics", { keyword }),
      postGQB("/api/s", { keyword }),
    ]);
    if (token !== state.token) return;

    const songs = [];
    const seen = new Set();
    const add = (id, title, artist) => {
      const key = String(id || "");
      if (!key || seen.has(key)) return;
      seen.add(key);
      songs.push({ id: key, title: title || "未命名歌曲", artist: artist || "", url: `${GQB}/music/${key}` });
    };
    if (guess.status === "fulfilled" && guess.value?.code === 1) {
      for (const item of guess.value.data || []) add(item.business_key || item.id, item.title, item.author);
    }
    if (pre.status === "fulfilled" && pre.value?.code === 1) {
      for (const item of pre.value.data?.data?.["1"] || []) {
        const [title, artist] = String(item.keyword || "").split(" - ");
        add(item.business_key || item.id, title, artist || "");
      }
    }
    renderResults(songs, keyword, true);
    // 即使联想接口全部失败，也直接内嵌歌曲宝的搜索结果页：
    // 这个页面是普通导航，不受 fetch 的 CORS 限制，用户可直接在其中播放/下载。
    const path = route.status === "fulfilled" && route.value?.code === 1 ? route.value?.data?.u : "";
    const url = path ? GQB + path : `${GQB}/s/${encodeURIComponent(keyword)}`;
    showEmbed(
      url,
      songs.length
        ? "代理不可用，已切换为嵌入模式：点击左侧歌曲，在下方歌曲宝面板里播放/下载。"
        : "已打开歌曲宝搜索面板，请在下方页面中直接选择歌曲播放/下载。",
    );
  }

  async function search(keyword) {
    const kw = String(keyword || "").trim();
    if (!kw) return;
    const token = ++state.token;
    setStatus("正在搜索…");
    searchBtn.disabled = true;
    try {
      if (state.mode === "embed") {
        await searchEmbed(kw, token);
      } else {
        const data = await api("search", { keyword: kw });
        if (token !== state.token) return;
        if (data.code !== 1) throw new Error(data.msg || "搜索失败");
        renderResults(data.data.songs, data.data.keyword || kw, data.data.partial);
      }
      input.value = kw;
    } catch (e) {
      if (token !== state.token) return;
      // 代理不可用（403/500/未配置）时自动降级到歌曲宝嵌入模式。
      try {
        await searchEmbed(kw, token);
        input.value = kw;
      } catch (inner) {
        setStatus(inner?.message || e?.message || "搜索失败，请稍后重试", true);
      }
    } finally {
      if (token === state.token) searchBtn.disabled = false;
    }
  }

  function markCurrent(song) {
    resultsEl.querySelectorAll(".music-row").forEach((row) => {
      row.classList.toggle("is-current", !!song && String(row.dataset.id) === String(song.id));
    });
  }

  function applyDetail(detail) {
    if (!detail) return;
    titleEl.textContent = detail.title || "未命名歌曲";
    artistEl.textContent = detail.artist || "歌手未知";
    sourceEl.href = `https://www.gequbao.com/music/${detail.id}`;
    if (detail.cover) {
      coverEl.style.backgroundImage = `url("${proxy}?action=image&url=${encodeURIComponent(detail.cover)}")`;
      coverEl.textContent = "";
    } else {
      coverEl.style.backgroundImage = "";
      coverEl.innerHTML = '<i class="fas fa-music" aria-hidden="true"></i>';
    }
    if (detail.lrc) {
      lyricsText.textContent = detail.lrc;
      lyricsBox.hidden = false;
    } else {
      lyricsText.textContent = "";
      lyricsBox.hidden = true;
    }
    if (detail.type === 1) setStatus("这首歌只能试听 30 秒，下载可获取完整版。");
    if (detail.errorMsg) setStatus(detail.errorMsg, true);
  }

  async function resolvePlayUrl() {
    const detail = state.detail;
    if (!detail?.playId) throw new Error("歌曲信息不完整，请重新点击歌曲");
    const data = await api("play", {}, { method: "POST", body: { id: detail.playId, purpose: "play" } });
    if (data.code !== 1 || !data.data?.url) throw new Error(data.msg || "获取播放链接失败");
    return data.data.url;
  }

  async function playSong(song) {
    const token = ++state.token;
    state.current = song;
    state.detail = null;
    state.playUrl = "";
    state.usedProxyFile = false;
    markCurrent(song);
    if (state.mode === "embed") {
      showEmbed(
        `${GQB}/music/${encodeURIComponent(song.id)}`,
        `已载入《${song.title}》，请在下方歌曲宝面板中点击播放或下载。`,
      );
      return;
    }
    player.hidden = false;
    titleEl.textContent = song.title || "未命名歌曲";
    artistEl.textContent = song.artist || "歌手未知";
    coverEl.style.backgroundImage = "";
    coverEl.innerHTML = '<i class="fas fa-music" aria-hidden="true"></i>';
    lyricsBox.hidden = true;
    audio.pause();
    audio.removeAttribute("src");
    setPlayIcon(false);
    setStatus("正在解析歌曲，请稍候…");

    try {
      const detailRes = await api("detail", { id: song.id });
      if (token !== state.token) return;
      if (detailRes.code !== 1) throw new Error(detailRes.msg || "解析歌曲失败");
      state.detail = detailRes.data;
      applyDetail(state.detail);

      const url = await resolvePlayUrl();
      if (token !== state.token) return;
      state.playUrl = url;
      audio.src = url;
      audio.load();
      try {
        await audio.play();
        setStatus(`正在播放：${song.title}${song.artist ? " - " + song.artist : ""}`);
      } catch {
        setStatus("已就绪，点击播放按钮开始。");
      }
    } catch (e) {
      if (token !== state.token) return;
      if (state.mode !== "embed") {
        showEmbed(
          `${GQB}/music/${encodeURIComponent(song.id)}`,
          "代理播放失败，已切换为嵌入模式：请在下方歌曲宝面板中播放/下载。",
        );
        return;
      }
      setStatus(e?.message || "播放失败，请稍后重试", true);
    }
  }

  function setPlayIcon(playing) {
    playBtn.innerHTML = playing ? '<i class="fas fa-pause"></i>' : '<i class="fas fa-play"></i>';
    playBtn.setAttribute("aria-label", playing ? "暂停" : "播放");
  }

  async function togglePlay() {
    if (!audio.src) {
      if (state.current) await playSong(state.current);
      return;
    }
    if (audio.paused) {
      try {
        await audio.play();
      } catch (e) {
        setStatus("浏览器拦截了播放，请再点一次。", true);
      }
    } else {
      audio.pause();
    }
  }

  async function ensurePlayUrl() {
    if (state.detail && String(state.detail.id) === String(state.current?.id) && state.detail.playId) return state.detail;
    if (state.current) {
      const res = await api("detail", { id: state.current.id });
      if (res.code !== 1) throw new Error(res.msg || "解析歌曲失败");
      state.detail = res.data;
      applyDetail(res.data);
    }
    return state.detail;
  }

  async function download() {
    if (!state.current) return;
    if (state.mode === "embed") {
      showEmbed(
        `${GQB}/music/${encodeURIComponent(state.current.id)}`,
        "请在下方歌曲宝面板中点击「下载歌曲」。",
      );
      return;
    }
    const original = downloadBtn.innerHTML;
    downloadBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';
    downloadBtn.disabled = true;
    try {
      await ensurePlayUrl();
      const data = await api("play", {}, { method: "POST", body: { id: state.detail.playId, purpose: "download" } });
      if (data.code !== 1 || !data.data?.url) throw new Error(data.msg || "获取下载地址失败");
      const fileUrl = `${proxy}?action=file&url=${encodeURIComponent(data.data.url)}`;
      const name = `${state.detail.title || state.current.title}${state.detail.artist || state.current.artist ? " - " + (state.detail.artist || state.current.artist) : ""}`;
      setStatus("正在准备下载…");
      try {
        const res = await fetch(fileUrl, { signal: AbortSignal.timeout(60000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        const objectUrl = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = objectUrl;
        a.download = `${name.replace(/[\\/:*?"<>|]/g, "_")}.mp3`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 30000);
        setStatus(`已开始下载：${name}`);
      } catch {
        const a = document.createElement("a");
        a.href = fileUrl;
        a.target = "_blank";
        a.rel = "noopener";
        document.body.appendChild(a);
        a.click();
        a.remove();
        setStatus("已在新标签页打开下载地址，可在浏览器中保存。");
      }
    } catch (e) {
      setStatus(e?.message || "下载失败，请稍后重试", true);
    } finally {
      downloadBtn.innerHTML = original;
      downloadBtn.disabled = false;
    }
  }

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    search(input.value);
  });

  $("music-quick").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-q]");
    if (!btn) return;
    input.value = btn.dataset.q;
    search(btn.dataset.q);
  });

  playBtn.addEventListener("click", togglePlay);
  downloadBtn.addEventListener("click", download);
  embedClose.addEventListener("click", () => {
    embedBox.hidden = true;
    iframe.hidden = true;
    iframe.removeAttribute("src");
  });
  embedTry.addEventListener("click", () => {
    const url = embedOpen.href;
    embedFallback.hidden = true;
    iframe.hidden = false;
    iframe.src = url;
  });
  closeBtn.addEventListener("click", () => {
    audio.pause();
    audio.removeAttribute("src");
    player.hidden = true;
    lyricsBox.hidden = true;
    state.current = null;
    state.detail = null;
    markCurrent(null);
    setStatus("播放器已关闭。");
  });

  progress.addEventListener("input", () => {
    if (!Number.isFinite(audio.duration)) return;
    audio.currentTime = (Number(progress.value) / 100) * audio.duration;
  });
  volume.addEventListener("input", () => {
    audio.volume = Number(volume.value);
  });

  audio.addEventListener("play", () => setPlayIcon(true));
  audio.addEventListener("pause", () => setPlayIcon(false));
  audio.addEventListener("ended", () => setPlayIcon(false));
  audio.addEventListener("loadedmetadata", () => {
    timeTotal.textContent = formatTime(audio.duration);
  });
  audio.addEventListener("timeupdate", () => {
    timeCurrent.textContent = formatTime(audio.currentTime);
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      progress.value = String((audio.currentTime / audio.duration) * 100);
    }
  });
  audio.addEventListener("error", async () => {
    if (!state.playUrl || state.usedProxyFile || !proxy) return;
    state.usedProxyFile = true;
    audio.src = `${proxy}?action=file&url=${encodeURIComponent(state.playUrl)}`;
    audio.load();
    try {
      await audio.play();
    } catch {
      setStatus("链接加载失败，点下载可保存到本地。", true);
    }
  });
})();
