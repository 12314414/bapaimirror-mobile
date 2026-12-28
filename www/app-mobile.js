/* ================= 八拍镜 · 手机端交互 v2 ================= */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const content = $('#content');
const overlay = $('#overlay');
const toastWrap = $('#toastWrap');

const state = {
  view: 'library', videos: [], current: null, beats: [], beatIdx: 0,
  coverCache: {}, urlCache: {},
  filter: 'all', tag: '', sort: 'new',
  hardOnly: false, mirror: true, loopBeat: false, followMode: true, speed: 1,
  metro: { timer: null, running: false, step: 0, bpm: 120, taps: [] },
  practice: { timer: null, running: false, elapsed: 0, startedAt: 0 },
  theme: 'dark', searchTimer: null, autoSaveTimer: null, remindChecked: '',
  faultResults: {}, faultRunning: false
};

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtDur(sec) { sec = Number(sec) || 0; return `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`; }
function fmtTime(iso) { return iso ? String(iso).replace('T', ' ').slice(0, 16) : ''; }
function fmtClock(sec) { const s = Math.max(0, Math.floor(sec)); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; }
function toast(msg, type = '') {
  const t = document.createElement('div');
  t.className = 'toast ' + type;
  t.innerHTML = `${type === 'ok' ? I.check(15) : type === 'err' ? I.warning(15) : I.sparkle(15)}<span>${esc(msg)}</span>`;
  toastWrap.appendChild(t);
  setTimeout(() => t.remove(), 3200);
}
function syncBack() {
  const can = overlay.classList.contains('show') || !$('#searchDrawer').hidden || state.view !== 'library';
  window.BapaimirrorBridge?.setCanGoBack?.(can);
}
function closeSheet() { overlay.classList.remove('show'); overlay.innerHTML = ''; syncBack(); }
function openSheet(html) {
  overlay.innerHTML = `<div class="sheet"><div class="sheet-handle"></div>${html}</div>`;
  overlay.classList.add('show');
  syncBack();
}
// 统一异常反馈：发生了什么 → 系统怎么处理 → 接下来能做什么
function faultNotice(title, cause, handled, next, retryFn) {
  openSheet(`<div class="fn-head"><span class="fn-ico">${I.warning(22)}</span><h3>${esc(title)}</h3></div>
    <div class="fn-row"><span class="fn-label">原因</span><p>${esc(cause)}</p></div>
    <div class="fn-row"><span class="fn-label ok">处理</span><p>${esc(handled)}</p></div>
    <div class="fn-row"><span class="fn-label">建议</span><p>${esc(next)}</p></div>
    <div class="sheet-actions"><button class="btn" id="fnClose">知道了</button>
      ${retryFn ? `<button class="btn btn-primary" id="fnRetry">${I.refresh(15)} 再试一次</button>` : ''}</div>`);
  $('#fnClose').onclick = closeSheet;
  if (retryFn) $('#fnRetry').onclick = () => { closeSheet(); retryFn(); };
}
function confirmSheet(title, text, okLabel, onOk, danger = false) {
  openSheet(`<h3>${danger ? I.warning(18) : I.check(18)} ${esc(title)}</h3>
    <div class="sheet-sub">${esc(text)}</div>
    <div class="sheet-actions">
      <button class="btn" id="cfCancel">取消</button>
      <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" id="cfOk">${esc(okLabel || '确定')}</button>
    </div>`);
  $('#cfCancel').onclick = closeSheet;
  $('#cfOk').onclick = async () => { closeSheet(); await onOk(); };
}
async function coverUrl(path) {
  if (!path) return null;
  if (state.coverCache[path]) return state.coverCache[path];
  const b64 = await window.api.beatImage(path);
  if (!b64) return null;
  const url = 'data:image/jpeg;base64,' + b64;
  state.coverCache[path] = url;
  return url;
}
async function videoUrl(id) {
  if (state.urlCache[id]) return state.urlCache[id];
  const url = await window.api.videoUrl(id);
  state.urlCache[id] = url;
  return url;
}
function applyTheme(name) {
  state.theme = name;
  document.documentElement.setAttribute('data-theme', name === 'light' ? 'light' : 'dark');
  document.querySelector('meta[name=theme-color]').content = name === 'light' ? '#f7f4f1' : '#0b0a10';
}

function initChrome() {
  $('#brandMark').innerHTML = I.wave(19);
  $('#btnBack').innerHTML = I.back(19);
  $('#searchIco').innerHTML = I.search(15);
  $('#searchIco2').innerHTML = I.search(15);
  $('#btnSearchClose').innerHTML = I.close(15);
  $('#fabIco').innerHTML = I.plus(22);
  $$('.dock-ico[data-ico]').forEach(el => { el.innerHTML = I[el.dataset.ico] ? I[el.dataset.ico](20) : ''; });
  const cfg = window.api.getConfig();
  applyTheme(cfg.theme === 'light' ? 'light' : 'dark');
  state.mirror = cfg.mirror_default !== '0';
  state.speed = Number(cfg.default_speed) || 1;
  state.metro.bpm = Number(cfg.default_bpm) || 120;
}

const TITLES = { library: '舞曲库', detail: '练习室', spark: '续火花', stats: '练习记录', me: '我的', fault: '容错演示' };
const SUBS = { library: 'DANCE LIBRARY', detail: 'PRACTICE STUDIO', spark: 'DAILY SPARK', stats: 'PRACTICE LOG', me: 'PROFILE', fault: 'FAULT TOLERANCE' };
function setTab(view) {
  state.view = view;
  $$('.dock-item').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  $('#viewTitle').textContent = TITLES[view] || '';
  $('#viewSub').textContent = SUBS[view] || '';
  $('#btnBack').hidden = view !== 'detail';
  $('#fabImport').hidden = view !== 'library';
  $('#searchDrawer').hidden = true;
  syncBack();
}
async function switchView(view, opts = {}) {
  if (state.view === 'detail' && view !== 'detail') stopStudio();
  setTab(view);
  content.scrollTop = 0;
  if (view === 'library') await renderLibrary();
  else if (view === 'detail') await renderDetail(opts.reset);
  else if (view === 'spark') await renderSpark();
  else if (view === 'stats') await renderStats();
  else if (view === 'me') await renderMe();
  else if (view === 'fault') await renderFault();
}
function stopStudio() {
  const p = $('#playerVideo');
  if (p && !p.paused) p.pause();
  stopMetro(false);
  stopPractice();
}
function stopPractice() {
  if (state.practice.timer) clearInterval(state.practice.timer);
  state.practice.timer = null;
  if (state.practice.running) state.practice.elapsed = (Date.now() - state.practice.startedAt) / 1000;
  state.practice.running = false;
  syncTransportUI();
}

// ---------- 搜索 ----------
async function runSearch(q) {
  const box = $('#searchResults');
  q = (q || '').trim();
  if (!q) { box.innerHTML = ''; return; }
  const rows = await window.api.search(q);
  if (!rows.length) { box.innerHTML = `<div class="sr-empty">没找到「${esc(q)}」相关的内容</div>`; return; }
  box.innerHTML = `<div class="sr-head">找到 ${rows.length} 条结果</div>` + rows.slice(0, 30).map((r, i) => `
    <button class="sr-item" data-i="${i}">
      <span class="sr-tag">${esc(r.field)}</span>
      <span class="sr-body"><span class="sr-text">${esc(r.text)}</span>
        <span class="sr-sub">${esc(r.video_title)}${r.practiced_at ? ' · ' + fmtTime(r.practiced_at) : ''}</span></span>
      ${r.beat_index ? `<span class="sr-beat">第 ${r.beat_index} 拍</span>` : ''}
    </button>`).join('');
  $$('.sr-item', box).forEach(btn => btn.onclick = async () => {
    const r = rows[Number(btn.dataset.i)];
    $('#searchDrawer').hidden = true;
    $('#globalSearch').value = '';
    await openDetail(r.video_id, false);
    if (r.beat_index) {
      const idx = state.beats.findIndex(x => x.beat_index === r.beat_index);
      if (idx >= 0) { state.beatIdx = idx; updateBeatUI(true); }
    }
  });
}

