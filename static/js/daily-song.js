(() => {
  "use strict";

  const root = document.getElementById("dailySong");
  const btn = document.getElementById("dailySongToggle");
  const audio = document.getElementById("dailySongAudio");
  const icon = document.getElementById("dailySongIcon");
  if (!root || !btn || !audio || !icon) return;

  const title = root.dataset.title || "每日一首歌";

  // 把播放器移到 body 外层，后续无刷新切换只替换 <main>，音频元素不会被销毁。
  if (root.parentElement !== document.body) document.body.appendChild(root);

  function render(playing) {
    root.classList.toggle("is-playing", playing);
    icon.className = playing ? "fas fa-pause" : "fas fa-play";
    btn.setAttribute("aria-pressed", playing ? "true" : "false");
    btn.setAttribute("aria-label", `${playing ? "暂停" : "播放"}每日一首歌：${title}`);
  }

  function showError() {
    root.classList.add("is-error");
    btn.title = "音频加载失败，请检查文件是否存在";
    btn.setAttribute("aria-label", `音频加载失败：${title}`);
    render(false);
  }

  btn.addEventListener("click", async () => {
    if (audio.paused) {
      try {
        await audio.play();
        root.classList.remove("is-error");
        render(true);
      } catch {
        showError();
      }
    } else {
      audio.pause();
      render(false);
    }
  });

  audio.addEventListener("play", () => {
    root.classList.remove("is-error");
    render(true);
  });
  audio.addEventListener("pause", () => render(false));
  audio.addEventListener("ended", () => render(false));
  audio.addEventListener("error", showError);

  render(false);

  // ---------- 无刷新导航：切换页面时保持音频继续播放 ----------

  const PAGE_SCRIPT_PATH = "/js/daily-song.js";
  let navSeq = 0;
  let navAbort = null;

  function pageURL(link) {
    if (!link) return null;
    if (link.target && link.target !== "_self") return null;
    if (link.hasAttribute("download")) return null;
    if (link.relList && link.relList.contains("external")) return null;
    const href = link.getAttribute("href");
    if (!href || href.startsWith("#")) return null;
    if (/^(mailto:|tel:|javascript:|blob:|data:)/i.test(href)) return null;

    let url;
    try {
      url = new URL(link.href, location.href);
    } catch {
      return null;
    }
    if (url.origin !== location.origin) return null;
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    // 同页锚点 / 同页查询交给浏览器原生处理
    if (url.pathname === location.pathname && url.search === location.search) return null;
    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/ui/")) return null;
    // 静态文件（xml / 图片 / 音频等）不接管
    const last = url.pathname.split("/").pop() || "";
    if (last.includes(".")) return null;
    return url;
  }

  function redirectTarget(doc, baseURL) {
    const meta = doc.querySelector('meta[http-equiv="refresh" i]');
    if (!meta) return null;
    const content = meta.getAttribute("content") || "";
    const m = content.match(/url\s*=\s*['"]?([^'";\s]+)/i);
    if (!m) return null;
    try {
      const next = new URL(m[1], baseURL);
      return next.origin === location.origin ? next : null;
    } catch {
      return null;
    }
  }

  async function renderPage(targetURL, mode = "push", depth = 0) {
    const seq = ++navSeq;
    if (navAbort) navAbort.abort();
    navAbort = new AbortController();

    let response;
    try {
      response = await fetch(targetURL, {
        signal: navAbort.signal,
        credentials: "same-origin",
        cache: "no-store",
        headers: { "X-Daily-Song-Nav": "1" },
      });
    } catch (e) {
      if (e && e.name === "AbortError") return;
      if (seq === navSeq) location.href = targetURL;
      return;
    }
    if (seq !== navSeq) return;
    if (!response.ok) {
      location.href = targetURL;
      return;
    }
    const type = response.headers.get("content-type") || "";
    if (!type.includes("text/html")) {
      location.href = targetURL;
      return;
    }

    let html;
    try {
      html = await response.text();
    } catch {
      if (seq === navSeq) location.href = targetURL;
      return;
    }
    if (seq !== navSeq) return;

    const doc = new DOMParser().parseFromString(html, "text/html");
    const redirect = redirectTarget(doc, targetURL);
    if (redirect && depth < 3) {
      return renderPage(redirect.href, mode, depth + 1);
    }

    const newMain = doc.querySelector("main.main") || doc.querySelector("main");
    const currentMain = document.querySelector("main.main") || document.querySelector("main");
    if (!newMain || !currentMain) {
      location.href = targetURL;
      return;
    }

    // 目标页面也带有播放器标记时丢弃，复用现存的播放器与音频元素
    newMain.querySelectorAll("#dailySong, script[src*='/js/daily-song.js']").forEach((el) => el.remove());

    // 首页 wrapper 带 home 类，切页时同步，避免布局样式残留
    const newWrapper = doc.querySelector(".wrapper");
    const currentWrapper = document.querySelector(".wrapper");
    if (newWrapper && currentWrapper) currentWrapper.className = newWrapper.className;

    // 同步导航菜单高亮
    const activeHrefs = new Set(
      Array.from(doc.querySelectorAll(".menu-item.active"))
        .map((a) => a.getAttribute("href"))
        .filter(Boolean)
    );
    document.querySelectorAll(".menu-item").forEach((item) => {
      const href = item.getAttribute("href");
      if (href && href !== "javascript:void(0);") item.classList.toggle("active", activeHrefs.has(href));
    });

    currentMain.innerHTML = newMain.innerHTML;

    // innerHTML 不会执行脚本，这里把新页面主体内的脚本重新插入执行
    currentMain.querySelectorAll("script").forEach((oldScript) => {
      if (oldScript.src && oldScript.src.includes(PAGE_SCRIPT_PATH)) {
        oldScript.remove();
        return;
      }
      const script = document.createElement("script");
      for (const attr of oldScript.attributes) script.setAttribute(attr.name, attr.value);
      script.textContent = oldScript.textContent;
      oldScript.replaceWith(script);
    });

    document.title = doc.title;
    const newDesc = doc.querySelector('meta[name="Description"]');
    const currentDesc = document.querySelector('meta[name="Description"]');
    if (newDesc && currentDesc) currentDesc.setAttribute("content", newDesc.getAttribute("content") || "");

    const finalURL = new URL(targetURL);
    if (mode === "push") history.pushState({ dailySongNav: true }, "", finalURL.href);
    else if (mode === "replace") history.replaceState({ dailySongNav: true }, "", finalURL.href);

    if (finalURL.hash) {
      let id = finalURL.hash.slice(1);
      try {
        id = decodeURIComponent(id);
      } catch {
        /* 保留原始 id */
      }
      const target = document.getElementById(id);
      if (target) target.scrollIntoView();
      else window.scrollTo(0, 0);
    } else {
      window.scrollTo(0, 0);
    }
  }

  document.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button !== 0) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const link = e.target.closest("a[href]");
    if (!link) return;
    const url = pageURL(link);
    if (!url) return;
    e.preventDefault();
    renderPage(url.href, "push");
  });

  window.addEventListener("popstate", () => {
    renderPage(location.href, "none");
  });
})();
