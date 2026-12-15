(() => {
  "use strict";

  const root = document.getElementById("dailySong");
  const btn = document.getElementById("dailySongToggle");
  const audio = document.getElementById("dailySongAudio");
  const icon = document.getElementById("dailySongIcon");
  if (!root || !btn || !audio || !icon) return;

  const title = root.dataset.title || "每日一首歌";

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
})();