// ---------- 舞曲库 ----------
function greetText() {
  const h = new Date().getHours();
  return h < 11 ? '早上好，妞妞' : h < 18 ? '下午好，妞妞' : '晚上好，妞妞';
}
function posterGrad(id) {
  const hues = [14, 274, 198, 336, 38, 162];
  const a = hues[id % hues.length], b = (a + 38) % 360;
  return `linear-gradient(145deg, hsl(${a} 62% 42%), hsl(${b} 55% 22%))`;
}
async function renderLibrary() {
  state.videos = await window.api.listVideos();
  const s = window.api.summary();
  const sp = window.api.spark();
  const allTags = window.api.allTags();
  if (!state.videos.length) {
    content.innerHTML = `
      <div class="greet stagger"><div><div class="greet-title">${greetText()}</div>
        <div class="greet-sub">把舞台装进口袋，随时开练</div></div></div>
      <div class="hero-card stagger" style="min-height:210px;background:linear-gradient(135deg,#ff6b4a,#b3498a)">
        <div class="hero-noise"></div><div class="hero-scrim"></div>
        <div class="hero-inner"><span class="hero-kicker">${I.sparkle(12)} 你的翻跳练习室</span>
          <div class="hero-title">从一支直拍开始</div>
          <div class="hero-sub">导入视频 → 自动拆成八拍动作卡 → 镜像慢放、逐拍跟练</div>
          <button class="hero-go" id="emptyImport">${I.plus(14)} 导入第一段视频</button>
        </div>
      </div>
      <div class="empty"><div class="empty-art">${I.music(38)}</div>
        <div class="empty-title">舞曲库还空着</div>
        <div class="empty-sub">选一段爱豆的舞台直拍，拆拍后就能一拍一拍慢慢磨，不用反复拖进度条</div>
        <button class="btn btn-primary" id="emptyImport2">${I.plus(16)} 导入视频</button>
      </div>`;
    $('#emptyImport').onclick = doImport;
    $('#emptyImport2').onclick = doImport;
    return;
  }
  const sessions = window.api.listSessions(null);
  const featured = state.videos.find(v => v.id === sessions[0]?.video_id) ||
    state.videos.find(v => v.status === 'ready') || state.videos[0];
  const fCover = featured.cover_path ? await coverUrl(featured.cover_path) : null;
  const fPct = featured.beat_count ? Math.round((featured.mastered_count || 0) / featured.beat_count * 100) : 0;

  const filters = [
    ['all', '全部'], ['ready', '已拆拍'], ['new', '待拆拍'], ['hard', '有难点']
  ];
  const chipsHtml = filters.map(([k, label]) =>
    `<button class="chip ${state.filter === k ? 'active' : ''}" data-filter="${k}">${label}</button>`).join('') +
    allTags.map(t => `<button class="chip ${state.tag === t ? 'on' : ''}" data-tag="${esc(t)}"># ${esc(t)}</button>`).join('');

  let list = state.videos.filter(v => {
    if (state.filter === 'ready' && v.status !== 'ready') return false;
    if (state.filter === 'new' && v.status === 'ready') return false;
    if (state.filter === 'hard' && !(v.hard_count > 0)) return false;
    if (state.tag && !String(v.tags || '').split(/[,，\s]+/).includes(state.tag)) return false;
    return true;
  });
  if (state.sort === 'practice') list.sort((a, b) => (b.total_rounds || 0) - (a.total_rounds || 0));
  else if (state.sort === 'name') list.sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'));
  else if (state.sort === 'beats') list.sort((a, b) => (b.beat_count || 0) - (a.beat_count || 0));

  const cards = list.map((v, idx) => {
    const tagList = String(v.tags || '').split(/[,，\s]+/).filter(Boolean).slice(0, 2);
    const badge = v.status === 'ready' ? '已拆拍' : v.status === 'failed' ? '拆拍异常' : '待拆拍';
    const badgeCls = v.status === 'ready' ? 'ready' : v.status === 'failed' ? 'err' : 'new';
    const pct = v.beat_count ? Math.round((v.mastered_count || 0) / v.beat_count * 100) : 0;
    return `<div class="poster ${v.status === 'ready' ? 'ready' : ''}" data-id="${v.id}" style="background:${posterGrad(v.id)};animation-delay:${Math.min(idx, 8) * 30}ms">
      <div class="poster-art">${I.wave(56)}</div>
      <div class="poster-top">
        <span class="pill-tag ${badgeCls}">${badge}</span>
        <button class="poster-menu" data-menu="${v.id}" aria-label="更多">${I.dots(15)}</button>
      </div>
      <span class="poster-play">${I.play(20)}</span>
      <div class="poster-body">
        <div class="poster-title">${esc(v.title)}</div>
        ${tagList.length ? `<div class="poster-tags">${tagList.map(t => `<span># ${esc(t)}</span>`).join('')}</div>` : ''}
        <div class="poster-meta"><span>${I.film(11)} ${v.beat_count || 0} 拍</span>
          <span>${I.clock(11)} ${fmtDur(v.duration)}</span>
          <span style="margin-left:auto"><b>${v.total_rounds || 0}</b> 遍</span></div>
        ${v.beat_count ? `<div class="poster-bar"><i style="width:${pct}%"></i></div>` : ''}
      </div>
    </div>`;
  }).join('');

  content.innerHTML = `
    <div class="greet stagger"><div><div class="greet-title">${greetText()}</div>
      <div class="greet-sub">${sp.todayDone ? '今日火花已续上，跳得漂亮' : '今天跳一段，把火花续上'}</div></div>
      <button class="streak-chip ${sp.todayDone ? 'lit' : ''}" id="goSpark">${I.flame(13)} ${sp.streak} 天<span class="spark-dot"></span></button></div>
    <div class="hero-card stagger" id="heroCard" data-id="${featured.id}">
      ${fCover ? `<img class="hero-bg" src="${fCover}" alt="">` : ''}
      <div class="hero-noise"></div><div class="hero-scrim"></div>
      <div class="hero-inner">
        <span class="hero-kicker">${I.play(11)} 继续练习</span>
        <div class="hero-title">${esc(featured.title)}</div>
        <div class="hero-sub">${featured.beat_count ? `${featured.beat_count} 张动作卡 · 已掌握 ${featured.mastered_count || 0} 拍 · 练过 ${featured.total_rounds || 0} 遍` : '还没拆拍，点右侧按钮开始'}</div>
        <div class="hero-foot">
          <button class="hero-go" id="heroGo">${featured.status === 'ready' ? I.play(14) + ' 进入练习室' : I.sparkle(14) + ' 立即拆拍'}</button>
          <div class="hero-prog"><div class="hero-prog-track"><div class="hero-prog-fill" style="width:${fPct}%"></div></div>
            <div class="hero-prog-note">掌握进度 ${fPct}%</div></div>
        </div>
      </div>
    </div>
    <div class="stat-strip stagger">
      <div class="stat-box"><div class="stat-val">${s.totalRounds}<em>遍</em></div><div class="stat-lbl">累计练习</div></div>
      <button class="stat-box stat-link" id="statSpark"><div class="stat-val">${s.streak}<em>天</em></div><div class="stat-lbl">火花连练</div></button>
      <div class="stat-box"><div class="stat-val">${s.masteredBeats}<em>/${s.totalBeats}</em></div><div class="stat-lbl">动作已掌握</div></div>
    </div>
    <div class="section-head"><div class="section-title">${I.film(17)} 我的舞曲 <span class="panel-sub">${list.length} 支</span></div>
      <select id="sortSel" style="background:var(--surface);border:1px solid var(--line);border-radius:9px;padding:5px 8px;font-size:11px;color:var(--ink-soft)">
        <option value="new" ${state.sort === 'new' ? 'selected' : ''}>最近导入</option>
        <option value="practice" ${state.sort === 'practice' ? 'selected' : ''}>练得最多</option>
        <option value="beats" ${state.sort === 'beats' ? 'selected' : ''}>动作卡最多</option>
        <option value="name" ${state.sort === 'name' ? 'selected' : ''}>按名称</option>
      </select></div>
    <div class="chip-row">${chipsHtml}</div>
    ${list.length ? `<div class="poster-grid">${cards}</div>` : `<div class="empty"><div class="empty-art">${I.search(34)}</div>
      <div class="empty-title">这个筛选下没有舞曲</div><div class="empty-sub">换个筛选条件，或者导入一支新舞曲</div>
      <button class="btn btn-primary" id="clearFilter">显示全部</button></div>`}`;

  // attach cover images
  $$('.poster', content).forEach(async p => {
    const v = state.videos.find(x => x.id === Number(p.dataset.id));
    const url = await coverUrl(v?.cover_path);
    if (!url) return;
    const img = document.createElement('img');
    img.className = 'poster-img'; img.src = url; img.alt = '';
    p.insertBefore(img, p.firstChild);
  });
  $('#goSpark').onclick = () => switchView('spark');
  $('#statSpark').onclick = () => switchView('spark');
  $('#heroGo').onclick = (e) => { e.stopPropagation(); featured.status === 'ready' ? openDetail(featured.id) : doSplit(featured.id); };
  $('#heroCard').onclick = (e) => { if (e.target.closest('#heroGo')) return; featured.status === 'ready' ? openDetail(featured.id) : doSplit(featured.id); };
  $('#sortSel').onchange = e => { state.sort = e.target.value; renderLibrary(); };
  $$('[data-filter]', content).forEach(b => b.onclick = () => { state.filter = b.dataset.filter; state.tag = ''; renderLibrary(); });
  $$('[data-tag]', content).forEach(b => b.onclick = () => { state.tag = state.tag === b.dataset.tag ? '' : b.dataset.tag; renderLibrary(); });
  $('#clearFilter') && ($('#clearFilter').onclick = () => { state.filter = 'all'; state.tag = ''; renderLibrary(); });
  $$('.poster', content).forEach(p => {
    const id = Number(p.dataset.id);
    const v = state.videos.find(x => x.id === id);
    p.onclick = (e) => {
      if (e.target.closest('[data-menu]')) return;
      v.status === 'ready' ? openDetail(id) : doSplit(id);
    };
  });
  $$('[data-menu]', content).forEach(b => b.onclick = (e) => { e.stopPropagation(); showVideoMenu(Number(b.dataset.menu)); });
}

function showVideoMenu(id) {
  const v = state.videos.find(x => x.id === id);
  if (!v) return;
  openSheet(`<h3>${I.dots(18)} ${esc(v.title)}</h3>
    <div class="sheet-sub">${fmtDur(v.duration)} · ${v.beat_count || 0} 张动作卡 · ${v.total_rounds || 0} 遍练习</div>
    <div class="btn-row" style="flex-direction:column">
      ${v.status === 'ready' ? `<button class="btn btn-primary btn-block" id="mOpen">${I.play(15)} 进入练习室</button>` : ''}
      <button class="btn btn-block" id="mEdit">${I.edit(15)} 改名 / 标签 / 默认 BPM</button>
      <button class="btn btn-block" id="mCover">${I.image(15)} 更换封面</button>
      <button class="btn btn-block" id="mSplit">${I.sparkle(15)} 重新 AI 拆拍</button>
      <button class="btn btn-block btn-danger" id="mDel">${I.trash(15)} 删除这支舞曲</button>
    </div>`);
  $('#mOpen') && ($('#mOpen').onclick = () => { closeSheet(); openDetail(id); });
  $('#mEdit').onclick = () => showVideoEdit(id);
  $('#mCover').onclick = () => { closeSheet(); showCoverPicker(id); };
  $('#mSplit').onclick = () => { closeSheet(); doSplit(id); };
  $('#mDel').onclick = () => {
    closeSheet();
    confirmSheet('删除舞曲', `「${v.title}」的动作卡和练习记录会一起删除，无法找回。`, '确认删除', async () => {
      await window.api.deleteVideo(id);
      if (state.current?.id === id) { state.current = null; state.beats = []; }
      toast('已删除', 'ok'); switchView('library');
    }, true);
  };
}
function showVideoEdit(id) {
  const v = state.videos.find(x => x.id === id);
  openSheet(`<h3>${I.edit(18)} 编辑舞曲信息</h3>
    <div class="sheet-sub">标签用空格或逗号分开，方便在舞曲库里筛选；默认 BPM 会带进练习室节拍器。</div>
    <div class="set-row"><label>舞曲名称</label><input id="edTitle" value="${esc(v.title)}" maxlength="60"></div>
    <div class="set-row"><label>标签</label><input id="edTags" value="${esc(v.tags || '')}" placeholder="例如：翻跳 考核 慢速"></div>
    <div class="set-row"><label>默认 BPM（节拍器速度）</label><input id="edBpm" type="number" min="50" max="220" value="${esc(v.bpm || state.metro.bpm)}"></div>
    <div class="sheet-actions"><button class="btn" id="edCancel">取消</button><button class="btn btn-primary" id="edSave">保存</button></div>`);
  $('#edCancel').onclick = closeSheet;
  $('#edSave').onclick = async () => {
    const title = $('#edTitle').value.trim();
    if (!title) return toast('名称不能为空', 'err');
    await window.api.setVideoMeta(id, {
      title, tags: $('#edTags').value.trim(), bpm: Number($('#edBpm').value) || null
    });
    closeSheet(); toast('已保存', 'ok');
    if (state.view === 'detail' && state.current?.id === id) {
      state.current = await window.api.getVideo(id);
      renderDetail();
    } else renderLibrary();
  };
}

