// 首页左栏「一句话」：读取 lovelive.tools 的随机一句，支持喜欢 / 不喜欢。
// 上游接口只对 lovelive.tools 开放 CORS，所以请求走 Netlify Function 代理。
(() => {
  const root = document.getElementById('sweetNothing');
  if (!root) return;

  const proxy = root.dataset.proxy;
  const textEl = root.querySelector('#sweetNothingText');
  const refreshBtn = root.querySelector('#sweetNothingRefresh');
  const buttons = Array.from(root.querySelectorAll('.quote-vote'));
  const STORE_KEY = 'sweetNothing.voteList';

  let current = null;
  let loading = false;
  let voting = false;
  let error = '';

  function votedIds() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      const list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  function saveVoted(id) {
    const list = votedIds();
    if (!list.includes(id)) list.push(id);
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(list));
    } catch {
      // 隐私模式下 localStorage 可能不可用，忽略即可
    }
  }

  function render() {
    if (!current) return;
    textEl.textContent = error || current.content || '';
    const voted = votedIds().includes(current.id);
    buttons.forEach((btn) => {
      const like = btn.dataset.vote === '1';
      btn.querySelector('.quote-count').textContent =
        String(like ? current.likeCount : current.dislikeCount);
      btn.disabled = loading || voting || voted;
      btn.classList.toggle('is-voted', voted && (like ? current.myVote === 1 : current.myVote === 0));
    });
  }

  async function load() {
    if (loading) return;
    loading = true;
    error = '';
    refreshBtn.disabled = true;
    buttons.forEach((btn) => { btn.disabled = true; });
    textEl.textContent = '正在读一句话…';
    try {
      const res = await fetch(proxy, { cache: 'no-store' });
      const data = await res.json();
      if (data.code !== 200 || !data.returnObj) throw new Error('bad response');
      current = { ...data.returnObj, myVote: null };
    } catch {
      error = '一句话暂时没能读到';
      textEl.textContent = error;
    } finally {
      loading = false;
      refreshBtn.disabled = false;
      render();
    }
  }

  async function vote(value) {
    if (!current || voting || votedIds().includes(current.id)) return;
    voting = true;
    error = '';
    render();
    try {
      const url = `${proxy}?id=${encodeURIComponent(current.id)}&vote=${value}`;
      const res = await fetch(url, { method: 'PUT' });
      const data = await res.json();
      if (data.code !== 200) throw new Error('vote failed');
      if (value === 1) current.likeCount += 1;
      else current.dislikeCount += 1;
      current.myVote = value;
      saveVoted(current.id);
    } catch {
      error = '投票失败，稍后再试试';
    } finally {
      voting = false;
      render();
    }
  }

  buttons.forEach((btn) => {
    btn.addEventListener('click', () => vote(Number(btn.dataset.vote)));
  });
  refreshBtn.addEventListener('click', load);

  load();
})();
