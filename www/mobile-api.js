/* ================= 八拍镜 · 手机端数据层 =================
   与桌面 preload.js 暴露同一套 window.api 接口，便于复用交互逻辑。
   数据：sql.js(WASM SQLite) 持久化在 localStorage；
   视频与关键帧：IndexedDB Blob 存储；抽帧：HTML5 video + canvas。
   ============================================================ */
(function () {
  'use strict';

  const SCHEMA = `
  CREATE TABLE IF NOT EXISTS videos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    file_path TEXT NOT NULL,
    duration REAL DEFAULT 0,
    bpm REAL,
    status TEXT DEFAULT 'new',
    tags TEXT DEFAULT '',
    cover_path TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE TABLE IF NOT EXISTS beats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id INTEGER NOT NULL,
    beat_index INTEGER NOT NULL,
    start_sec REAL NOT NULL,
    end_sec REAL NOT NULL,
    keyframe_path TEXT DEFAULT '',
    description TEXT DEFAULT '',
    is_hard INTEGER DEFAULT 0,
    note TEXT DEFAULT '',
    mastery INTEGER DEFAULT 0,
    source TEXT DEFAULT 'local',
    FOREIGN KEY (video_id) REFERENCES videos(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id INTEGER NOT NULL,
    practiced_at TEXT NOT NULL,
    rounds INTEGER DEFAULT 1,
    beat_refs TEXT DEFAULT '',
    self_note TEXT DEFAULT '',
    FOREIGN KEY (video_id) REFERENCES videos(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT);
  INSERT OR IGNORE INTO config(key,value) VALUES ('api_key','');
  INSERT OR IGNORE INTO config(key,value) VALUES ('api_provider','qwen');
  INSERT OR IGNORE INTO config(key,value) VALUES ('theme','light');
  INSERT OR IGNORE INTO config(key,value) VALUES ('weekly_goal','12');
  INSERT OR IGNORE INTO config(key,value) VALUES ('remind_enabled','0');
  INSERT OR IGNORE INTO config(key,value) VALUES ('remind_time','20:00');
  `;

  const DASHSCOPE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions';
  const MODEL = 'qwen-vl-max-latest';
  const PROMPT = `你是舞蹈教练，正在帮用户把一段舞台直拍拆成八拍练习卡。
下面给你这一拍的关键帧画面，请用一句话描述这一拍的动作要点
（重心、手臂方向、步伐），只描述动作本身，不要评价，不超过30字。
只输出 JSON，格式：{"description":"..."}`;

  let SQL = null, db = null;
  const progressListeners = [];
  const videoUrlCache = {};

  // ---------- base64 ----------
  function bytesToBase64(bytes) {
    let bin = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(bin);
  }
  function base64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function blobToBase64(blob) {
    return new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(String(r.result).split(',')[1] || '');
      r.onerror = () => rej(r.error || new Error('读取文件失败'));
      r.readAsDataURL(blob);
    });
  }
  function downloadBlob(blob, filename) {
    if (window.BapaimirrorBridge && window.BapaimirrorBridge.saveFile) {
      blobToBase64(blob).then(b64 => {
        try { window.BapaimirrorBridge.saveFile(filename, b64); }
        catch (e) { console.warn('bridge save failed', e); }
      });
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // ---------- IndexedDB 媒体仓库 ----------
  let idb = null;
  function openMediaDb() {
    if (idb) return Promise.resolve(idb);
    return new Promise((res, rej) => {
      const req = indexedDB.open('bapaimirror-media', 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains('blobs')) req.result.createObjectStore('blobs');
      };
      req.onsuccess = () => { idb = req.result; res(idb); };
      req.onerror = () => rej(req.error || new Error('本地媒体库打开失败'));
    });
  }
  async function mediaPut(key, blob) {
    const d = await openMediaDb();
    return new Promise((res, rej) => {
      const tx = d.transaction('blobs', 'readwrite');
      tx.objectStore('blobs').put(blob, key);
      tx.oncomplete = () => res(key);
      tx.onerror = () => rej(tx.error || new Error('保存媒体失败'));
    });
  }
  async function mediaGet(key) {
    const d = await openMediaDb();
    return new Promise((res, rej) => {
      const tx = d.transaction('blobs', 'readonly');
      const r = tx.objectStore('blobs').get(key);
      r.onsuccess = () => res(r.result || null);
      r.onerror = () => rej(r.error);
    });
  }
  async function mediaDel(key) {
    const d = await openMediaDb();
    return new Promise((res, rej) => {
      const tx = d.transaction('blobs', 'readwrite');
      tx.objectStore('blobs').delete(key);
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
  }
  async function clearVideoMedia(videoId) {
    const d = await openMediaDb();
    const prefix = [`video/${videoId}`, `frames/f-${videoId}-`, `frames/cover-${videoId}`];
    return new Promise((res) => {
      const tx = d.transaction('blobs', 'readwrite');
      const store = tx.objectStore('blobs');
      const cur = store.openCursor();
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c) return;
        const k = String(c.key);
        if (k === `video/${videoId}` || k.startsWith(`frames/f-${videoId}-`) ||
            k.startsWith(`frames/cover-${videoId}`) || k.startsWith(`frames/coveropt-${videoId}-`)) {
          c.delete();
        }
        c.continue();
      };
      tx.oncomplete = () => res();
      tx.onerror = () => res();
    });
  }

  // ---------- SQLite ----------
  let inTx = 0;
  function persist() {
    if (inTx) return; // 事务中不能 export，待事务结束后统一落盘
    try { localStorage.setItem('bapaimirror.db', bytesToBase64(db.export())); }
    catch (e) { console.warn('[db] persist failed', e); }
  }
  function all(sql, params = []) {
    const stmt = db.prepare(sql); stmt.bind(params);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    stmt.free();
    return rows;
  }
  function one(sql, params = []) { return all(sql, params)[0] || null; }
  function run(sql, params = []) { db.run(sql, params); persist(); }
  function ymd(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }

  async function init() {
    if (db) return;
    SQL = await initSqlJs({ locateFile: f => 'vendor/' + f });
    const saved = localStorage.getItem('bapaimirror.db');
    db = saved ? new SQL.Database(base64ToBytes(saved)) : new SQL.Database();
    db.run('PRAGMA foreign_keys = ON;');
    db.run(SCHEMA);
    persist();
    await openMediaDb();
  }

  // ---------- 统一前置校验（生产路径与容错演示共用） ----------
  const MAX_VIDEO_BYTES = 250 * 1024 * 1024;
  function assertVideoFile(file) {
    if (!file) throw new Error('没有选择视频，可重新点击导入');
    if (file.size > MAX_VIDEO_BYTES) throw new Error('视频超过 250MB，手机存储可能放不下，请先压缩');
    return true;
  }
  function validateMeta(patch) {
    const errs = [];
    if (patch.title !== undefined && !String(patch.title).trim()) errs.push('舞曲名称不能为空');
    if (patch.bpm !== undefined && patch.bpm !== '' && patch.bpm !== null) {
      const n = Number(patch.bpm);
      if (!isFinite(n) || n < 40 || n > 300) errs.push('默认 BPM 需在 40–300 之间');
    }
    return errs;
  }
  function validateSession(s) {
    const errs = [];
    const r = Number(s.rounds);
    if (!isFinite(r) || r < 1 || r > 999) errs.push('练习遍数需为 1–999 的整数');
    if (s.video_id !== undefined && s.video_id !== null && s.video_id !== 0 &&
        !one('SELECT id FROM videos WHERE id=?', [s.video_id])) errs.push('所选舞曲不存在');
    return errs;
  }

  // ---------- 视频读取与抽帧 ----------
  async function videoObjectUrl(videoId) {
    if (videoUrlCache[videoId]) return videoUrlCache[videoId];
    const blob = await mediaGet(`video/${videoId}`);
    if (!blob) throw new Error('找不到视频文件，可能已被系统清理');
    const url = URL.createObjectURL(blob);
    videoUrlCache[videoId] = url;
    return url;
  }
  function loadVideoAt(url, t) {
    return new Promise((res, rej) => {
      const v = document.getElementById('captureVideo');
      let done = false;
      const finish = (err) => {
        if (done) return; done = true;
        v.removeEventListener('seeked', onSeeked);
        v.removeEventListener('loadeddata', onSeeked);
        v.removeEventListener('error', onErr);
        if (err) rej(err); else res(v);
      };
      const onSeeked = () => finish(null);
      const onErr = () => finish(new Error('视频解码失败，请换一个 MP4 文件试试'));
      v.addEventListener('error', onErr);
      v.addEventListener('seeked', onSeeked);
      v.addEventListener('loadeddata', onSeeked);
      v.muted = true;
      v.playsInline = true;
      if (v.src !== url) v.src = url;
      const seek = () => {
        const target = Math.max(0, Math.min(t, (v.duration || 0) - 0.05));
        try { v.currentTime = target; } catch (e) { finish(null); }
        setTimeout(() => finish(null), 2500);
      };
      if (v.readyState >= 1) seek();
      else v.addEventListener('loadedmetadata', seek, { once: true });
    });
  }
  async function captureFrame(videoId, t, key) {
    const url = await videoObjectUrl(videoId);
    await loadVideoAt(url, t);
    const v = document.getElementById('captureVideo');
    const w = v.videoWidth || 480, h = v.videoHeight || 270;
    const scale = Math.min(1, 480 / w);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    canvas.getContext('2d').drawImage(v, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.78));
    if (!blob) throw new Error('抽帧失败');
    if (key) await mediaPut(key, blob);
    return blob;
  }

  function detectBeats(duration) {
    const beats = [];
    const dur = duration > 0 ? duration : 60;
    const beatLen = 3.2;
    let t = 0, i = 1;
    while (t < dur - 0.5 && i <= 64) {
      const end = Math.min(t + beatLen, dur);
      beats.push({ beat_index: i, start: +t.toFixed(2), end: +end.toFixed(2) });
      t = end; i++;
    }
    if (!beats.length) beats.push({ beat_index: 1, start: 0, end: +dur.toFixed(2) });
    return beats;
  }

  // ---------- AI ----------
  function fallbackDescription(i) {
    const pool = [
      '重心下沉，双臂沿身体中线缓慢推出，注意肩膀放松。',
      '右脚向侧前方迈出，左手上扬至耳边，视线跟随手部。',
      '身体转向右侧，双臂展开画弧，脚步跟上节拍。',
      '下蹲后起身，双手由胸前向上打开，重心回到两脚之间。',
      '左脚点地，右手横扫过头顶，腰腹保持收紧。'
    ];
    return `【演示数据·需手动替换】${pool[(i - 1) % pool.length]}`;
  }
  async function callVL(imageDataUrl, apiKey) {
    const resp = await fetch(DASHSCOPE_URL, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'user', content: [
          { type: 'image_url', image_url: { url: imageDataUrl } },
          { type: 'text', text: PROMPT }
        ] }],
        temperature: 0.2, max_tokens: 200
      }),
      signal: AbortSignal.timeout(20000)
    });
    if (!resp.ok) throw new Error(`AI 接口返回 ${resp.status}`);
    const json = await resp.json();
    const content = json?.choices?.[0]?.message?.content;
    if (!content) throw new Error('AI 返回内容为空');
    const text = Array.isArray(content) ? content.map(c => c.text || '').join('') : String(content);
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) throw new Error('AI 未返回合法 JSON');
    const parsed = JSON.parse(m[0]);
    if (!parsed.description) throw new Error('AI 结果缺少动作描述');
    return String(parsed.description).slice(0, 60);
  }

  // AI 失败降级：与拆拍流程共用，保证不中断
  async function describeBeatWithFallback(imageDataUrl, apiKey, index, forceFail) {
    try {
      if (forceFail) throw new Error('AI 接口超时（模拟网络异常）');
      for (let attempt = 1; attempt <= 2; attempt++) {
        try { return { description: await callVL(imageDataUrl, apiKey), degraded: false }; }
        catch (e) { if (attempt === 2) throw e; }
      }
    } catch (e) {
      const reason = /超时|timeout/i.test(String(e.message)) ? 'AI 接口超时' : 'AI 调用失败';
      return { description: `【${reason}，已手动占位】${fallbackDescription(index)}`,
               degraded: true, error: e.message };
    }
  }

  function emitProgress(current, total, text) {
    progressListeners.forEach(fn => { try { fn({ current, total, text }); } catch (e) {} });
  }

  // ---------- 统计 ----------
  function summary() {
    const totalBeats = one('SELECT COUNT(*) AS n FROM beats')?.n || 0;
    const hardBeats = one('SELECT COUNT(*) AS n FROM beats WHERE is_hard=1')?.n || 0;
    const masteredBeats = one('SELECT COUNT(*) AS n FROM beats WHERE mastery=1')?.n || 0;
    const totalSessions = one('SELECT COUNT(*) AS n FROM sessions')?.n || 0;
    const totalVideos = one('SELECT COUNT(*) AS n FROM videos')?.n || 0;
    const totalRounds = one('SELECT COALESCE(SUM(rounds),0) AS n FROM sessions')?.n || 0;
    const lastPractice = one('SELECT MAX(practiced_at) AS d FROM sessions')?.d || null;
    const byDay = all('SELECT substr(practiced_at,1,10) AS day, COUNT(*) AS n, SUM(rounds) AS rounds FROM sessions GROUP BY day ORDER BY day DESC LIMIT 14');
    const dayMap0 = {};
    byDay.forEach(r => { dayMap0[r.day] = r.rounds || 0; });
    const byDay14 = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(); d.setDate(d.getDate() - i);
      const key = ymd(d);
      byDay14.push({ day: key, label: ['日','一','二','三','四','五','六'][d.getDay()], rounds: dayMap0[key] || 0, today: i === 0 });
    }
    const byVideo = all(`SELECT v.id, v.title,
      (SELECT COUNT(*) FROM beats b WHERE b.video_id=v.id) AS beats,
      (SELECT COUNT(*) FROM beats b WHERE b.video_id=v.id AND b.is_hard=1) AS hard,
      (SELECT COUNT(*) FROM beats b WHERE b.video_id=v.id AND b.mastery=1) AS mastered,
      COUNT(s.id) AS n, COALESCE(SUM(s.rounds),0) AS rounds
      FROM videos v LEFT JOIN sessions s ON s.video_id=v.id GROUP BY v.id ORDER BY n DESC`);
    const dayMap = {};
    all('SELECT substr(practiced_at,1,10) AS day, SUM(rounds) AS rounds FROM sessions GROUP BY day')
      .forEach(r => { dayMap[r.day] = r.rounds || 0; });
    const today = new Date();
    let streak = 0;
    const cursor = new Date(today);
    if (!dayMap[ymd(cursor)]) cursor.setDate(cursor.getDate() - 1);
    while (dayMap[ymd(cursor)]) { streak++; cursor.setDate(cursor.getDate() - 1); }
    const monday = new Date(today);
    monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
    monday.setHours(0, 0, 0, 0);
    const lastMonday = new Date(monday); lastMonday.setDate(lastMonday.getDate() - 7);
    const nextMonday = new Date(monday); nextMonday.setDate(nextMonday.getDate() + 7);
    let thisWeek = 0, lastWeek = 0;
    Object.entries(dayMap).forEach(([day, rounds]) => {
      if (day >= ymd(monday) && day < ymd(nextMonday)) thisWeek += rounds;
      else if (day >= ymd(lastMonday) && day < ymd(monday)) lastWeek += rounds;
    });
    const heatmap = [];
    for (let i = 27; i >= 0; i--) {
      const d = new Date(today); d.setDate(d.getDate() - i);
      heatmap.push({ day: ymd(d), rounds: dayMap[ymd(d)] || 0 });
    }
    return { totalVideos, totalBeats, hardBeats, masteredBeats, totalSessions, totalRounds,
             streak, thisWeek, lastWeek, lastPractice, byDay, byDay14, byVideo, heatmap };
  }

  // ---------- 续火花打卡 ----------
  const SPARK_LEVELS = [
    { min: 0,  name: '未点燃', en: 'DORMANT', cls: 'lv0' },
    { min: 1,  name: '火种',   en: 'SPARK',   cls: 'lv1' },
    { min: 3,  name: '微光',   en: 'GLOW',    cls: 'lv2' },
    { min: 7,  name: '火花',   en: 'BLAZE',   cls: 'lv3' },
    { min: 14, name: '炽焰',   en: 'FLARE',   cls: 'lv4' },
    { min: 30, name: '不灭',   en: 'ETERNAL', cls: 'lv5' }
  ];
  const SPARK_MILESTONES = [
    { days: 3,  name: '连练三天', desc: '火花稳定燃烧' },
    { days: 7,  name: '一周不熄', desc: '练舞成了节奏' },
    { days: 14, name: '两周炽焰', desc: '动作开始长进' },
    { days: 30, name: '月度不灭', desc: '真正成为习惯' },
    { days: 60, name: '六十天之约', desc: '舞台属于你' }
  ];
  function spark() {
    const dayMap = {};
    all('SELECT substr(practiced_at,1,10) AS day, SUM(rounds) AS rounds FROM sessions GROUP BY day')
      .forEach(r => { dayMap[r.day] = r.rounds || 0; });
    const days = Object.keys(dayMap).sort();
    const now = new Date();
    const todayKey = ymd(now);
    const yesterdayKey = ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
    const tomorrowStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const remainingSec = Math.max(0, Math.floor((tomorrowStart - now) / 1000));
    const cursor = new Date(now);
    if (!dayMap[ymd(cursor)]) cursor.setDate(cursor.getDate() - 1);
    let streak = 0;
    while (dayMap[ymd(cursor)]) { streak++; cursor.setDate(cursor.getDate() - 1); }
    if (!dayMap[todayKey] && !dayMap[yesterdayKey]) streak = 0;
    let best = 0, run = 0, prev = null;
    const ONE_DAY = 86400000;
    days.forEach(d => {
      const cur = new Date(d + 'T00:00:00');
      run = (prev && Math.round((cur - prev) / ONE_DAY) === 1) ? run + 1 : 1;
      if (run > best) best = run;
      prev = cur;
    });
    let level = SPARK_LEVELS[0];
    for (const l of SPARK_LEVELS) if (streak >= l.min) level = l;
    const next = SPARK_LEVELS.find(l => l.min > streak) || null;
    const recent28 = [];
    for (let i = 27; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      const key = ymd(d);
      recent28.push({ day: key, rounds: dayMap[key] || 0, today: i === 0, date: d.getDate(), weekday: (d.getDay() + 6) % 7 });
    }
    const milestones = SPARK_MILESTONES.map(m => ({ ...m, got: best >= m.days, current: streak >= m.days }));
    return {
      todayDone: !!dayMap[todayKey], todayRounds: dayMap[todayKey] || 0,
      yesterdayDone: !!dayMap[yesterdayKey], streak, bestStreak: best, totalDays: days.length,
      level, next, milestones, remainingSec,
      remainingText: `${Math.floor(remainingSec / 3600)} 小时 ${String(Math.floor((remainingSec % 3600) / 60)).padStart(2, '0')} 分`,
      recent28, dayMap, levels: SPARK_LEVELS,
      lastPractice: days[days.length - 1] || ''
    };
  }

  // ---------- 搜索 ----------
  function search(q) {
    const kw = String(q || '').trim();
    if (!kw) return [];
    const like = '%' + kw.replace(/[%"_]/g, c => '\\' + c) + '%';
    const out = [];
    all(`SELECT v.id AS video_id, v.title AS video_title, v.tags AS video_tags, b.id AS beat_id, b.beat_index,
                b.description, b.note, b.is_hard, b.mastery, b.keyframe_path
         FROM beats b JOIN videos v ON v.id=b.video_id
         WHERE v.title LIKE ? ESCAPE '\\' OR v.tags LIKE ? ESCAPE '\\' OR b.description LIKE ? ESCAPE '\\' OR b.note LIKE ? ESCAPE '\\'
         ORDER BY v.id, b.beat_index LIMIT 200`, [like, like, like, like]).forEach(r => {
      const field = r.video_title.includes(kw) ? '舞曲名' : (r.video_tags || '').includes(kw) ? '标签'
        : (r.description || '').includes(kw) ? '动作要点' : '我的备注';
      const text = field === '舞曲名' ? r.video_title : field === '动作要点' ? r.description : r.note;
      out.push({ type: 'beat', video_id: r.video_id, video_title: r.video_title,
        beat_id: r.beat_id, beat_index: r.beat_index, field, text: String(text || '').slice(0, 120),
        is_hard: r.is_hard, mastery: r.mastery, keyframe_path: r.keyframe_path });
    });
    all(`SELECT s.id, s.practiced_at, s.self_note, s.rounds, s.video_id, v.title AS video_title
         FROM sessions s JOIN videos v ON v.id=s.video_id
         WHERE s.self_note LIKE ? ESCAPE '\\' ORDER BY s.practiced_at DESC LIMIT 100`, [like])
      .forEach(r => out.push({ type: 'session', video_id: r.video_id, video_title: r.video_title,
        field: '练习反馈', text: String(r.self_note || '').slice(0, 120),
        practiced_at: r.practiced_at, rounds: r.rounds }));
    all(`SELECT id, title, status, tags FROM videos WHERE title LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\' LIMIT 100`, [like, like])
      .forEach(r => out.push({ type: 'video', video_id: r.id, video_title: r.title,
        field: (r.tags || '').includes(kw) ? '标签' : '舞曲', text: r.title, status: r.status }));
    return out;
  }

  // ---------- 导出 ----------
  function exportListText(videoId) {
    const v = one('SELECT * FROM videos WHERE id=?', [videoId]);
    const beats = all('SELECT * FROM beats WHERE video_id=? ORDER BY beat_index', [videoId]);
    const sessions = all('SELECT * FROM sessions WHERE video_id=? ORDER BY practiced_at DESC', [videoId]);
    return [
      `八拍镜 · 动作清单`, `舞曲：${v?.title || ''}`, `生成时间：${new Date().toLocaleString('zh-CN')}`,
      `共 ${beats.length} 个八拍，${sessions.length} 次练习记录`, '',
      ...beats.map(b => `第 ${b.beat_index} 拍（${b.start_sec}s–${b.end_sec}s）${b.is_hard ? ' [难点]' : ''}${b.mastery ? ' [已掌握]' : ''}\n  动作要点：${b.description}\n  我的备注：${b.note || '—'}\n`),
      '练习记录：', ...sessions.map(s => `${s.practiced_at} · ${s.rounds} 遍 · ${s.self_note || ''}`)
    ].join('\n');
  }
  async function exportReportImage(videoId) {
    const v = one('SELECT * FROM videos WHERE id=?', [videoId]);
    const beats = all('SELECT * FROM beats WHERE video_id=? ORDER BY beat_index', [videoId]);
    const W = 720, pad = 28;
    const meas = document.createElement('canvas').getContext('2d');
    meas.font = '14px sans-serif';
    const wrap = (ctx, text, maxW) => {
      const lines = []; let cur = '';
      for (const ch of String(text || '')) {
        if (ctx.measureText(cur + ch).width > maxW) { lines.push(cur); cur = ch; }
        else cur += ch;
      }
      if (cur) lines.push(cur);
      return lines;
    };
    const blocks = [];
    for (const b of beats) {
      const img = b.keyframe_path ? await mediaGet(b.keyframe_path) : null;
      let bitmap = null;
      if (img) {
        try { bitmap = await createImageBitmap(img); } catch (e) {}
      }
      const descLines = wrap(meas, b.description || '', W - pad * 2);
      blocks.push({ b, bitmap, descLines, h: 210 + (bitmap ? 230 : 0) + descLines.length * 22 });
    }
    const totalH = 150 + blocks.reduce((s, x) => s + x.h + 20, 0);
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = totalH;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#0c0e13'; ctx.fillRect(0, 0, W, totalH);
    ctx.fillStyle = '#ff7a4d'; ctx.fillRect(0, 0, W, 4);
    ctx.fillStyle = '#edeef3'; ctx.font = 'bold 26px sans-serif';
    ctx.fillText('八拍镜 · 练习报告', pad, 52);
    ctx.fillStyle = '#939bad'; ctx.font = '15px sans-serif';
    ctx.fillText(`${v?.title || ''} · 共 ${beats.length} 个八拍`, pad, 82);
    ctx.fillText(new Date().toLocaleString('zh-CN'), pad, 108);
    let y = 140;
    for (const item of blocks) {
      ctx.fillStyle = '#14171f'; ctx.fillRect(pad, y, W - pad * 2, item.h);
      ctx.fillStyle = '#ff7a4d'; ctx.font = 'bold 15px sans-serif';
      ctx.fillText(`第 ${item.b.beat_index} 拍 · ${item.b.start_sec}s–${item.b.end_sec}s` +
        (item.b.is_hard ? '  [难点]' : '') + (item.b.mastery ? '  [已掌握]' : ''), pad + 14, y + 26);
      let cy = y + 40;
      if (item.bitmap) {
        const maxW = W - pad * 2 - 28;
        const scale = Math.min(1, maxW / item.bitmap.width);
        const dw = item.bitmap.width * scale, dh = item.bitmap.height * scale;
        ctx.drawImage(item.bitmap, pad + 14, cy, dw, dh);
        cy += dh + 14;
      }
      ctx.fillStyle = '#edeef3'; ctx.font = '14px sans-serif';
      item.descLines.forEach(line => { ctx.fillText(line, pad + 14, cy + 16); cy += 22; });
      if (item.b.note) {
        ctx.fillStyle = '#939bad'; ctx.font = '13px sans-serif';
        wrap(ctx, '备注：' + item.b.note, W - pad * 2 - 28).forEach(line => { ctx.fillText(line, pad + 14, cy + 16); cy += 20; });
      }
      y += item.h + 20;
    }
    const blob = await new Promise(res => canvas.toBlob(res, 'image/png'));
    downloadBlob(blob, `八拍镜-${v?.title || '练习报告'}.png`);
    return '报告图片已导出到下载目录';
  }
  function exportReportHtml(videoId) {
    const v = one('SELECT * FROM videos WHERE id=?', [videoId]);
    const beats = all('SELECT * FROM beats WHERE video_id=? ORDER BY beat_index', [videoId]);
    return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>八拍镜 · ${esc(v?.title || '')}</title>
      <style>body{font-family:sans-serif;background:#0c0e13;color:#edeef3;padding:24px;max-width:760px;margin:auto}
      h1{font-size:22px;color:#ff7a4d} .m{color:#939bad;font-size:12px;margin-bottom:20px}
      .c{background:#14171f;border-radius:10px;padding:14px;margin-bottom:12px;page-break-inside:avoid}
      .t{font-weight:600;color:#ff7a4d;margin-bottom:8px} img{width:100%;border-radius:6px;margin-bottom:8px}
      p{margin:5px 0;font-size:13px} .n{color:#939bad}</style></head><body>
      <h1>八拍镜 · ${esc(v?.title || '')}</h1><div class="m">共 ${beats.length} 个八拍 · ${new Date().toLocaleString('zh-CN')}</div>
      ${beats.map(b => `<div class="c"><div class="t">第 ${b.beat_index} 拍 · ${b.start_sec}s–${b.end_sec}s${b.is_hard ? ' [难点]' : ''}${b.mastery ? ' [已掌握]' : ''}</div>
        ${b.keyframe_path ? `<img src="${b.keyframe_path}">` : ''}<p>${esc(b.description)}</p>${b.note ? `<p class="n">备注：${esc(b.note)}</p>` : ''}</div>`).join('')}
      </body></html>`;
  }

  // ---------- API 实现 ----------
  const api = {
    listVideos: () => all(`SELECT v.*, (SELECT COUNT(*) FROM beats b WHERE b.video_id=v.id) AS beat_count,
                                 (SELECT COUNT(*) FROM beats b WHERE b.video_id=v.id AND b.mastery=1) AS mastered_count,
                                 (SELECT COUNT(*) FROM beats b WHERE b.video_id=v.id AND b.is_hard=1) AS hard_count,
                                 (SELECT COUNT(*) FROM sessions s WHERE s.video_id=v.id) AS session_count,
                                 (SELECT COALESCE(SUM(s.rounds),0) FROM sessions s WHERE s.video_id=v.id) AS total_rounds
                          FROM videos v ORDER BY v.created_at DESC`),
    getVideo: (id) => one('SELECT * FROM videos WHERE id=?', [id]),
    videoUrl: (id) => videoObjectUrl(id),
    allTags: () => {
      const set = new Set();
      all('SELECT tags FROM videos').forEach(r => String(r.tags || '').split(/[,，\s]+/).forEach(t => t && set.add(t)));
      return [...set].slice(0, 24);
    },
    setVideoMeta: (id, patch) => {
      const errs = validateMeta(patch);
      if (errs.length) throw new Error(errs.join('；'));
      const fields = [], vals = [];
      ['title', 'tags', 'bpm'].forEach(k => {
        if (patch[k] !== undefined) { fields.push(`${k}=?`); vals.push(patch[k]); }
      });
      if (!fields.length) return;
      vals.push(id);
      run(`UPDATE videos SET ${fields.join(',')} WHERE id=?`, vals);
      return one('SELECT * FROM videos WHERE id=?', [id]);
    },
    pickVideo: () => new Promise((res) => {
      const input = document.getElementById('videoFile');
      let done = false;
      const finish = (f) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        input.onchange = null;
        input.oncancel = null;
        res(f);
      };
      const timer = setTimeout(() => finish(null), 120000);
      input.value = '';
      input.onchange = () => finish(input.files && input.files[0] ? input.files[0] : null);
      input.oncancel = () => finish(null);
      try { input.click(); } catch (e) { finish(null); }
    }),
    importVideo: (file) => importVideoCore(file),
    renameVideo: (id, title) => run('UPDATE videos SET title=? WHERE id=?', [title, id]),
    deleteVideo: async (id) => {
      run('DELETE FROM beats WHERE video_id=?', [id]);
      run('DELETE FROM sessions WHERE video_id=?', [id]);
      run('DELETE FROM videos WHERE id=?', [id]);
      if (videoUrlCache[id]) { URL.revokeObjectURL(videoUrlCache[id]); delete videoUrlCache[id]; }
      await clearVideoMedia(id);
    },
    splitStart: async (videoId, options = {}) => {
      const v = one('SELECT * FROM videos WHERE id=?', [videoId]);
      if (!v) throw new Error('舞曲不存在');
      const key = (options.apiKey || '').trim();
      const useAI = key.length > 10;
      if (!useAI) emitProgress(0, 1, '未配置 AI Key，使用演示数据拆拍');
      const beats = detectBeats(v.duration);
      const out = [];
      let degraded = false;
      for (let i = 0; i < beats.length; i++) {
        const b = beats[i];
        const kfPath = `frames/f-${videoId}-${b.beat_index}.jpg`;
        let desc = '', source = 'fallback';
        try {
          emitProgress(i + 1, beats.length, `提取第 ${b.beat_index} 拍关键帧`);
          const blob = await captureFrame(videoId, (b.start + b.end) / 2, kfPath);
          if (useAI) {
            const dataUrl = await blobToBase64(blob);
            emitProgress(i + 1, beats.length, `AI 生成第 ${b.beat_index} 拍动作描述`);
            const r = await describeBeatWithFallback('data:image/jpeg;base64,' + dataUrl, key, b.beat_index);
            desc = r.description; source = r.degraded ? 'fallback' : 'ai';
            if (r.degraded) degraded = true;
          } else {
            desc = fallbackDescription(b.beat_index);
          }
        } catch (e) {
          desc = `【关键帧缺失】${fallbackDescription(b.beat_index)}`; degraded = true;
          emitProgress(i + 1, beats.length, `第 ${b.beat_index} 拍抽帧失败，已用占位`);
        }
        out.push({ beat_index: b.beat_index, start_sec: b.start, end_sec: b.end,
                   keyframe_path: kfPath, description: desc, source });
      }
      run('DELETE FROM beats WHERE video_id=?', [videoId]);
      const stmt = 'INSERT INTO beats(video_id,beat_index,start_sec,end_sec,keyframe_path,description,is_hard,mastery,note,source) VALUES(?,?,?,?,?,?,?,?,?,?)';
      out.forEach(b => run(stmt, [videoId, b.beat_index, b.start_sec, b.end_sec, b.keyframe_path,
        b.description, 0, 0, '', b.source]));
      run('UPDATE videos SET status=? WHERE id=?', ['ready', videoId]);
      emitProgress(beats.length, beats.length, '拆拍完成');
      return { ok: true, count: out.length, degraded };
    },
    onSplitProgress: (cb) => { progressListeners.push(cb); return () => {
      const i = progressListeners.indexOf(cb); if (i >= 0) progressListeners.splice(i, 1);
    }; },
    listBeats: (videoId) => all('SELECT * FROM beats WHERE video_id=? ORDER BY beat_index ASC', [videoId]),
    updateBeat: (id, patch) => {
      const fields = [], vals = [];
      ['description', 'is_hard', 'note', 'mastery', 'start_sec', 'end_sec', 'keyframe_path'].forEach(k => {
        if (patch[k] !== undefined) { fields.push(`${k}=?`); vals.push(patch[k]); }
      });
      if (!fields.length) return;
      vals.push(id);
      run(`UPDATE beats SET ${fields.join(',')} WHERE id=?`, vals);
    },
    addBeat: async (videoId, atSec) => {
      const v = one('SELECT * FROM videos WHERE id=?', [videoId]);
      if (!v) throw new Error('舞曲不存在');
      const maxIdx = one('SELECT MAX(beat_index) AS m FROM beats WHERE video_id=?', [videoId])?.m || 0;
      const idx = maxIdx + 1;
      const t = Math.max(0, Math.min(Number(atSec) || 0, (v.duration || 0) - 0.1));
      const kfPath = `frames/f-${videoId}-${idx}-${Date.now()}.jpg`;
      try { await captureFrame(videoId, t, kfPath); } catch (e) { /* 关键帧可选 */ }
      run('INSERT INTO beats(video_id,beat_index,start_sec,end_sec,keyframe_path,description,note,is_hard,mastery,source) VALUES(?,?,?,?,?,?,?,?,?,?)',
        [videoId, idx, +t.toFixed(2), +Math.min(v.duration || t + 3.2, t + 3.2).toFixed(2), kfPath, '', '', 0, 0, 'manual']);
      run("UPDATE videos SET status='ready' WHERE id=?", [videoId]);
      return one('SELECT * FROM beats WHERE id=last_insert_rowid()');
    },
    deleteBeat: (id) => run('DELETE FROM beats WHERE id=?', [id]),
    recaptureBeat: async (beatId, atSec) => {
      const b = one('SELECT * FROM beats WHERE id=?', [beatId]);
      if (!b) throw new Error('动作卡不存在');
      const kfPath = `frames/f-${b.video_id}-${b.beat_index}-${Date.now()}.jpg`;
      await captureFrame(b.video_id, atSec, kfPath);
      run('UPDATE beats SET keyframe_path=? WHERE id=?', [kfPath, beatId]);
      return kfPath;
    },
    beatImage: async (relPath) => {
      if (!relPath) return null;
      try {
        const blob = await mediaGet(relPath);
        if (!blob) return null;
        return await blobToBase64(blob);
      } catch (e) { return null; }
    },
    listSessions: (videoId) => videoId
      ? all('SELECT * FROM sessions WHERE video_id=? ORDER BY practiced_at DESC', [videoId])
      : all('SELECT * FROM sessions ORDER BY practiced_at DESC'),
    addSession: (s) => {
      const errs = validateSession(s);
      if (errs.length) throw new Error(errs.join('；'));
      run('INSERT INTO sessions(video_id,practiced_at,rounds,beat_refs,self_note) VALUES(?,?,?,?,?)',
        [s.video_id, s.practiced_at || new Date().toISOString().slice(0, 16).replace('T', ' '),
         s.rounds || 1, s.beat_refs || '', s.self_note || '']);
      return one('SELECT * FROM sessions WHERE id=last_insert_rowid()');
    },
    deleteSession: (id) => run('DELETE FROM sessions WHERE id=?', [id]),
    sparkCheckIn: (s) => {
      const before = spark();
      const row = api.addSession(s);
      const after = spark();
      return {
        session: row, before, after,
        firstToday: !before.todayDone,
        relit: !before.todayDone && !before.yesterdayDone && after.streak === 1,
        newMilestones: after.milestones.filter(m => m.got && !before.milestones.some(x => x.days === m.days && x.got))
      };
    },
    summary, spark,
    dataInfo: () => {
      const labels = { videos: '舞曲', beats: '动作卡', sessions: '练习记录', config: '设置' };
      return { path: '手机本地存储 · IndexedDB + localStorage',
               size: (localStorage.getItem('bapaimirror.db') || '').length * 0.75,
               tables: ['videos', 'beats', 'sessions', 'config'].map(name => ({
                 name, label: labels[name], rows: one(`SELECT COUNT(*) AS n FROM ${name}`)?.n || 0 })) };
    },
    dataRows: (table, limit = 100) => {
      const allow = ['videos', 'beats', 'sessions', 'config'];
      if (!allow.includes(table)) throw new Error('未知数据表：' + table);
      const order = table === 'config' ? 'key' : 'id';
      return all(`SELECT * FROM ${table} ORDER BY ${order} DESC LIMIT ${Math.min(5000, Math.max(1, Number(limit) || 100))}`);
    },
    backupDb: () => {
      downloadBlob(new Blob([db.export()], { type: 'application/octet-stream' }),
        `bapaimirror-${ymd(new Date())}.db`);
      return { canceled: false };
    },
    pickDbBase64: () => new Promise((res, rej) => {
      if (window.BapaimirrorBridge && window.BapaimirrorBridge.pickDb) {
        window.BapaimirrorBridge.pickDb();
        const start = Date.now();
        const poll = () => {
          const val = window.BapaimirrorBridge.takeDb && window.BapaimirrorBridge.takeDb();
          if (val) return res(val);
          if (Date.now() - start > 90000) return rej(new Error('选择文件超时'));
          setTimeout(poll, 250);
        };
        poll();
        return;
      }
      const input = document.getElementById('dbFile');
      input.value = '';
      input.onchange = () => {
        const f = input.files && input.files[0];
        if (!f) return res(null);
        const r = new FileReader();
        r.onload = () => res(String(r.result).split(',')[1] || '');
        r.onerror = () => rej(r.error || new Error('读取备份失败'));
        r.readAsDataURL(f);
      };
      input.click();
    }),
    restoreDb: (b64) => {
      if (!b64) return { ok: false, error: '没有选择文件' };
      try {
        const bytes = base64ToBytes(b64);
        const test = new SQL.Database(bytes);
        const tables = test.exec("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('videos','beats','sessions','config')");
        test.close();
        if (!tables.length || tables[0].values.length < 3) throw new Error('不是有效的八拍镜备份文件');
        db.close();
        db = new SQL.Database(bytes);
        db.run('PRAGMA foreign_keys = ON;');
        db.run(SCHEMA);
        persist();
        return { ok: true };
      } catch (e) { return { ok: false, error: e.message || '恢复失败' }; }
    },
    storageEstimate: async () => {
      try {
        const e = await navigator.storage.estimate();
        return { usage: e.usage || 0, quota: e.quota || 0 };
      } catch (err) { return { usage: 0, quota: 0 }; }
    },
    exportCsv: (table) => {
      const rows = api.dataRows(table, 5000);
      const cols = rows.length ? Object.keys(rows[0]) : [];
      const csv = '\ufeff' + [cols.join(','),
        ...rows.map(r => cols.map(c => `"${String(r[c] ?? '').replace(/"/g, '""')}"`).join(','))].join('\n');
      downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `bapaimirror-${table}.csv`);
      return { canceled: false, n: rows.length };
    },
    search,
    notifyTest: async () => {
      if (!('Notification' in window)) return false;
      try {
        const p = await Notification.requestPermission();
        if (p === 'granted') { new Notification('八拍镜', { body: '通知已发出，练舞别忘啦' }); return true; }
      } catch (e) {}
      return false;
    },
    coverFrames: async (videoId, count = 8) => {
      const v = one('SELECT * FROM videos WHERE id=?', [videoId]);
      if (!v) return [];
      const dur = v.duration || 30;
      const n = Math.max(3, Math.min(12, Number(count) || 8));
      const out = [];
      for (let i = 0; i < n; i++) {
        const t = Math.max(0.1, Math.min(dur - 0.2, (dur - 0.3) * (i + 0.5) / n));
        const p = `frames/coveropt-${videoId}-${i}.jpg`;
        try { await captureFrame(videoId, t, p); out.push({ path: p, t: +t.toFixed(2) }); }
        catch (e) {}
      }
      return out;
    },
    setCover: async (videoId, relPath) => {
      const blob = await mediaGet(relPath);
      if (!blob) throw new Error('找不到这张候选帧');
      const coverPath = `frames/cover-${videoId}.jpg`;
      await mediaPut(coverPath, blob);
      run('UPDATE videos SET cover_path=? WHERE id=?', [coverPath, videoId]);
      return coverPath;
    },
    exportReport: async (videoId, format) => {
      if (format === 'png') return await exportReportImage(videoId);
      // PDF：生成带内嵌关键帧的报告页，保存到下载目录，打开后可打印或存为 PDF
      const html = exportReportHtml(videoId);
      const beats = all('SELECT keyframe_path FROM beats WHERE video_id=?', [videoId]);
      let filled = html;
      for (const b of beats) {
        if (!b.keyframe_path) continue;
        const b64 = await api.beatImage(b.keyframe_path);
        if (b64) filled = filled.replace(`src="${b.keyframe_path}"`, `src="data:image/jpeg;base64,${b64}"`);
      }
      const v = one('SELECT title FROM videos WHERE id=?', [videoId]);
      downloadBlob(new Blob([filled], { type: 'text/html;charset=utf-8' }), `八拍镜-${v?.title || '练习报告'}.html`);
      return '报告已导出，打开后可选择打印或存为 PDF';
    },
    exportList: (videoId) => {
      const v = one('SELECT title FROM videos WHERE id=?', [videoId]);
      downloadBlob(new Blob([exportListText(videoId)], { type: 'text/plain;charset=utf-8' }),
        `八拍镜-${v?.title || '动作清单'}.txt`);
      return '动作清单已导出到下载目录';
    },
    getConfig: () => { const c = {}; all('SELECT key,value FROM config').forEach(r => c[r.key] = r.value); return c; },
    setConfig: (patch) => {
      Object.entries(patch).forEach(([k, v]) => run('INSERT OR REPLACE INTO config(key,value) VALUES(?,?)', [k, String(v)]));
      return api.getConfig();
    },
    dataDir: () => '手机本地存储（应用私有目录，不上传云端）',
    openDir: () => { /* 手机端无文件管理器路径可打开 */ },
    faultDemoCases: () => FAULT_CASES.map(c => ({ ...c })),
    integritySnapshot,
    runFaultDemo,
    version: () => '2.2.0-mobile'
  };

  // ---------- 容错演示引擎 ----------
  // 全部走生产代码的同一条校验 / 捕获 / 回滚 / 降级路径，演示前后比对业务表快照
  const FAULT_CASES = [
    { key: 'input',    category: '输入容错', title: '空名称与越界参数',
      trigger: '舞曲名称留空、默认 BPM 填 999、练习遍数填 -3',
      catchAt: '前置校验 validateMeta / validateSession',
      expect: '拦截写入并指出具体字段，不产生脏数据' },
    { key: 'oversize', category: '文件容错', title: '超过 250MB 的视频',
      trigger: '选择 260MB 的直拍文件',
      catchAt: '导入前置校验 assertVideoFile',
      expect: '拒绝导入并提示压缩，数据库不留半条记录' },
    { key: 'cancel',   category: '文件容错', title: '取消选文件 / 空选择',
      trigger: '弹出文件选择器后点取消，或直接传空文件',
      catchAt: '导入入口空值判断',
      expect: '正常结束并提示可重试，不卡死、不闪退' },
    { key: 'decode',   category: '文件容错', title: '损坏或不支持的视频',
      trigger: '导入无法解码的伪造 MP4 文件',
      catchAt: 'probeDuration 解码失败 / 超时 + importVideoCore 回滚',
      expect: '完整回滚数据库与媒体文件，无 pending 残留' },
    { key: 'storage',  category: '存储容错', title: '手机存储空间不足',
      trigger: '故障注入：写入媒体文件时抛出 QuotaExceededError',
      catchAt: 'importVideoCore 异常捕获与回滚',
      expect: '回滚并转换为可操作的中文提示，引导清理空间' },
    { key: 'ai',       category: '网络容错', title: 'AI 接口超时或返回异常',
      trigger: '故障注入：视觉模型请求超时',
      catchAt: 'describeBeatWithFallback 降级分支',
      expect: '自动降级为演示占位并标注，拆拍流程继续完成' },
    { key: 'backup',   category: '数据容错', title: '损坏的 .db 备份文件',
      trigger: '恢复一个非 SQLite 的伪造备份',
      catchAt: 'restoreDb 表结构校验',
      expect: '拒绝恢复并给出原因，现有数据保持原样' },
    { key: 'empty',    category: '边界容错', title: '空结果与视频文件丢失',
      trigger: '搜索不存在的关键词、访问已被系统清理的视频',
      catchAt: 'search / videoObjectUrl',
      expect: '返回空结果或明确提示重新导入，不抛未捕获异常' },
    { key: 'spark',    category: '状态容错', title: '重复打卡与断签重燃',
      trigger: '同一天连续记两次练习、清空连续记录后重新打卡',
      catchAt: 'sparkCheckIn / spark 状态计算',
      expect: '同日不重复加天数，断签后重新点燃为 1 天' }
  ];

  function integritySnapshot() {
    const snap = {};
    ['videos', 'beats', 'sessions', 'config'].forEach(t => {
      const rows = all(`SELECT * FROM ${t} ORDER BY 1`);
      let h = 2166136261;
      const str = JSON.stringify(rows);
      for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
      snap[t] = { rows: rows.length, hash: (h >>> 0).toString(16) };
    });
    return snap;
  }

  async function runFaultDemo(key) {
    const meta = FAULT_CASES.find(c => c.key === key);
    if (!meta) throw new Error('未知容错场景：' + key);
    const before = integritySnapshot();
    let detail = '', ok = false, message = '';
    try {
      if (key === 'input') {
        try { api.setVideoMeta(-1, { title: '   ', bpm: 999 }); }
        catch (e) { message = e.message; }
        const errs = validateSession({ video_id: -1, rounds: -3 });
        ok = message.includes('名称') && message.includes('BPM') && errs.length >= 2;
        detail = `表单校验：「${message}」；练习记录校验：「${errs.join('；')}」。两次写入均在落库前被拦截。`;
      } else if (key === 'oversize') {
        try { assertVideoFile({ size: 260 * 1024 * 1024, name: '超长直拍.mp4' }); }
        catch (e) { message = e.message; }
        ok = message.includes('250MB');
        detail = `260MB 文件被拒绝：「${message}」。导入前置校验未进入写库步骤。`;
      } else if (key === 'cancel') {
        try { await api.importVideo(null); } catch (e) { message = e.message; }
        const alive = typeof api.summary().totalVideos === 'number';
        ok = message.includes('没有选择视频') && alive;
        detail = `空选择被捕获为「${message}」，随后统计接口正常响应（${alive ? '正常' : '异常'}），未卡死，可再次点击「+」。`;
      } else if (key === 'decode') {
        const fake = new File([new Uint8Array([0, 0, 0, 0, 0xff, 0xd8, 0xff])], '损坏测试.mp4', { type: 'video/mp4' });
        try { await importVideoCore(fake, { probeTimeout: 1200 }); }
        catch (e) { message = e.message; }
        const pending = one("SELECT COUNT(*) AS n FROM videos WHERE status='pending'")?.n || 0;
        ok = !!message && pending === 0;
        detail = `解码失败提示「${message}」；已回滚临时记录与视频文件，pending 残留 ${pending} 条。`;
      } else if (key === 'storage') {
        const fake = new File(['x'], '存储不足测试.mp4', { type: 'video/mp4' });
        try { await importVideoCore(fake, { injectStorageFailure: true }); }
        catch (e) { message = e.message; }
        const pending = one("SELECT COUNT(*) AS n FROM videos WHERE status='pending'")?.n || 0;
        ok = message.includes('存储空间不足') && pending === 0;
        detail = `捕获 QuotaExceededError 并回滚，提示「${message}」，pending 残留 ${pending} 条。`;
      } else if (key === 'ai') {
        const r = await describeBeatWithFallback('data:image/jpeg;base64,AAAA', '', 1, true);
        message = r.error || '';
        ok = r.degraded && r.description.includes('AI 接口超时') && r.description.includes('占位');
        detail = `捕获「${message}」，自动降级为「${r.description}」，拆拍可继续完成。`;
      } else if (key === 'backup') {
        const r = api.restoreDb(btoa('not-a-sqlite-backup'));
        message = r.error || '';
        ok = !r.ok && !!r.error;
        detail = `校验拒绝：「${message}」。恢复流程在替换数据库前中止，现有数据未受影响。`;
      } else if (key === 'empty') {
        const hits = api.search('不存在的关键词__demo');
        try { await api.videoUrl(2147483647); } catch (e) { message = e.message; }
        const s = api.summary();
        ok = hits.length === 0 && message.includes('找不到视频文件') && typeof s.totalVideos === 'number';
        detail = `搜索返回 ${hits.length} 条（界面显示空状态引导）；丢失视频提示「${message}」，统计模块仍正常返回。`;
      } else if (key === 'spark') {
        const demoVid = one('SELECT id FROM videos ORDER BY id LIMIT 1')?.id || 0;
        if (!demoVid) db.run('PRAGMA foreign_keys = OFF;');
        inTx++;
        db.run('BEGIN TRANSACTION');
        try {
          const r1 = api.sparkCheckIn({ video_id: demoVid, rounds: 2, self_note: '容错演示' });
          const s1 = spark();
          const r2 = api.sparkCheckIn({ video_id: demoVid, rounds: 2, self_note: '容错演示' });
          const s2 = spark();
          db.run('DELETE FROM sessions');
          const r3 = api.sparkCheckIn({ video_id: demoVid, rounds: 1, self_note: '容错演示' });
          ok = !r2.firstToday && s2.streak === s1.streak && r3.relit && r3.after.streak === 1;
          detail = `同日第二次打卡 firstToday=${r2.firstToday}，连练 ${s1.streak}→${s2.streak} 天未叠加；断签后重新点燃=${r3.relit}，连练回到 ${r3.after.streak} 天。演示记录已回滚。`;
        } finally {
          db.run('ROLLBACK');
          inTx--;
          if (!demoVid) db.run('PRAGMA foreign_keys = ON;');
          persist();
        }
      }
    } catch (e) {
      console.error('[faultDemo]', key, e);
      message = e.message || String(e);
      ok = false;
      detail = '演示执行出现未预期异常：' + message;
    }
    const after = integritySnapshot();
    return { ...meta, ok, intact: sameSnap(before, after), detail, message, before, after };
  }

  function sameSnap(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

  function runInsertVideo(file) {
    const title = file.name.replace(/\.[^.]+$/, '').slice(0, 60) || '未命名舞曲';
    run('INSERT INTO videos(title,file_path,duration,bpm,status,tags,cover_path) VALUES(?,?,?,?,?,?,?)',
      [title, 'pending', 0, null, 'new', '', '']);
    return one('SELECT * FROM videos WHERE id=last_insert_rowid()');
  }

  // 视频时长探测：解码失败或超时都不当作成功
  function probeDuration(url, timeoutMs = 6000) {
    return new Promise((resolve, reject) => {
      const v = document.getElementById('captureVideo');
      let settled = false, duration = 0, timer = null;
      const cleanup = () => { clearTimeout(timer); v.onloadedmetadata = null; v.onerror = null; };
      const ok = () => { if (settled) return; settled = true; cleanup(); resolve(duration); };
      const fail = (err) => { if (settled) return; settled = true; cleanup(); reject(err); };
      v.onloadedmetadata = () => { duration = isFinite(v.duration) ? v.duration : 0; ok(); };
      v.onerror = () => fail(new Error('视频格式无法播放，建议用 MP4(H.264)'));
      timer = setTimeout(() => {
        if (v.readyState >= 1 && isFinite(v.duration) && v.duration > 0) { duration = v.duration; ok(); }
        else fail(new Error('视频无法解码，请换一个 MP4(H.264) 文件试试'));
      }, timeoutMs);
      v.src = url;
    });
  }

  // 导入主流程：任何一步异常都完整回滚数据库与媒体文件，不留 pending 半成品
  async function importVideoCore(file, opts = {}) {
    assertVideoFile(file);
    const row = runInsertVideo(file);
    try {
      if (opts.injectStorageFailure) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      await mediaPut(`video/${row.id}`, file);
      run('UPDATE videos SET file_path=? WHERE id=?', [`video/${row.id}`, row.id]);
      const url = await videoObjectUrl(row.id);
      const duration = await probeDuration(url, opts.probeTimeout || 6000);
      const coverPath = `frames/cover-${row.id}.jpg`;
      try { await captureFrame(row.id, Math.min(1, duration / 2), coverPath); }
      catch (e) { /* 封面失败不影响导入 */ }
      run('UPDATE videos SET duration=?, cover_path=? WHERE id=?', [duration, coverPath, row.id]);
      return one('SELECT * FROM videos WHERE id=?', [row.id]);
    } catch (e) {
      try { if (videoUrlCache[row.id]) { URL.revokeObjectURL(videoUrlCache[row.id]); delete videoUrlCache[row.id]; } } catch (_) {}
      try { await mediaDel(`video/${row.id}`); } catch (_) {}
      try { run('DELETE FROM videos WHERE id=?', [row.id]); } catch (_) {}
      if (e && (e.name === 'QuotaExceededError' || /quota|storage/i.test(String(e.message)))) {
        throw new Error('手机存储空间不足，无法保存这段视频，请先清理空间或换更短的视频');
      }
      throw e;
    }
  }

  window.apiReady = init().then(() => { window.api = api; return api; });
})();