async function doImport() {
  const file = await window.api.pickVideo();
  if (!file) return;
  let duration = 0;
  try {
    const url = URL.createObjectURL(file);
    duration = await new Promise(res => {
      const v = document.createElement('video');
      v.preload = 'metadata'; v.muted = true;
      v.onloadedmetadata = () => { res(v.duration || 0); URL.revokeObjectURL(url); };
      v.onerror = () => { res(0); URL.revokeObjectURL(url); };
      v.src = url;
      setTimeout(() => { res(0); URL.revokeObjectURL(url); }, 3000);
    });
  } catch (e) {}
  const defTitle = file.name.replace(/\.[^.]+$/, '').slice(0, 60);
  openSheet(`<h3>${I.upload(18)} 导入舞曲</h3>
    <div class="sheet-sub">${esc(file.name)} · ${(file.size / 1024 / 1024).toFixed(1)} MB · ${fmtDur(duration)}</div>
    <div class="set-row"><label>舞曲名称</label><input id="imTitle" value="${esc(defTitle)}" maxlength="60"></div>
    <div class="set-row"><label>标签（可选）</label><input id="imTags" placeholder="例如：翻跳 直拍"></div>
    <div class="set-row"><label>默认 BPM（可选）</label><input id="imBpm" type="number" min="50" max="220" placeholder="留空则按 120"></div>
    <div class="sheet-actions"><button class="btn" id="imCancel">取消</button><button class="btn btn-primary" id="imOk">${I.check(15)} 开始导入</button></div>`);
  $('#imCancel').onclick = closeSheet;
  $('#imOk').onclick = async () => {
    const title = $('#imTitle').value.trim() || defTitle;
    const tags = $('#imTags').value.trim();
    const bpm = Number($('#imBpm').value) || null;
    closeSheet();
    toast('正在保存视频并生成封面…');
    try {
      const v = await window.api.importVideo(file);
      await window.api.setVideoMeta(v.id, { title, tags, bpm });
      await renderLibrary();
      openSheet(`<h3>${I.sparkle(18)} 导入完成</h3>
        <div class="sheet-sub">「${esc(title)}」已经存到手机本地。现在拆拍，就能生成一张张八拍动作卡。</div>
        <div class="sheet-actions"><button class="btn" id="imLater">稍后再说</button>
          <button class="btn btn-primary" id="imSplit">${I.sparkle(15)} 立即拆拍</button></div>`);
      $('#imLater').onclick = closeSheet;
      $('#imSplit').onclick = () => { closeSheet(); doSplit(v.id); };
    } catch (e) {
      faultNotice('视频导入未成功', e.message || '未知错误',
        '已回滚临时记录和视频文件，舞曲库保持原样，不会留下半成品。',
        '建议换一个 MP4（H.264）格式、小于 250MB 的视频；若提示空间不足，先清理手机存储后再试。',
        () => doImport());
    }
  };
}

async function doSplit(videoId) {
  const cfg = await window.api.getConfig();
  if ((cfg.api_key || '').trim().length <= 10) {
    toast('未配置 AI Key，本次将用演示描述拆拍（可在「我的」里填 Key）', 'err');
  }
  openSheet(`<h3>${I.sparkle(18)} AI 正在拆拍</h3>
    <div class="sheet-sub">逐帧提取关键画面并生成动作要点，请保持应用在前台。</div>
    <div class="progress-line"><div class="progress-fill" id="pFill"></div></div>
    <div class="progress-text" id="pText">准备中…</div>
    <div class="sheet-actions"><button class="btn" id="btnCancelSplit">后台运行</button></div>`);
  $('#btnCancelSplit').onclick = closeSheet;
  if (state.offProgress) state.offProgress();
  state.offProgress = window.api.onSplitProgress(p => {
    const fill = $('#pFill'), text = $('#pText');
    if (!fill || !text) return;
    fill.style.width = (p.total ? Math.round(p.current / p.total * 100) : 0) + '%';
    text.textContent = p.text || '';
  });
  try {
    const res = await window.api.splitStart(videoId, { apiKey: cfg.api_key || '' });
    closeSheet();
    if (state.offProgress) { state.offProgress(); state.offProgress = null; }
    if (res.ok) {
      toast(`拆拍完成，生成 ${res.count} 张动作卡`, 'ok');
      if (res.degraded) setTimeout(() => toast('部分描述为演示占位，可在练习室里直接修改', 'err'), 600);
      openDetail(videoId);
    } else {
      faultNotice('拆拍失败', res.error || '处理过程中出现异常',
        '视频和已有动作卡都已保留，未写入不完整数据。',
        '可以重试拆拍；若反复失败，在「我的」里清空 AI Key 也能用演示描述走通流程。',
        () => doSplit(videoId));
    }
  } catch (e) {
    closeSheet();
    faultNotice('拆拍过程出错', e.message || '未知错误',
      '已停止本次拆拍，视频文件仍保存在手机本地。',
      '稍后重试，或检查网络与 AI Key 设置。',
      () => doSplit(videoId));
  }
}

async function showCoverPicker(videoId) {
  const v = state.videos.find(x => x.id === videoId);
  openSheet(`<h3>${I.image(18)} 选一张封面</h3>
    <div class="sheet-sub">从「${esc(v?.title || '这支舞曲')}」里抽了几帧，点一张设为封面。</div>
    <div class="cover-grid" id="coverGrid"><div class="set-hint">正在抽帧…</div></div>
    <div class="sheet-actions"><button class="btn" id="coverCancel">取消</button></div>`);
  $('#coverCancel').onclick = closeSheet;
  try {
    const frames = await window.api.coverFrames(videoId, 9);
    const grid = $('#coverGrid');
    if (!grid) return;
    if (!frames.length) { grid.innerHTML = '<div class="set-hint">抽帧失败，视频可能无法解码</div>'; return; }
    grid.innerHTML = frames.map((f, i) => `<button class="cover-opt" data-i="${i}">
      <span class="cover-preview"></span><span class="cover-t">${f.t}s</span></button>`).join('');
    $$('.cover-opt', grid).forEach(async btn => {
      const f = frames[Number(btn.dataset.i)];
      const b64 = await window.api.beatImage(f.path);
      if (b64) $('.cover-preview', btn).style.backgroundImage = `url(data:image/jpeg;base64,${b64})`;
      btn.onclick = async () => {
        await window.api.setCover(videoId, f.path);
        state.coverCache = {}; closeSheet(); toast('封面已更新', 'ok');
        if (state.view === 'detail') switchView('library'); else renderLibrary();
      };
    });
  } catch (e) {
    const grid = $('#coverGrid');
    if (grid) grid.innerHTML = `<div class="set-hint">抽帧失败：${esc(e.message)}</div>`;
  }
}

