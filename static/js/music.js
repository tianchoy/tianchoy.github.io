// 音乐页：使用 iTunes Search API（开放 CORS）做站内搜索与 30 秒试听。
// 说明：iTunes 只提供 30 秒预览片段，完整版请通过页面里的 Apple Music 链接收听；
// 歌词来自 lrclib（开放 CORS），失败时不影响播放。
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const ITUNES = "https://itunes.apple.com/search";
  const LRC_API = "https://lrclib.net/api/get";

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

  const audio = new Audio();
  audio.preload = "metadata";
  audio.volume = 0.8;

  const state = { songs: [], current: null, token: 0 };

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

  function setPlayIcon(playing) {
    playBtn.innerHTML = playing ? '<i class="fas fa-pause"></i>' : '<i class="fas fa-play"></i>';
    playBtn.setAttribute("aria-label", playing ? "暂停" : "播放");
  }

  async function fetchJSON(url, timeout = 20000) {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeout), cache: "no-store" });
    if (!res.ok) throw new Error(`接口返回 HTTP ${res.status}`);
    return res.json();
  }

  function mapSong(item) {
    if (!item?.previewUrl) return null;
    return {
      id: String(item.trackId),
      title: item.trackName || "未命名歌曲",
      artist: item.artistName || "歌手未知",
      cover: String(item.artworkUrl100 || "").replace("100x100bb", "600x600bb"),
      preview: item.previewUrl,
      album: item.collectionName || "",
      duration: Math.round((Number(item.trackTimeMillis) || 0) / 1000),
      source: item.trackViewUrl || "https://music.apple.com/",
    };
  }

  function renderResults(songs, keyword) {
    state.songs = songs;
    resultsEl.replaceChildren();
    if (!songs.length) {
      setStatus(`没有找到「${keyword}」的试听版本，换个关键词试试。`, true);
      return;
    }
    const frag = document.createDocumentFragment();
    songs.forEach((song, i) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "music-row";
      row.dataset.id = song.id;
      if (state.current && state.current.id === song.id) row.classList.add("is-current");
      row.innerHTML =
        `<span class="music-row-index">${String(i + 1).padStart(2, "0")}</span>` +
        `<span class="music-row-main"><span class="music-row-title"></span><span class="music-row-artist"></span></span>` +
        `<i class="fas fa-play-circle music-row-icon" aria-hidden="true"></i>`;
      row.querySelector(".music-row-title").textContent = song.title;
      row.querySelector(".music-row-artist").textContent = song.artist;
      row.addEventListener("click", () => playSong(song));
      frag.appendChild(row);
    });
    resultsEl.appendChild(frag);
    setStatus(`「${keyword}」找到 ${songs.length} 首可试听歌曲，点击即可播放 30 秒预览。`);
  }

  async function search(keyword) {
    const kw = String(keyword || "").trim();
    if (!kw) return;
    const token = ++state.token;
    setStatus("正在搜索…");
    searchBtn.disabled = true;
    try {
      const url = `${ITUNES}?term=${encodeURIComponent(kw)}&country=hk&media=music&entity=song&limit=30`;
      const data = await fetchJSON(url);
      if (token !== state.token) return;
      const songs = (data.results || []).map(mapSong).filter(Boolean);
      renderResults(songs, kw);
      input.value = kw;
    } catch (e) {
      if (token === state.token) setStatus(e?.message || "搜索失败，请稍后重试", true);
    } finally {
      if (token === state.token) searchBtn.disabled = false;
    }
  }

  function lyricUrl(song, precise) {
    const params = new URLSearchParams({
      track_name: song.title,
      artist_name: song.artist,
    });
    if (precise && song.album) params.set("album_name", song.album);
    if (precise && song.duration >= 1 && song.duration <= 3600) {
      params.set("duration", String(song.duration));
    }
    return `${LRC_API}?${params}`;
  }

  async function loadLyrics(song, token) {
    lyricsBox.hidden = true;
    lyricsText.textContent = "";
    // 先用专辑 + 时长精确匹配；失败再退回歌名 + 歌手。歌词失败不影响播放。
    for (const precise of [true, false]) {
      try {
        const data = await fetchJSON(lyricUrl(song, precise), 9000);
        if (token !== state.token) return;
        const lrc = data?.syncedLyrics || data?.plainLyrics || "";
        if (!lrc) return;
        lyricsText.textContent = lrc;
        lyricsBox.hidden = false;
        return;
      } catch {
        // 继续尝试较弱匹配。
      }
    }
  }

  async function playSong(song) {
    const token = ++state.token;
    state.current = song;
    resultsEl.querySelectorAll(".music-row").forEach((row) => {
      row.classList.toggle("is-current", row.dataset.id === song.id);
    });
    player.hidden = false;
    titleEl.textContent = song.title;
    artistEl.textContent = song.artist;
    sourceEl.href = song.source;
    coverEl.innerHTML = "";
    coverEl.style.backgroundImage = song.cover ? `url("${song.cover}")` : "";
    if (!song.cover) coverEl.innerHTML = '<i class="fas fa-music" aria-hidden="true"></i>';
    lyricsBox.hidden = true;
    audio.pause();
    audio.src = song.preview;
    audio.load();
    setPlayIcon(false);
    setStatus(`正在加载《${song.title}》的 30 秒试听…`);
    try {
      await audio.play();
      setStatus(`正在试听：${song.title} - ${song.artist}（30 秒预览）`);
    } catch {
      setStatus("已就绪，点击播放按钮开始试听。");
    }
    loadLyrics(song, token);
  }

  async function download() {
    const song = state.current;
    if (!song) return;
    const original = downloadBtn.innerHTML;
    downloadBtn.innerHTML = '<i class="fas fa-spinner fa-spin"></i>';
    downloadBtn.disabled = true;
    setStatus("正在下载 30 秒试听片段…");
    try {
      const res = await fetch(song.preview, { signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objectUrl;
      a.download = `${song.title} - ${song.artist} (试听).m4a`.replace(/[\\/:*?"<>|]/g, "_");
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 30000);
      setStatus("已下载试听片段。完整版请点播放器右侧的 Apple Music 链接。");
    } catch (e) {
      setStatus(e?.message || "下载失败，可点 Apple Music 链接收听完整版。", true);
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

  playBtn.addEventListener("click", async () => {
    if (!audio.src) {
      if (state.current) await playSong(state.current);
      return;
    }
    if (audio.paused) {
      try {
        await audio.play();
      } catch {
        setStatus("浏览器拦截了播放，请再点一次。", true);
      }
    } else {
      audio.pause();
    }
  });

  downloadBtn.addEventListener("click", download);
  closeBtn.addEventListener("click", () => {
    audio.pause();
    audio.removeAttribute("src");
    player.hidden = true;
    lyricsBox.hidden = true;
    state.current = null;
    resultsEl.querySelectorAll(".music-row").forEach((row) => row.classList.remove("is-current"));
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
})();