// ---------- 节拍器 + 计时 ----------
let audioCtx = null;
function tick(accent) {
  try {
    const vol = Number(window.api.getConfig().metro_volume ?? 0.7);
    if (vol <= 0) return;
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.connect(g); g.connect(audioCtx.destination);
    o.frequency.value = accent ? 1320 : 880;
    g.gain.setValueAtTime(0.0001, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime((accent ? 0.16 : 0.09) * vol, audioCtx.currentTime + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.09);
    o.start(); o.stop(audioCtx.currentTime + 0.1);
  } catch (e) {}
}
function updateMetroUI() {
  $$('.pulse').forEach((d, i) => d.classList.toggle('on', state.metro.running && i === state.metro.step % 8));
  const clock = $('#metroClock'); if (clock) clock.textContent = fmtClock(state.practice.elapsed);
}
function startPractice() {
  if (state.practice.running) return;
  state.practice.running = true; state.practice.startedAt = Date.now() - state.practice.elapsed * 1000;
  state.practice.timer = setInterval(() => {
    state.practice.elapsed = (Date.now() - state.practice.startedAt) / 1000;
    updateMetroUI();
  }, 400);
  syncTransportUI();
}
function startMetro() {
  if (state.metro.running) return;
  state.metro.running = true;
  const interval = 60000 / state.metro.bpm;
  tick(state.metro.step % 8 === 0);
  state.metro.step++;
  updateMetroUI();
  state.metro.timer = setInterval(() => {
    tick(state.metro.step % 8 === 0);
    state.metro.step++;
    updateMetroUI();
  }, interval);
  startPractice();
  syncTransportUI();
}
function stopMetro(keepPractice = true) {
  if (state.metro.timer) clearInterval(state.metro.timer);
  state.metro.timer = null; state.metro.running = false;
  if (!keepPractice) stopPractice();
  updateMetroUI(); syncTransportUI();
}
function resetPractice() {
  stopMetro(false); stopPractice();
  state.practice.elapsed = 0; state.metro.step = 0;
  updateMetroUI(); syncTransportUI();
}
function syncTransportUI() {
  const play = $('#metroPlay');
  if (play) play.innerHTML = state.metro.running ? I.pause(15) + ' 停节拍' : I.metro(15) + ' 开节拍';
  const stage = $('#stage');
  if (stage) stage.classList.toggle('playing', !!($('#playerVideo') && !$('#playerVideo').paused));
}

// ---------- 练习室 ----------
async function openDetail(id, reset = true) {
  stopStudio();
  state.current = await window.api.getVideo(id);
  state.beats = await window.api.listBeats(id);
  if (reset || state.beatIdx >= state.beats.length) state.beatIdx = 0;
  if (state.current?.bpm) state.metro.bpm = Number(state.current.bpm);
  state.practice.elapsed = 0;
  await switchView('detail', { reset: false });
}

async function renderDetail() {
  const v = state.current;
  if (!v || !state.beats.length) {
    content.innerHTML = `<div class="empty"><div class="empty-art">${I.film(38)}</div>
      <div class="empty-title">还没有动作卡</div>
      <div class="empty-sub">去舞曲库导入视频并跑一次 AI 拆拍，动作卡就会出现在这里</div>
      <button class="btn btn-primary" id="emptyGoLib">${I.grid(16)} 去舞曲库</button></div>`;
    $('#emptyGoLib').onclick = () => switchView('library');
    return;
  }
  const vUrl = await videoUrl(v.id).catch(() => null);
  content.innerHTML = `
    <div class="studio-head">
      <div class="studio-title"><h2>${esc(v.title)}</h2>
        <p>${state.beats.length} 拍 · ${fmtDur(v.duration)}${v.bpm ? ' · ' + v.bpm + ' BPM' : ''}</p></div>
      <button class="icon-btn" id="studioMenu" aria-label="舞曲设置">${I.dots(18)}</button>
    </div>

    <div class="stage ${state.mirror ? 'mirror' : ''} ${vUrl ? 'has-video' : ''}" id="stage">
      ${vUrl ? `<video id="playerVideo" playsinline webkit-playsinline preload="auto"></video>` : ''}
      <div class="stage-still" id="stageStill">${I.film(36)}</div>
      <div class="stage-badge"><span class="live" id="liveTag">练习舞台</span>
        <span class="mirror-tag ${state.mirror ? '' : 'hidden'}">镜像</span></div>
      <div class="stage-tap" id="stageTap"><div class="stage-play">${I.play(24)}</div></div>
    </div>
    <div class="scrub-wrap">
      <div class="scrub" id="scrub"><div class="scrub-track"><div class="scrub-fill" id="scrubFill"></div>
        <div class="scrub-marks">${state.beats.map(b => `<i style="left:${Math.min(100, b.start_sec / (v.duration || 1) * 100)}%"></i>`).join('')}</div></div>
        <div class="scrub-thumb" id="scrubThumb" style="left:0"></div></div>
      <div class="scrub-time"><span id="curTime">0:00</span><span id="totTime">${fmtDur(v.duration)}</span></div>
    </div>
    <div class="stage-tools">
      <button class="tool-chip ${state.mirror ? 'on' : ''}" id="tMirror">${I.flip(14)} 镜像</button>
      <button class="tool-chip ${state.loopBeat ? 'on' : ''}" id="tLoop">${I.loop(14)} 单拍循环</button>
      <button class="tool-chip ${state.followMode ? 'on violet' : ''}" id="tFollow">${I.sparkle(14)} 跟拍联动</button>
      <button class="tool-chip" id="tSpeed">${I.gauge(14)} <span id="speedTxt">${state.speed}×</span></button>
      <button class="tool-chip ${state.hardOnly ? 'on' : ''}" id="tHard">${I.star(state.hardOnly ? 1 : 0, 14)} 只练难点</button>
      <button class="tool-chip" id="tAdd">${I.plus(14)} 加一拍</button>
    </div>

    <div class="filmstrip" id="filmstrip"></div>
    <div class="beat-bar">
      <button class="beat-nav-btn" id="prevBeat">${I.prev(19)}</button>
      <div class="beat-counter"><b id="beatNum">第 1 <span>/ ${state.beats.length}</span> 拍</b>
        <small id="beatTime">0.0s – 0.0s</small></div>
      <button class="beat-nav-btn" id="nextBeat">${I.next(19)}</button>
    </div>

    <div class="metro-card">
      <div class="metro-top">
        <div><div class="metro-clock" id="metroClock">${fmtClock(state.practice.elapsed)}<small>练习计时</small></div></div>
        <div class="btn-row flex0"><button class="btn btn-primary btn-sm" id="metroPlay">${I.metro(14)} 开节拍</button>
          <button class="btn btn-sm" id="tapTempo">Tap BPM</button>
          <button class="btn btn-sm" id="metroReset">${I.refresh(14)}</button></div>
      </div>
      <div class="pulse-row">${Array.from({ length: 8 }, (_, i) => `<div class="pulse ${i === 0 ? 'accent' : ''}">${i + 1}</div>`).join('')}</div>
      <div class="metro-controls">
        <div class="bpm-box">${I.metro(14)}<input type="range" id="metroBpm" min="50" max="220" value="${state.metro.bpm}">
          <span class="bpm-val" id="metroBpmVal">${state.metro.bpm}</span><span class="bpm-unit">BPM</span></div>
      </div>
    </div>

    <div class="panel" id="beatPanel">
      <div class="panel-h"><h3>${I.edit(16)} 动作卡</h3><span class="panel-sub" id="saveState">自动保存</span></div>
      <div class="field"><label>${I.list(13)} 动作要点 <span class="auto" id="descAuto"></span></label>
        <textarea id="descInput"></textarea>
        <div class="desc-warn hidden" id="descWarn">${I.warning(15)}<span>这一拍是演示占位描述，请对照视频改成你自己的动作要点。</span></div></div>
      <div class="field"><label>${I.edit(13)} 我的备注 <span class="auto" id="noteAuto"></span></label>
        <textarea id="noteInput" placeholder="例如：转身慢半拍，下次重心先过去"></textarea></div>
      <div class="btn-row" style="margin-bottom:9px">
        <button class="toggle-chip hard" id="hardBtn">${I.star(0, 14)} 标为难点</button>
        <button class="toggle-chip master" id="masterBtn">${I.check(14)} 标为掌握</button>
      </div>
      <div class="btn-row">
        <button class="btn btn-sm" id="recaptureBtn">${I.camera(13)} 换关键帧</button>
        <button class="btn btn-sm" id="delBeatBtn">${I.trash(13)} 删这一拍</button>
      </div>
    </div>

    <div class="panel">
      <div class="panel-h"><h3>${I.file(16)} 练习打卡与导出</h3></div>
      <div class="btn-row" style="margin-bottom:8px">
        <button class="btn btn-primary btn-sm" id="goRecord">${I.check(14)} 记一次练习</button>
      </div>
      <div class="btn-row">
        <button class="btn btn-sm" id="exportList">${I.download(13)} 动作清单</button>
        <button class="btn btn-sm" id="exportPdf">${I.file(13)} 打印报告</button>
        <button class="btn btn-sm" id="exportPng">${I.image(13)} 长图</button>
      </div>
      <div class="set-hint">左右滑动舞台可翻拍；开着「跟拍联动」时，视频播放到哪一拍，动作卡会自动跳到那一拍。</div>
    </div>`;

  // 初始化视频播放器
  if (vUrl) {
    const p = $('#playerVideo');
    p.src = vUrl; p.playbackRate = state.speed; p.volume = 1;
    p.load();
    p.addEventListener('play', () => { stageEl().classList.add('playing'); startPractice(); });
    p.addEventListener('pause', () => { stageEl().classList.remove('playing'); syncTransportUI(); });
    p.addEventListener('loadedmetadata', () => { $('#totTime').textContent = fmtDur(p.duration || v.duration); jumpToBeat(state.beatIdx, false); });
    p.addEventListener('timeupdate', onPlayerTime);
  }
  bindStudioEvents(v);
  updateBeatUI(true);
  bindMetro();
}
function stageEl() { return $('#stage'); }
function activeBeats() { return state.hardOnly && state.beats.some(b => b.is_hard) ? state.beats.filter(b => b.is_hard) : state.beats; }
function onPlayerTime() {
  const p = $('#playerVideo');
  if (!p) return;
  const t = p.currentTime || 0, dur = p.duration || state.current?.duration || 1;
  const pct = Math.min(100, t / dur * 100);
  $('#scrubFill') && ($('#scrubFill').style.width = pct + '%');
  $('#scrubThumb') && ($('#scrubThumb').style.left = pct + '%');
  $('#curTime') && ($('#curTime').textContent = fmtDur(t));
  const b = state.beats[state.beatIdx];
  if (state.loopBeat && b && t >= b.end_sec - 0.05) { p.currentTime = b.start_sec; return; }
  if (state.followMode && !p.paused) {
    const hit = state.beats.find(x => t >= x.start_sec && t < x.end_sec);
    if (hit && hit.beat_index !== state.beats[state.beatIdx]?.beat_index) {
      const idx = state.beats.indexOf(hit);
      if (idx >= 0) { state.beatIdx = idx; updateBeatUI(false); }
    }
  }
}
function jumpToBeat(idx, seek = true) {
  const list = activeBeats();
  if (!list.length) return;
  idx = Math.max(0, Math.min(list.length - 1, idx));
  const target = list[idx];
  state.beatIdx = state.beats.indexOf(target);
  updateBeatUI(seek);
  if (seek) {
    const p = $('#playerVideo');
    if (p) { try { p.currentTime = target.start_sec; } catch (e) {} }
  }
}
async function updateBeatUI(seek) {
  const b = state.beats[state.beatIdx];
  if (!b) return;
  const list = activeBeats();
  const pos = list.indexOf(b);
  // filmstrip
  const strip = $('#filmstrip');
  if (strip) {
    strip.innerHTML = list.map((x, i) => `
      <div class="film-item ${x.id === b.id ? 'active' : ''} ${x.is_hard ? 'hard' : ''} ${x.mastery ? 'mastered' : ''}" data-id="${x.id}">
        <span class="film-num">${x.beat_index}</span>
      </div>`).join('');
    $$('.film-item', strip).forEach(async item => {
      const fb = list.find(x => x.id === Number(item.dataset.id));
      if (!fb?.keyframe_path) return;
      const url = await coverUrl(fb.keyframe_path);
      if (url) item.insertAdjacentHTML('afterbegin', `<img src="${url}" alt="">`);
    });
    $$('.film-item', strip).forEach(item => item.onclick = () => {
      const i = list.findIndex(x => x.id === Number(item.dataset.id));
      jumpToBeat(i, true);
    });
    const active = $('#filmstrip .film-item.active');
    active && active.scrollIntoView({ inline: 'center', block: 'nearest' });
  }
  $('#beatNum') && ($('#beatNum').innerHTML = `第 ${b.beat_index} <span>/ ${state.beats.length}</span> 拍`);
  $('#beatTime') && ($('#beatTime').textContent = `${Number(b.start_sec).toFixed(1)}s – ${Number(b.end_sec).toFixed(1)}s${state.hardOnly ? ' · 难点集' : ''}`);
  $('#descInput') && ($('#descInput').value = b.description || '');
  $('#noteInput') && ($('#noteInput').value = b.note || '');
  const degraded = String(b.description || '').includes('演示数据') || String(b.description || '').includes('失败') || String(b.description || '').includes('缺失');
  $('#descWarn') && $('#descWarn').classList.toggle('hidden', !degraded);
  const hb = $('#hardBtn'), mb = $('#masterBtn');
  if (hb) { hb.classList.toggle('on', !!b.is_hard); hb.innerHTML = `${I.star(b.is_hard ? 1 : 0, 14)} ${b.is_hard ? '已是难点' : '标为难点'}`; }
  if (mb) { mb.classList.toggle('on', !!b.mastery); mb.innerHTML = `${I.check(14)} ${b.mastery ? '已掌握' : '标为掌握'}`; }
  const still = $('#stageStill');
  if (still && !$('#playerVideo')) {
    let url = b.keyframe_path ? await coverUrl(b.keyframe_path) : null;
    still.innerHTML = url ? `<img src="${url}" alt="">` : I.camera(36);
  }
  if (seek) {
    const p = $('#playerVideo');
    if (p) { try { p.currentTime = b.start_sec; } catch (e) {} }
  }
}
function bindStudioEvents(v) {
  $('#studioMenu').onclick = () => showVideoMenu(v.id);
  $('#stageTap').onclick = () => {
    const p = $('#playerVideo');
    if (!p) return toast('找不到视频文件，可重新导入', 'err');
    p.paused ? p.play().catch(() => toast('点一下播放试试', 'err')) : p.pause();
  };
  const scrub = $('#scrub');
  let dragging = false;
  const seekByX = x => {
    const p = $('#playerVideo'); if (!p) return;
    const r = scrub.getBoundingClientRect();
    p.currentTime = Math.max(0, Math.min(1, (x - r.left) / r.width)) * (p.duration || v.duration || 1);
  };
  scrub.addEventListener('touchstart', e => { dragging = true; seekByX(e.touches[0].clientX); }, { passive: true });
  scrub.addEventListener('touchmove', e => { if (dragging) seekByX(e.touches[0].clientX); }, { passive: true });
  scrub.addEventListener('touchend', () => { dragging = false; });
  scrub.addEventListener('click', e => seekByX(e.clientX));

  $('#tMirror').onclick = () => {
    state.mirror = !state.mirror;
    $('#stage').classList.toggle('mirror', state.mirror);
    $('#tMirror').classList.toggle('on', state.mirror);
    $('.mirror-tag').classList.toggle('hidden', !state.mirror);
    window.api.setConfig({ mirror_default: state.mirror ? '1' : '0' });
  };
  $('#tLoop').onclick = () => { state.loopBeat = !state.loopBeat; $('#tLoop').classList.toggle('on', state.loopBeat); toast(state.loopBeat ? '已开启单拍循环' : '已关闭单拍循环'); };
  $('#tFollow').onclick = () => { state.followMode = !state.followMode; $('#tFollow').classList.toggle('on', state.followMode); $('#tFollow').classList.toggle('violet', state.followMode); };
  const speeds = [0.5, 0.75, 1, 1.25, 1.5];
  $('#tSpeed').onclick = () => {
    state.speed = speeds[(speeds.indexOf(state.speed) + 1) % speeds.length];
    $('#speedTxt').textContent = state.speed + '×';
    $('#tSpeed').classList.toggle('on', state.speed !== 1);
    const p = $('#playerVideo'); if (p) p.playbackRate = state.speed;
    window.api.setConfig({ default_speed: String(state.speed) });
    toast('播放速度 ' + state.speed + '×');
  };
  $('#tHard').onclick = () => {
    state.hardOnly = !state.hardOnly; $('#tHard').classList.toggle('on', state.hardOnly);
    if (state.hardOnly && !state.beats[state.beatIdx]?.is_hard) {
      const first = activeBeats()[0];
      if (first) state.beatIdx = state.beats.indexOf(first);
    }
    updateBeatUI(true);
  };
  $('#tAdd').onclick = () => {
    const p = $('#playerVideo');
    showRecordAddBeat(v.id, p ? p.currentTime : state.beats[state.beatIdx]?.end_sec || 0);
  };

  $('#prevBeat').onclick = () => jumpToBeat(activeBeats().indexOf(state.beats[state.beatIdx]) - 1, true);
  $('#nextBeat').onclick = () => jumpToBeat(activeBeats().indexOf(state.beats[state.beatIdx]) + 1, true);
  // 滑动翻拍
  let sx = 0;
  const stg = $('#stage');
  stg.addEventListener('touchstart', e => { sx = e.touches[0].clientX; }, { passive: true });
  stg.addEventListener('touchend', e => {
    const dx = e.changedTouches[0].clientX - sx;
    if (Math.abs(dx) < 50) return;
    const pos = activeBeats().indexOf(state.beats[state.beatIdx]);
    jumpToBeat(pos + (dx < 0 ? 1 : -1), true);
  }, { passive: true });

  const b = () => state.beats[state.beatIdx];
  const autosave = (field, val, label) => {
    clearTimeout(state.autoSaveTimer);
    $(label).textContent = '保存中…';
    state.autoSaveTimer = setTimeout(async () => {
      await window.api.updateBeat(b().id, { [field]: val });
      const lab = $(label); if (lab) lab.textContent = '已保存';
      state.beats = await window.api.listBeats(v.id);
    }, 550);
  };
  $('#descInput').oninput = e => autosave('description', e.target.value.trim(), '#descAuto');
  $('#noteInput').oninput = e => autosave('note', e.target.value.trim(), '#noteAuto');
  $('#hardBtn').onclick = async () => {
    await window.api.updateBeat(b().id, { is_hard: b().is_hard ? 0 : 1 });
    state.beats = await window.api.listBeats(v.id); updateBeatUI(false);
  };
  $('#masterBtn').onclick = async () => {
    await window.api.updateBeat(b().id, { mastery: b().mastery ? 0 : 1 });
    state.beats = await window.api.listBeats(v.id); updateBeatUI(false);
  };
  $('#recaptureBtn').onclick = async () => {
    const p = $('#playerVideo');
    const t = p ? p.currentTime : b().start_sec;
    try {
      await window.api.recaptureBeat(b().id, t);
      state.coverCache = {};
      state.beats = await window.api.listBeats(v.id);
      updateBeatUI(false); toast('已用当前画面替换关键帧', 'ok');
    } catch (e) { toast('替换失败：' + e.message, 'err'); }
  };
  $('#delBeatBtn').onclick = () => confirmSheet('删除动作卡', `删除第 ${b().beat_index} 拍？视频和练习记录不受影响。`, '删除', async () => {
    await window.api.deleteBeat(b().id);
    state.beats = await window.api.listBeats(v.id);
    if (!state.beats.length) { state.current = null; switchView('library'); return; }
    state.beatIdx = Math.min(state.beatIdx, state.beats.length - 1);
    updateBeatUI(true); toast('已删除', 'ok');
  }, true);
  $('#goRecord').onclick = () => showRecordModal(v.id);
  $('#exportList').onclick = async () => toast(await window.api.exportList(v.id), 'ok');
  $('#exportPdf').onclick = async () => toast(await window.api.exportReport(v.id, 'pdf'), 'ok');
  $('#exportPng').onclick = async () => {
    try { toast(await window.api.exportReport(v.id, 'png'), 'ok'); }
    catch (e) { toast('长图生成失败：' + e.message, 'err'); }
  };
}
function bindMetro() {
  $('#metroPlay') && ($('#metroPlay').onclick = () => state.metro.running ? stopMetro() : startMetro());
  $('#metroReset') && ($('#metroReset').onclick = resetPractice);
  $('#tapTempo') && ($('#tapTempo').onclick = () => {
    const now = Date.now();
    state.metro.taps = state.metro.taps.filter(t => now - t < 2500);
    state.metro.taps.push(now);
    if (state.metro.taps.length >= 2) {
      const ts = state.metro.taps;
      const intervals = [];
      for (let i = 1; i < ts.length; i++) intervals.push(ts[i] - ts[i - 1]);
      const avg = intervals.reduce((a, b) => a + b, 0) / intervals.length;
      state.metro.bpm = Math.max(50, Math.min(220, Math.round(60000 / avg)));
      $('#metroBpm').value = state.metro.bpm;
      $('#metroBpmVal').textContent = state.metro.bpm;
      $('#tapTempo').textContent = state.metro.bpm + ' BPM';
      if (state.current?.id) window.api.setVideoMeta(state.current.id, { bpm: state.metro.bpm });
      if (state.metro.running) { stopMetro(); startMetro(); }
    } else $('#tapTempo').textContent = '继续点…';
    setTimeout(() => { if ($('#tapTempo')) $('#tapTempo').textContent = 'Tap BPM'; }, 2600);
  });
  const bpm = $('#metroBpm');
  if (bpm) bpm.oninput = () => {
    state.metro.bpm = Math.max(50, Math.min(220, Number(bpm.value) || 120));
    $('#metroBpmVal').textContent = state.metro.bpm;
    if (state.metro.running) { stopMetro(); startMetro(); }
  };
  syncTransportUI();
}
function showRecordAddBeat(videoId, atSec) {
  openSheet(`<h3>${I.plus(18)} 在当前时间加一张动作卡</h3>
    <div class="sheet-sub">时间点：${Number(atSec || 0).toFixed(1)} 秒。会自动截取当前画面作为关键帧。</div>
    <div class="set-row"><label>动作要点（可稍后补）</label><textarea id="abDesc" placeholder="例如：左手上扬，重心移到右脚"></textarea></div>
    <div class="sheet-actions"><button class="btn" id="abCancel">取消</button><button class="btn btn-primary" id="abSave">添加</button></div>`);
  $('#abCancel').onclick = closeSheet;
  $('#abSave').onclick = async () => {
    const desc = $('#abDesc').value.trim();
    closeSheet();
    try {
      const nb = await window.api.addBeat(videoId, atSec);
      if (desc) await window.api.updateBeat(nb.id, { description: desc });
      state.beats = await window.api.listBeats(videoId);
      state.beatIdx = state.beats.findIndex(x => x.id === nb.id);
      updateBeatUI(true); toast('已新增第 ' + nb.beat_index + ' 拍', 'ok');
    } catch (e) { toast('新增失败：' + e.message, 'err'); }
  };
}

// ---------- 续火花打卡 ----------
function flameSvg(extra = '') {
  return `<svg class="spark-flame-svg ${extra}" viewBox="0 0 120 150" aria-hidden="true">
    <defs>
      <linearGradient id="spOuter" x1="0" y1="0" x2=".3" y2="1">
        <stop offset="0%" stop-color="#ffe9a8"/><stop offset="42%" stop-color="#ff9a4d"/><stop offset="100%" stop-color="#ff4a60"/>
      </linearGradient>
      <linearGradient id="spInner" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#fff9de"/><stop offset="100%" stop-color="#ffc46a"/>
      </linearGradient>
    </defs>
    <path d="M60 146c26 0 44-18 44-43 0-17-8-31-20-43 1 12-3 20-10 24 3-22-7-40-26-58 3 19-9 30-19 43-9 12-13 23-13 34 0 25 18 43 44 43z" fill="url(#spOuter)"/>
    <path d="M60 142c-15 0-25-11-25-25 0-11 6-19 14-27 0 8 3 13 7 15 2-13 8-22 18-30-1 11 4 17 9 24 5 7 7 12 7 18 0 14-10 25-30 25z" fill="url(#spInner)" opacity=".92"/>
  </svg>`;
}
function sparkStatusText(sp) {
  if (sp.todayDone && sp.yesterdayDone) return `已连着跳了 ${sp.streak} 天，今天的火花也续上了`;
  if (sp.todayDone) return '火花重新点燃，从今天继续攒';
  if (sp.yesterdayDone) return `昨天没断，今天再跳一次就续上 ${sp.streak + 1} 天`;
  return '火花暂时熄了，今天跳一段就能重新点燃';
}
function sparkBurst() {
  const el = $('#sparkFlame');
  if (!el) return;
  el.classList.remove('burst');
  void el.offsetWidth;
  el.classList.add('burst');
  setTimeout(() => el.classList.remove('burst'), 1400);
}
function sparkFeedback(r) {
  if (r.firstToday) {
    sparkBurst();
    const msg = r.relit ? '火花重新点燃了，第 1 天开始' : `火花续上了，连续 ${r.after.streak} 天`;
    toast(msg, 'ok');
  } else toast(`今天的火花已经亮着，又多记了一次练习`, 'ok');
  if (r.newMilestones?.length) {
    setTimeout(() => toast(`解锁「${r.newMilestones[0].name}」`, 'ok'), 1200);
  }
  checkWeeklyGoal();
}
async function renderSpark() {
  const sp = window.api.spark();
  const vids = await window.api.listVideos();
  const pad = sp.recent28.length ? sp.recent28[0].weekday : 0;
  const cells = `${'<span class="sp-cal-pad"></span>'.repeat(pad)}` + sp.recent28.map(d => {
    const lit = d.rounds > 0;
    return `<button class="sp-cal-cell ${lit ? 'lit' : ''} ${d.today ? 'today' : ''}" data-day="${d.day}" data-rounds="${d.rounds}"
      title="${d.day} · ${d.rounds} 遍"><i>${d.date}</i>${lit ? `<span class="sp-cal-dot">${I.flame(9)}</span>` : ''}</button>`;
  }).join('');
  const ladder = sp.levels.slice(1).map(l => `
    <div class="sp-rung ${sp.streak >= l.min ? 'got' : ''}">
      <div class="rung-dot">${sp.streak >= l.min ? I.check(12) : l.min}</div>
      <b>${l.name}</b><small>${l.min} 天</small></div>`).join('');
  const nextText = sp.next
    ? `再连 ${sp.next.min - sp.streak} 天升到「${sp.next.name}」 · 历史最长 ${sp.bestStreak} 天`
    : `已到最高等级「不灭」 · 历史最长 ${sp.bestStreak} 天`;
  const miles = sp.milestones.map(m => `
    <div class="sp-mile ${m.got ? 'got' : ''}">
      <span class="sp-mile-day">${m.days}<em>天</em></span>
      <span class="sp-mile-body"><b>${m.name}</b><small>${m.desc}</small></span>
      <span class="sp-mile-ico">${m.got ? I.check(14) : I.flame(14)}</span></div>`).join('');

  content.innerHTML = `
    <div class="spark-hero ${sp.level.cls} ${sp.todayDone ? 'is-lit' : 'is-pending'} ${sp.streak === 0 ? 'is-cold' : ''} stagger" id="sparkHero">
      <div class="spark-aurora"></div><div class="spark-ring"></div><div class="spark-ring ring2"></div>
      <div class="spark-kicker">DAILY SPARK · 每日续火花</div>
      <div class="spark-flame" id="sparkFlame">${flameSvg()}</div>
      <div class="spark-number"><b>${sp.streak}</b><span>天</span></div>
      <div class="spark-level">${sp.level.name} <em>${sp.level.en}</em></div>
      <div class="spark-status">${sparkStatusText(sp)}</div>
      <div class="spark-timer">${I.clock(12)} 今日剩余 ${sp.remainingText} 截止</div>
    </div>
    <div class="spark-cta stagger">
      <button class="btn btn-primary btn-spark" id="btnSparkCheck">${I.flame(17)} ${sp.todayDone ? '再记一次练习' : '续火花 · 打卡跳舞'}</button>
      <button class="btn btn-glass" id="btnSparkDance">${I.play(15)} 直接开跳</button>
    </div>
    <div class="panel stagger"><div class="panel-h"><h3>${I.trophy(16)} 火花等级</h3>
      <span class="panel-sub">最长 ${sp.bestStreak} 天</span></div>
      <div class="sp-ladder">${ladder}</div>
      <div class="sp-progress"><div class="sp-progress-fill" style="width:${sp.next ? Math.min(100, Math.round(sp.streak / sp.next.min * 100)) : 100}%"></div></div>
      <div class="set-hint">${nextText}</div></div>
    <div class="panel"><div class="panel-h"><h3>${I.grid(16)} 28 天火花日历</h3>
      <span class="panel-sub">${sp.totalDays} 天跳过后留痕</span></div>
      <div class="sp-weekdays"><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span><span>日</span></div>
      <div class="sp-cal">${cells}</div>
      <div class="sp-cal-foot"><span><i class="sp-key on"></i>已打卡</span><span><i class="sp-key"></i>未练习</span><span style="margin-left:auto">点亮的日子会连成火花</span></div></div>
    <div class="panel"><div class="panel-h"><h3>${I.sparkle(16)} 里程碑</h3><span class="panel-sub">${sp.milestones.filter(m => m.got).length} / ${sp.milestones.length}</span></div>
      <div class="sp-miles">${miles}</div></div>
    <div class="spark-rule">每天 0 点前记一次练习，火花就续上；同一天记多次不叠加天数，但遍数会计入统计。隔了一天没跳，第二天重新从 1 天点起，历史最长纪录会一直留着。</div>`;

  $('#btnSparkCheck').onclick = () => showSparkCheckIn(vids, false);
  $('#btnSparkDance').onclick = () => showSparkCheckIn(vids, true);
  $$('.sp-cal-cell', content).forEach(b => b.onclick = () => {
    const day = b.dataset.day, rounds = Number(b.dataset.rounds) || 0;
    if (!rounds) return toast('这天没有练习记录');
    const list = window.api.listSessions(null).filter(x => String(x.practiced_at).startsWith(day));
    const titleMap = {};
    window.api.listVideos().forEach(v => titleMap[v.id] = v.title);
    openSheet(`<h3>${I.flame(18)} ${day}</h3>
      <div class="sheet-sub">当天练了 ${rounds} 遍，火花没有断</div>
      ${list.map(sn => `<div class="sp-day-item"><b>${esc(titleMap[sn.video_id] || '已删除的舞曲')}</b>
        <span>${sn.rounds} 遍 · ${fmtTime(sn.practiced_at).slice(11)}</span>
        ${sn.self_note ? `<small>${esc(sn.self_note)}</small>` : ''}</div>`).join('')}`);
  });
}
function showSparkCheckIn(vids, jumpToDance) {
  if (!vids.length) {
    confirmSheet('先导入一段舞曲', '火花打卡要记在具体的舞曲上，先去舞曲库导入视频吧', '去导入', () => switchView('library'));
    return;
  }
  const s = window.api.summary();
  const picked = s.byVideo.find(v => v.rounds > 0) || vids[0];
  const secs = Math.floor(state.practice.elapsed);
  const suggest = secs > 30 ? Math.max(1, Math.round(secs / 45)) : 3;
  openSheet(`<h3>${I.flame(18)} ${jumpToDance ? '开跳前挑一支' : '续火花打卡'}</h3>
    <div class="sheet-sub">${jumpToDance ? '选好舞曲就进练习室，计时会自动开始；跳完再回来打卡' : '跳完记一笔，今天的火花就亮起来了'}</div>
    <div class="set-row"><label>跳哪一支</label>
      <select id="spVideo">${vids.map(v => `<option value="${v.id}" ${v.id === picked.id ? 'selected' : ''}>${esc(v.title)}</option>`).join('')}</select></div>
    ${jumpToDance ? '' : `
      <div class="set-row"><label>今天练了几遍</label><input type="number" id="spRounds" min="1" max="999" value="${suggest}"></div>
      <div class="set-row"><label>一句今日战报（可选）</label><input type="text" id="spNote" maxlength="80" placeholder="例如：副歌那八拍终于顺了"></div>`}
    <div class="sheet-actions"><button class="btn" id="spCancel">取消</button>
      <button class="btn btn-primary" id="spOk">${jumpToDance ? I.play(15) + ' 开始跳' : I.flame(15) + ' 点亮火花'}</button></div>`);
  $('#spCancel').onclick = closeSheet;
  $('#spOk').onclick = async () => {
    const vid = Number($('#spVideo').value) || vids[0].id;
    const rounds = jumpToDance ? Math.max(1, suggest) : (Number($('#spRounds')?.value) || 1);
    const note = jumpToDance ? '' : ($('#spNote')?.value || '').trim();
    closeSheet();
    if (jumpToDance) {
      await openDetail(vid);
      state.practice.elapsed = 0;
      startPractice();
      toast('练习计时已开始，跳完记得回来续火花', 'ok');
      return;
    }
    const r = window.api.sparkCheckIn({ video_id: vid, rounds, self_note: note || '续火花打卡' });
    state.coverCache = {};
    sparkFeedback(r);
    await renderSpark();
  };
}

// ---------- 练习打卡 ----------
function showRecordModal(videoId) {
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const secs = Math.floor(state.practice.elapsed);
  const suggest = Math.max(1, Math.round(secs / 45) || 3);
  openSheet(`<h3>${I.check(18)} 记一次练习</h3>
    <div class="sheet-sub">${secs ? `本次已练 ${fmtClock(secs)}，计时会自动归零` : '跳完随手记一笔，记录会攒成热力图和周报'}</div>
    <div class="set-row"><label>练习时间</label><input type="text" id="recTime" value="${now}"></div>
    <div class="set-row"><label>今天练了几遍</label><input type="number" id="recRounds" value="${suggest}" min="1"></div>
    <div class="set-row"><label>练到的拍号（例如 1,3,5，可留空）</label><input type="text" id="recBeats" placeholder="1,3,5"></div>
    <div class="set-row"><label>自我反馈</label><textarea id="recNote" placeholder="今天哪里顺了，哪里还卡"></textarea></div>
    <div class="sheet-actions"><button class="btn" id="recCancel">取消</button>
      <button class="btn btn-primary" id="recSave">${I.save(15)} 保存</button></div>`);
  $('#recCancel').onclick = closeSheet;
  $('#recSave').onclick = async () => {
    const payload = {
      video_id: videoId, practiced_at: $('#recTime').value.trim(),
      rounds: Number($('#recRounds').value) || 1, beat_refs: $('#recBeats').value.trim(),
      self_note: $('#recNote').value.trim()
    };
    closeSheet();
    const r = window.api.sparkCheckIn(payload);
    resetPractice();
    if (r.firstToday) sparkFeedback(r);
    else { toast('练习已记录', 'ok'); checkWeeklyGoal(); }
  };
}
function goalNote(done, goal) {
  const left = goal - done;
  if (done >= goal) return '本周目标已完成，多跳的每一遍都算赚到';
  if (done === 0) return `目标 ${goal} 遍，还没开张，先挑一支跳起来`;
  if (left <= 2) return `只剩最后 ${left} 遍，再冲一下`;
  return `还差 ${left} 遍就达标，按现在的节奏慢慢来`;
}
async function checkWeeklyGoal() {
  const cfg = await window.api.getConfig();
  const goal = Number(cfg.weekly_goal) || 0;
  if (!goal) return;
  const s = window.api.summary();
  if (s.thisWeek >= goal) toast(`本周跳满 ${goal} 遍了，漂亮！`, 'ok');
}

// ---------- 记录 ----------
function achievements(s) {
  const sp = window.api.spark();
  return [
    ['首次打卡', '完成第一次练习', s.totalSessions >= 1, I.check(16)],
    ['连练三天', '火花连满 3 天', sp.bestStreak >= 3, I.flame(16)],
    ['七日不熄', '火花连满 7 天', sp.bestStreak >= 7, I.flame(16)],
    ['月度不灭', '火花连满 30 天', sp.bestStreak >= 30, I.flame(16)],
    ['百遍磨炼', '累计练满 50 遍', s.totalRounds >= 50, I.trophy(16)],
    ['动作收藏家', '掌握 10 张动作卡', s.masteredBeats >= 10, I.sparkle(16)]
  ];
}
async function renderStats() {
  const s = window.api.summary();
  const cfg = await window.api.getConfig();
  const goal = Number(cfg.weekly_goal) || 0;
  if (!s.totalSessions && !s.totalBeats) {
    content.innerHTML = `<div class="empty"><div class="empty-art">${I.chart(38)}</div>
      <div class="empty-title">还没有练习记录</div>
      <div class="empty-sub">导入视频、拆好动作卡，跳完随手记一次，这里就会慢慢攒起来</div>
      <button class="btn btn-primary" id="emptyGoLib">${I.film(16)} 去舞曲库</button></div>`;
    $('#emptyGoLib').onclick = () => switchView('library');
    return;
  }
  const diff = s.thisWeek - s.lastWeek;
  const compareText = s.lastWeek === 0 && s.thisWeek > 0 ? `本周开张，已练 ${s.thisWeek} 遍`
    : diff > 0 ? `比上周多 ${diff} 遍，手感正热`
    : diff < 0 ? `比上周少 ${-diff} 遍，下周找补回来`
    : s.thisWeek === 0 ? '这周还没开张，先热热身' : '和上周打平，稳稳的';
  const maxBar = Math.max(1, ...s.byDay14.map(d => d.rounds));
  const bars = s.byDay14.map(d => `
    <div class="bar-col"><span class="bar-num">${d.rounds || ''}</span>
      <div class="bar ${d.rounds ? 'has' : ''} ${d.today ? 'today' : ''}" style="height:${Math.max(4, Math.round(d.rounds / maxBar * 88))}px"></div>
      <span class="bar-day">${d.label}</span></div>`).join('');
  const heatCells = s.heatmap.map(d => {
    const lv = d.rounds === 0 ? 0 : d.rounds <= 2 ? 1 : d.rounds <= 5 ? 2 : d.rounds <= 9 ? 3 : 4;
    return `<div class="heat-cell lv${lv}" title="${d.day} · ${d.rounds} 遍"></div>`;
  }).join('');
  const activeDays = s.heatmap.filter(d => d.rounds > 0).length;
  const total = Math.max(1, s.totalBeats);
  const mp = Math.round(s.masteredBeats / total * 100);
  const hp = Math.round(s.hardBeats / total * 100);
  const rp = Math.max(0, 100 - mp - hp);
  const C = 2 * Math.PI * 38;
  const maxVid = Math.max(1, ...s.byVideo.map(v => v.rounds || 0));
  const videoCards = s.byVideo.map(v => {
    const pct = Math.round((v.rounds || 0) / maxVid * 100);
    const masterPct = v.beats ? Math.round(v.mastered / v.beats * 100) : 0;
    return `<div><div class="vp-top"><span class="vp-name">${esc(v.title)}</span><span class="vp-rounds">${v.rounds} 遍</span></div>
      <div class="vp-track"><div class="vp-fill" style="width:${pct}%"></div></div>
      <div class="vp-meta"><span>${I.film(12)} ${v.beats} 拍</span><span>${I.star(v.hard > 0, 12)} ${v.hard} 难点</span>
        <span>${I.check(12)} 掌握 ${masterPct}%</span><span>练习 ${v.n} 次</span></div></div>`;
  }).join('') || '<div class="set-hint">还没有舞曲</div>';
  const allSessions = window.api.listSessions(null);
  const titleMap = {}; s.byVideo.forEach(v => titleMap[v.id] = v.title);
  const timeline = allSessions.slice(0, 12).map((sn, i) => `
    <div class="tl-item ${i === 0 ? 'latest' : ''}"><div class="tl-rail"><span class="tl-dot"></span></div>
      <div class="tl-content"><div class="tl-line">
        <span class="tl-title">${esc(titleMap[sn.video_id] || '已删除的舞曲')}</span>
        <span class="tl-rounds">${sn.rounds} 遍</span>
        <span class="tl-time">${fmtTime(sn.practiced_at)}</span>
        <button class="btn btn-xs btn-danger" data-sid="${sn.id}">删</button></div>
        ${sn.self_note ? `<div class="tl-note">${esc(sn.self_note)}</div>` : ''}</div></div>`).join('')
    || '<div class="set-hint">还没有练习流水，去练习室随手记一次</div>';
  const achHtml = achievements(s).map(([name, sub, got, ico]) => `
    <div class="ach ${got ? 'got' : ''}"><div class="ach-ico">${ico}</div>
      <div><b>${name}</b><small>${sub}</small></div></div>`).join('');

  content.innerHTML = `
    <div class="stats-hero stagger">
      <div class="stats-kicker">本周练习</div>
      <div class="stats-val">${s.thisWeek}<span>遍</span></div>
      <div class="stats-compare">${compareText}</div>
      <div class="stats-bottom"><div class="stats-streak">${s.streak}<small>天连练</small></div>
        <div class="stats-facts"><div><b>${s.totalRounds}</b>累计遍数</div><div><b>${s.masteredBeats}</b>已掌握</div></div></div>
    </div>
    ${goal ? `<div class="panel"><div class="panel-h"><h3>${I.target(16)} 本周目标</h3>
      <span class="panel-sub">${s.thisWeek} / ${goal} 遍</span></div>
      <div class="goal-track"><div class="goal-fill" style="width:${Math.min(100, Math.round(s.thisWeek / goal * 100))}%"></div></div>
      <div class="set-hint">${goalNote(s.thisWeek, goal)}</div></div>` : ''}
    <div class="panel"><div class="panel-h"><h3>${I.chart(16)} 最近 7 天</h3><span class="panel-sub">按遍数统计</span></div>
      <div class="bars">${bars}</div></div>
    <div class="panel"><div class="panel-h"><h3>${I.target(16)} 动作卡掌握情况</h3><span class="panel-sub">共 ${s.totalBeats} 拍</span></div>
      <div class="donut-row"><div class="donut">
        <svg width="96" height="96"><circle cx="48" cy="48" r="38" fill="none" stroke="var(--surface-3)" stroke-width="9"/>
          <circle cx="48" cy="48" r="38" fill="none" stroke="var(--ok)" stroke-width="9" stroke-linecap="round"
            stroke-dasharray="${C * mp / 100} ${C}" />
          <circle cx="48" cy="48" r="38" fill="none" stroke="var(--amber)" stroke-width="9" stroke-linecap="round"
            stroke-dasharray="${C * hp / 100} ${C}" stroke-dashoffset="${-C * mp / 100}" />
        </svg><div class="donut-inner"><b>${mp}%</b><small>已掌握</small></div></div>
        <div class="legend">
          <div><i style="background:var(--ok)"></i>已掌握 <b>${s.masteredBeats}</b></div>
          <div><i style="background:var(--amber)"></i>难点 <b>${s.hardBeats}</b></div>
          <div><i style="background:var(--surface-3)"></i>练习中 <b>${Math.max(0, s.totalBeats - s.masteredBeats - s.hardBeats)}</b></div>
        </div></div></div>
    <div class="panel"><div class="panel-h"><h3>${I.grid(16)} 28 天热力图</h3><span class="panel-sub">${activeDays} 天有练习</span></div>
      <div class="heat-grid">${heatCells}</div>
      <div class="heat-legend"><span>少</span><i class="heat-cell lv0"></i><i class="heat-cell lv1"></i><i class="heat-cell lv2"></i><i class="heat-cell lv3"></i><i class="heat-cell lv4"></i><span>多</span></div></div>
    <div class="panel"><div class="panel-h"><h3>${I.trophy(16)} 练习徽章</h3></div><div class="ach-grid">${achHtml}</div></div>
    <div class="panel"><div class="panel-h"><h3>${I.film(16)} 各舞曲进度</h3></div><div class="vp-list">${videoCards}</div></div>
    <div class="panel"><div class="panel-h"><h3>${I.clock(16)} 练习流水</h3><span class="panel-sub">最近 ${Math.min(12, allSessions.length)} 条</span></div>
      <div class="timeline">${timeline}</div></div>`;
  $$('[data-sid]', content).forEach(btn => btn.onclick = () => confirmSheet('删除记录', '确认删除这条练习记录？', '删除', () =>
    window.api.deleteSession(Number(btn.dataset.sid)).then(() => renderStats()), true));
}

// ---------- 我的（设置 + 数据中心） ----------
function renderDataPanel() {
  const info = window.api.dataInfo();
  const view = { table: 'sessions', rows: [] };
  const labelOf = name => info.tables.find(t => t.name === name)?.label || name;
  function draw() {
    const cols = view.rows.length ? Object.keys(view.rows[0]) : [];
    const head = cols.map(c => `<th>${esc(c)}</th>`).join('');
    const body = view.rows.map(r => `<tr>${cols.map(c => {
      const v = String(r[c] ?? ''); return `<td title="${esc(v)}">${esc(v.slice(0, 70))}</td>`;
    }).join('')}</tr>`).join('');
    const box = $('#dataBox');
    if (!box) return;
    box.innerHTML = `
      <div class="db-overview"><div class="db-line">${I.shield(16)} <span>${esc(info.path)}</span></div>
        <div class="db-line db-sub" style="margin-top:4px">${I.folder(13)} 数据库 ${(info.size / 1024).toFixed(1)} KB · 仅存本机</div></div>
      <div class="db-tables">${info.tables.map(t => `
        <button class="db-table ${view.table === t.name ? 'active' : ''}" data-table="${t.name}">
          <span class="dbt-name">${esc(t.label)}</span><span class="dbt-code">${t.name}</span><span class="dbt-rows">${t.rows} 行</span>
        </button>`).join('')}</div>
      <div class="btn-row" style="margin-bottom:11px">
        <button class="btn btn-sm" id="btnBackup">${I.save(14)} 备份数据库</button>
        <button class="btn btn-sm" id="btnRestore">${I.upload(14)} 恢复备份</button>
        <button class="btn btn-sm" id="btnCsv">${I.download(14)} 导出 CSV</button>
      </div>
      <div class="db-table-wrap"><table class="tbl"><thead><tr>${head}</tr></thead>
        <tbody>${body || `<tr><td colspan="${Math.max(1, cols.length)}">该表还没有数据</td></tr>`}</tbody></table></div>`;
    $$('[data-table]', box).forEach(b => b.onclick = () => {
      view.table = b.dataset.table; view.rows = window.api.dataRows(view.table, 100); draw();
    });
    $('#btnBackup').onclick = () => { window.api.backupDb(); toast('数据库备份已保存', 'ok'); };
    $('#btnRestore').onclick = async () => {
      try {
        const b64 = await window.api.pickDbBase64();
        if (!b64) return;
        const r = window.api.restoreDb(b64);
        if (!r.ok) return faultNotice('备份恢复未执行', r.error || '文件校验未通过',
          '已在替换数据库前中止，当前舞曲和练习记录保持不变。',
          '请选择由本应用「备份数据库」导出的 .db 文件，确认文件没有损坏。');
        toast('备份已恢复', 'ok');
        state.current = null; state.coverCache = {};
        switchView('me');
      } catch (e) {
        faultNotice('备份恢复出错', e.message || '读取文件失败',
          '当前数据库未被替换，原有数据保持原样。',
          '重新选择备份文件，或先备份当前数据再试。');
      }
    };
    $('#btnCsv').onclick = () => {
      const r = window.api.exportCsv(view.table); toast(`已导出 ${r.n} 行 CSV`, 'ok');
    };
  }
  view.rows = window.api.dataRows(view.table, 100);
  return `<div id="dataBox"></div>`;
}
async function renderMe() {
  const cfg = window.api.getConfig();
  const hasKey = (cfg.api_key || '').trim().length > 10;
  const s = window.api.summary();
  const st = await window.api.storageEstimate();
  const usedMb = st.usage ? (st.usage / 1024 / 1024).toFixed(1) : '—';
  const quotaMb = st.quota ? (st.quota / 1024 / 1024).toFixed(0) : '—';
  content.innerHTML = `
    <div class="profile stagger"><div class="avatar">妞</div>
      <div><h2>余妞妞</h2><p>数字经济 2501 · 已练 ${s.totalRounds} 遍 / 连练 ${s.streak} 天</p></div></div>
    <div class="panel stagger"><div class="panel-h"><h3>${I.palette(16)} 外观与练习偏好</h3></div>
      <div class="set-item"><div class="set-ico">${state.theme === 'light' ? I.sun(17) : I.moon(17)}</div>
        <div class="set-body"><b>界面主题</b><small>深色舞台 / 浅色练习室</small></div>
        <div class="segmented" style="width:132px"><button id="thDark" class="${state.theme === 'dark' ? 'active' : ''}">深色</button>
          <button id="thLight" class="${state.theme === 'light' ? 'active' : ''}">浅色</button></div></div>
      <div class="set-item"><div class="set-ico">${I.flip(17)}</div>
        <div class="set-body"><b>默认镜像翻转</b><small>跟跳时画面左右反转，和照镜子一致</small></div>
        <button class="switch ${state.mirror ? 'on' : ''}" id="swMirror"></button></div>
      <div class="set-item"><div class="set-ico">${I.gauge(17)}</div>
        <div class="set-body"><b>默认播放速度</b><small>练习室打开时的初始倍速</small></div>
        <select id="cfgSpeed" style="background:var(--surface-2);border:1px solid var(--line-strong);border-radius:9px;padding:7px 9px;font-size:12px">
          ${[0.5, 0.75, 1, 1.25, 1.5].map(v => `<option value="${v}" ${state.speed === v ? 'selected' : ''}>${v}×</option>`).join('')}
        </select></div>
      <div class="set-item"><div class="set-ico">${I.volume(17)}</div>
        <div class="set-body"><b>节拍器音量</b><small>调 0 可静音，只看 1–8 节拍灯</small></div>
        <input type="range" id="cfgVol" min="0" max="1" step="0.1" value="${esc(cfg.metro_volume ?? '0.7')}" style="width:96px;accent-color:var(--accent)"></div>
    </div>
    <div class="panel"><div class="panel-h"><h3>${I.sparkle(16)} AI 动作描述</h3>
      <span class="status-pill ${hasKey ? 'on' : 'off'}">${hasKey ? '真实 AI' : '演示模式'}</span></div>
      <div class="set-row"><label>通义千问 API Key</label>
        <input type="text" id="cfgKey" value="${esc(cfg.api_key || '')}" placeholder="sk-xxxxxxxx（留空用演示数据）">
        <div class="set-hint">Key 只保存在手机本地。不填也能完整走通拆拍流程，动作要点可在练习室里自己改。</div></div>
      <div class=" btn-row"><button class="btn btn-primary btn-sm" id="saveCfg">${I.save(14)} 保存 Key</button>
        <button class="btn btn-sm" id="clearKey">清空</button></div></div>
    <div class="panel"><div class="panel-h"><h3>${I.target(16)} 每周目标与提醒</h3></div>
      <div class="set-row"><label>每周练习目标（遍）</label><input type="number" id="cfgGoal" min="0" max="999" value="${esc(cfg.weekly_goal || '12')}"></div>
      <div class="set-item"><div class="set-ico">${I.bell(17)}</div>
        <div class="set-body"><b>每日练习提醒</b><small>打开应用时若到点还没练会提示</small></div>
        <button class="switch ${cfg.remind_enabled === '1' ? 'on' : ''}" id="swRemind"></button></div>
      <div class="remind-row" style="margin-top:10px"><input type="time" id="cfgRemindTime" value="${esc(cfg.remind_time || '20:00')}">
        <button class="btn btn-sm" id="testNotify">${I.bell(13)} 测试通知</button>
        <button class="btn btn-primary btn-sm" id="saveGoal" style="margin-left:auto">保存</button></div></div>
    <div class="panel"><div class="panel-h"><h3>${I.folder(16)} 数据中心</h3>
      <span class="panel-sub">已用 ${usedMb} MB / ${quotaMb} MB</span></div>
      ${renderDataPanel()}</div>
    <div class="panel"><div class="panel-h"><h3>${I.shield(16)} 容错演示</h3>
      <span class="panel-sub">异常场景自检</span></div>
      <div class="set-item"><div class="set-ico">${I.shield(17)}</div>
        <div class="set-body"><b>一键验证 9 类异常</b><small>输入、文件、存储、网络、数据、边界与打卡状态，演示前后自动比对数据完整性</small></div>
        <button class="btn btn-sm btn-primary" id="goFault">进入</button></div></div>
    <div class="panel"><div class="panel-h"><h3>${I.wave(16)} 关于八拍镜</h3></div>
      <div class="set-hint">手机版 ${esc(window.api.version())} · 把爱豆的舞台直拍拆成八拍动作卡，镜像慢放、逐拍循环、跟拍打卡，都在手机本地完成。</div></div>`;
  $('#thDark').onclick = () => { applyTheme('dark'); window.api.setConfig({ theme: 'dark' }); renderMe(); };
  $('#thLight').onclick = () => { applyTheme('light'); window.api.setConfig({ theme: 'light' }); renderMe(); };
  $('#swMirror').onclick = () => {
    state.mirror = !state.mirror;
    $('#swMirror').classList.toggle('on', state.mirror);
    window.api.setConfig({ mirror_default: state.mirror ? '1' : '0' });
  };
  $('#cfgSpeed').onchange = e => { state.speed = Number(e.target.value); window.api.setConfig({ default_speed: String(state.speed) }); };
  $('#cfgVol').onchange = e => window.api.setConfig({ metro_volume: e.target.value });
  $('#saveCfg').onclick = () => { window.api.setConfig({ api_key: $('#cfgKey').value.trim() }); toast('设置已保存', 'ok'); renderMe(); };
  $('#clearKey').onclick = () => { window.api.setConfig({ api_key: '' }); toast('已清空 Key', 'ok'); renderMe(); };
  let remindOn = cfg.remind_enabled === '1';
  $('#swRemind').onclick = () => { remindOn = !remindOn; $('#swRemind').classList.toggle('on', remindOn); };
  $('#goFault').onclick = () => switchView('fault');
  $('#testNotify').onclick = async () => toast(await window.api.notifyTest() ? '通知已发出' : '当前环境不支持系统通知', 'ok');
  $('#saveGoal').onclick = () => {
    window.api.setConfig({ weekly_goal: Number($('#cfgGoal').value) || 0,
      remind_enabled: remindOn ? '1' : '0', remind_time: $('#cfgRemindTime').value || '20:00' });
    toast('目标与提醒已保存', 'ok');
  };
}

// ---------- 容错演示 ----------
function faultResultHtml(r) {
  const snap = ['videos', 'beats', 'sessions', 'config']
    .map(t => `${t} ${r.before[t].rows}→${r.after[t].rows}`).join(' · ');
  return `<div class="ft-badges">
      <span class="ft-badge ${r.ok ? 'ok' : 'bad'}">${r.ok ? I.check(12) + ' 已按预期处理' : I.warning(12) + ' 未通过'}</span>
      <span class="ft-badge ${r.intact ? 'ok' : 'bad'}">${r.intact ? I.shield(12) + ' 数据完好' : I.warning(12) + ' 数据有变化'}</span>
    </div>
    <div class="ft-detail">${esc(r.detail)}</div>
    <div class="ft-snap">业务表快照 ${esc(snap)}</div>`;
}
function faultCardHtml(c, idx) {
  const r = state.faultResults[c.key];
  return `<div class="panel ft-card ${r ? (r.ok && r.intact ? 'pass' : 'fail') : ''}" id="ftCard-${c.key}">
    <div class="ft-top"><span class="ft-no">${String(idx + 1).padStart(2, '0')}</span>
      <span class="ft-cat">${esc(c.category)}</span>
      <b class="ft-title">${esc(c.title)}</b>
      <button class="btn btn-sm" id="ftBtn-${c.key}">${r ? '重跑' : '运行'}</button></div>
    <div class="ft-meta"><span>触发</span><p>${esc(c.trigger)}</p></div>
    <div class="ft-meta"><span>捕获</span><p>${esc(c.catchAt)}</p></div>
    <div class="ft-meta"><span>预期</span><p>${esc(c.expect)}</p></div>
    <div class="ft-result" id="ftRes-${c.key}">${r ? faultResultHtml(r) : '<span class="ft-idle">未运行 · 点「运行」实机触发异常</span>'}</div>
  </div>`;
}
function updateFaultSummary() {
  const cases = window.api.faultDemoCases();
  const done = cases.filter(c => state.faultResults[c.key]);
  const pass = done.filter(c => state.faultResults[c.key].ok && state.faultResults[c.key].intact);
  const el = $('#ftSummary');
  if (el) el.innerHTML = `已运行 <b>${done.length}</b> / ${cases.length} · 按预期处理 <b>${pass.length}</b> · 数据完整性 <b>${done.length && done.every(c => state.faultResults[c.key].intact) ? '全部通过' : '待检查'}</b>`;
  const btn = $('#faultRunAll');
  if (btn) { btn.disabled = state.faultRunning; btn.textContent = state.faultRunning ? '正在逐项运行…' : '一键运行全部场景'; }
}
async function runFaultCase(key) {
  const btn = $('#ftBtn-' + key), box = $('#ftRes-' + key), card = $('#ftCard-' + key);
  if (btn) btn.disabled = true;
  if (box) box.innerHTML = '<span class="ft-idle">正在触发真实异常并捕获…</span>';
  try {
    const r = await window.api.runFaultDemo(key);
    state.faultResults[key] = r;
    if (box) box.innerHTML = faultResultHtml(r);
    if (card) { card.classList.toggle('pass', r.ok && r.intact); card.classList.toggle('fail', !(r.ok && r.intact)); }
  } catch (e) {
    if (box) box.innerHTML = `<span class="ft-badge bad">${I.warning(12)} 演示异常：${esc(e.message)}</span>`;
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '重跑'; }
    updateFaultSummary();
  }
}
async function runAllFaultCases() {
  if (state.faultRunning) return;
  state.faultRunning = true;
  updateFaultSummary();
  for (const c of window.api.faultDemoCases()) await runFaultCase(c.key);
  state.faultRunning = false;
  updateFaultSummary();
  const cases = window.api.faultDemoCases();
  const allOk = cases.every(c => state.faultResults[c.key]?.ok && state.faultResults[c.key]?.intact);
  toast(allOk ? '9 类异常全部按预期处理，数据完好' : '部分场景未通过，请查看结果卡', allOk ? 'ok' : 'err');
}
async function renderFault() {
  const cases = window.api.faultDemoCases();
  content.innerHTML = `
    <div class="ft-hero stagger"><div class="ft-hero-ico">${I.shield(30)}</div>
      <div class="ft-hero-title">容错演示 · 异常场景自检</div>
      <div class="ft-hero-sub">下面每一项都会真实触发异常，走生产代码的校验、捕获、回滚或降级分支，并在运行前后比对四张业务表的数据快照。演示不会改动你的舞曲和练习记录。</div>
      <button class="btn btn-primary" id="faultRunAll">${I.play(15)} 一键运行全部场景</button>
      <div class="ft-summary" id="ftSummary"></div>
    </div>
    ${cases.map(faultCardHtml).join('')}
    <div class="spark-rule">异常提示统一采用「原因 → 处理 → 建议」三段式，保证不闪退、不留脏数据、可继续操作</div>`;
  $('#faultRunAll').onclick = runAllFaultCases;
  cases.forEach(c => { $('#ftBtn-' + c.key).onclick = () => runFaultCase(c.key); });
  updateFaultSummary();
}

function checkDailyReminder() {
  const cfg = window.api.getConfig();
  if (cfg.remind_enabled !== '1') return;
  const d = new Date();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const key = today + ' ' + cfg.remind_time;
  if (hm >= (cfg.remind_time || '20:00') && state.remindChecked !== key) {
    const has = window.api.listSessions(null).some(x => String(x.practiced_at).startsWith(today));
    if (!has) toast('今天的火花还没续上，挑一支舞跳起来吧', 'err');
    state.remindChecked = key;
  }
}

window.apiReady.then(() => {
  initChrome();
  $$('.dock-item').forEach(b => b.onclick = async () => {
    if (b.dataset.view === 'detail' && !state.current) {
      const vids = await window.api.listVideos();
      const ready = vids.find(v => v.status === 'ready');
      if (ready) await openDetail(ready.id);
      else await switchView('detail');
    } else await switchView(b.dataset.view);
  });
  $('#btnBack').onclick = () => switchView('library');
  $('#fabImport').onclick = doImport;
  $('#btnSearch').onclick = () => {
    const d = $('#searchDrawer'); d.hidden = !d.hidden;
    if (!d.hidden) $('#globalSearch').focus(); else $('#globalSearch').value = '';
    syncBack();
  };
  $('#btnSearchClose').onclick = () => { $('#searchDrawer').hidden = true; $('#globalSearch').value = ''; syncBack(); };
  $('#globalSearch').oninput = e => {
    clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(() => runSearch(e.target.value), 180);
  };
  overlay.onclick = e => { if (e.target === overlay) closeSheet(); };
  switchView('library');
  checkDailyReminder();
  setInterval(checkDailyReminder, 60000);
  // 供原生返回键调用
  window.appBack = () => {
    if (overlay.classList.contains('show')) { closeSheet(); return true; }
    if (!$('#searchDrawer').hidden) { $('#searchDrawer').hidden = true; syncBack(); return true; }
    if (state.view === 'detail') { switchView('library'); return true; }
    if (state.view !== 'library') { switchView('library'); return true; }
    return false;
  };
});
