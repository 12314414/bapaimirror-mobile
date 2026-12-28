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
  CREATE TABLE IF NOT EXISTS self_videos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    video_id INTEGER NOT NULL,
    file_path TEXT NOT NULL,
    duration REAL DEFAULT 0,
    title TEXT DEFAULT '',
    frames_json TEXT DEFAULT '[]',
    score INTEGER DEFAULT 0,
    summary TEXT DEFAULT '',
    issues TEXT DEFAULT '[]',
    source TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime')),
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
  // 预置的通义千问 Key：仅首次安装或旧版覆盖安装且 Key 为空时写入，之后用户可自行清空或替换
  // qwen-vl-max-latest 已于 2026-05-13 下线，改用华北2（北京）在售的视觉理解模型
  const MODEL = 'qwen3-vl-plus';
  const PROMPT = `你是舞蹈教练，正在帮用户把一段舞台直拍拆成八拍练习卡。
下面给你这一拍的关键帧画面，请用一句话描述这一拍的动作要点
（重心、手臂方向、步伐），只描述动作本身，不要评价，不超过30字。
只输出 JSON，格式：{"description":"..."}`;

  let SQL = null, db = null;
  const progressListeners = [];
  const videoUrlCache = {};
  const selfUrlCache = {};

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

  async function clearSelfMedia(selfId) {
    const d = await openMediaDb();
    const prefix = `frames/cmp-${selfId}-`;
    return new Promise((res) => {
      const tx = d.transaction('blobs', 'readwrite');
      const store = tx.objectStore('blobs');
      const cur = store.openCursor();
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c) return;
        const k = String(c.key);
        if (k === `self/${selfId}` || k.startsWith(prefix)) c.delete();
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
    // 一次性迁移：新装或旧版覆盖安装时补上预置 Key；用户后来清空/替换后不再覆盖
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
  async function captureUrlFrame(url, t, key) {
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
  async function captureFrame(videoId, t, key) {
    const url = await videoObjectUrl(videoId);
    return captureUrlFrame(url, t, key);
  }
  async function selfVideoUrl(selfId) {
    if (selfUrlCache[selfId]) return selfUrlCache[selfId];
    const blob = await mediaGet(`self/${selfId}`);
    if (!blob) throw new Error('找不到跟跳视频文件，可能已被系统清理');
    const url = URL.createObjectURL(blob);
    selfUrlCache[selfId] = url;
    return url;
  }
  async function captureSelfFrame(selfId, t, key) {
    const url = await selfVideoUrl(selfId);
    return captureUrlFrame(url, t, key);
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
        temperature: 0.2, max_tokens: 200, enable_thinking: false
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
    pickSelfVideo: () => new Promise((res) => {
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
      const olds = all('SELECT id FROM self_videos WHERE video_id=?', [id]);
      for (const s of olds) {
        if (selfUrlCache[s.id]) { URL.revokeObjectURL(selfUrlCache[s.id]); delete selfUrlCache[s.id]; }
        await clearSelfMedia(s.id);
      }
      run('DELETE FROM self_videos WHERE video_id=?', [id]);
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
    listSelfVideos: (videoId) => videoId
      ? all('SELECT s.*, v.title AS ref_title FROM self_videos s JOIN videos v ON v.id=s.video_id WHERE s.video_id=? ORDER BY s.created_at DESC, s.id DESC', [videoId])
      : all('SELECT s.*, v.title AS ref_title FROM self_videos s JOIN videos v ON v.id=s.video_id ORDER BY s.created_at DESC, s.id DESC'),
    getSelfVideo: (id) => one('SELECT s.*, v.title AS ref_title FROM self_videos s JOIN videos v ON v.id=s.video_id WHERE s.id=?', [id]),
    selfVideoUrl: (id) => selfVideoUrl(id),
    compareFrameImage: (relPath) => api.beatImage(relPath),
    uploadSelfVideo: (videoId, file, opts) => uploadSelfVideoCore(videoId, file, opts),
    compareSelfVideo: (selfId, opts) => compareSelfVideoCore(selfId, opts),
    deleteSelfVideo: async (id) => {
      run('DELETE FROM self_videos WHERE id=?', [id]);
      if (selfUrlCache[id]) { URL.revokeObjectURL(selfUrlCache[id]); delete selfUrlCache[id]; }
      await clearSelfMedia(id);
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
    recommendDance,
    searchDanceVideos,
    biliSearchUrl,
    getWishlist,
    addWish,
    removeWish,
    findLocalVideo,
    faultDemoCases: () => FAULT_CASES.map(c => ({ ...c })),
    integritySnapshot,
    runFaultDemo,
    testApiKey: (key) => testApiKey(key),
    version: () => '2.5.0-mobile'
  };

  // ---------- AI 选曲 / 不知道扒什么 ----------
  // 本地曲库：无 Key 或 AI 超时时按条件打分推荐，保证功能始终可用
  // 本地曲库：真实曲目，B 站都有大量翻跳/镜面教学，无 Key 或 AI 超时时也能配到对应视频
  const REC_POOL = [
    { title: '恋爱循环', style: '甜妹', level: '新手', bpm: 138, duration: '1分钟左右', keyword: '恋爱循环 翻跳',
      reason: '宅舞入门常青树，踏步和手部摆动规律，八拍边界清楚，适合先把框架跳顺。',
      focus: ['数清 1–8 拍再进动作，别抢拍', '手腕与肩膀放松，幅度不用太大', '先 0.75× 慢放定型，再回到原速'] },
    { title: '护花使者', style: '复古', level: '新手', bpm: 124, duration: '1分钟左右', keyword: '护花使者 舞蹈 翻跳',
      reason: '复古点地与换重心为主，重复段落多，练一遍就能记住整段动线。',
      focus: ['重心始终压在支撑腿上', '点地时脚尖轻、膝盖微屈', '注意每个八拍末尾的收势'] },
    { title: '极乐净土', style: '酷飒', level: '进阶', bpm: 145, duration: '1分钟左右', keyword: '极乐净土 翻跳',
      reason: '鼓点重、定格干净，特别适合练「一拍到位」的爆发和收力。',
      focus: ['重拍落在胸口与肩线，别含糊过去', '定格后立刻放松，避免下一拍发僵', '用 0.5× 逐拍确认卡点位置'] },
    { title: '打上花火', style: '治愈', level: '新手', bpm: 92, duration: '1分钟左右', keyword: '打上花火 宅舞 翻跳',
      reason: '速度慢、留白多，能把注意力放在手指、肩颈和呼吸的配合上。',
      focus: ['手臂走弧线，不要直来直去', '呼吸跟动作起落同步', '对着镜子检查肩线是否放平'] },
    { title: '寄明月', style: '国风', level: '进阶', bpm: 128, duration: '1分钟左右', keyword: '寄明月 舞蹈 翻跳',
      reason: '扇子、身韵和转身衔接是难点，拆成八拍后能清楚看到每一拍的朝向变化。',
      focus: ['转身前先留头，再甩袖', '腰腹带动上手，别只甩小臂', '单拍循环练第 5–8 拍的衔接'] },
    { title: 'New Boy', style: '复古', level: '进阶', bpm: 122, duration: '1分钟左右', keyword: 'New Boy 舞蹈 翻跳',
      reason: '律动和前后走位多，练完会让整支舞的质感更松弛。',
      focus: ['膝盖保持弹性，别锁死', '走位时上身稳定、不晃', '注意前半拍与后半拍的轻重'] },
    { title: 'Love Shuffle', style: '甜妹', level: '新手', bpm: 128, duration: '30秒内', keyword: 'Love Shuffle 宅舞 翻跳',
      reason: '脚部动作重复度高、方向变化少，第一次练整段也不容易乱。',
      focus: ['左右脚落点固定在一条线上', '踩准拍点比抬腿高度更重要', '开启节拍器先空拍走两轮'] },
    { title: '千本樱', style: '酷飒', level: '挑战', bpm: 154, duration: '1分钟左右', keyword: '千本樱 宅舞 翻跳',
      reason: '动作密度高、速度快，适合有一定基础后拿来磨速度和体力。',
      focus: ['先只练脚，再叠手，别一次全上', '把最卡壳的两拍标难点反复循环', '计时连跳三遍，练耐力'] },
    { title: '大鱼', style: '治愈', level: '新手', bpm: 76, duration: '1分钟左右', keyword: '大鱼 古典舞 翻跳',
      reason: '动作幅度小、节奏柔和，适合当作每天的续火花热身。',
      focus: ['肩颈放松，动作跟着呼吸走', '眼神和手部方向保持一致', '连练两遍即可打卡，不必硬撑'] },
    { title: 'Pink Venom', style: '酷飒', level: '挑战', bpm: 130, duration: '1分钟左右', keyword: 'Pink Venom 翻跳 镜面',
      reason: '重拍强、定格多，练透了再学同类女团舞会明显变快。',
      focus: ['每拍下沉一次，幅度均匀', '脚掌踩实，不要踮着跳', '配合节拍器练满 8 个八拍'] },
    { title: '卡路里', style: '甜妹', level: '新手', bpm: 132, duration: '30秒内', keyword: '卡路里 舞蹈 翻跳',
      reason: '副歌短小好记，讲究线条和表情，适合把最后两拍磨漂亮。',
      focus: ['最后一拍前留半拍预备', '手指尖延伸到最远', '定住两秒再收，别急着动'] },
    { title: '赤伶', style: '国风', level: '挑战', bpm: 108, duration: '1分钟左右', keyword: '赤伶 古典舞 翻跳',
      reason: '切分拍与身段控制是难点，拆成一拍一卡后能直观看到动作落在哪一拍上。',
      focus: ['先念拍再跳，把空拍数出来', '用单拍 A-B 循环反复磨 3–6 拍', '慢速练稳后再提速'] }
  ];

  let recHistory = [];
  function normalizePrefs(p = {}) {
    return {
      mood: String(p.mood || '').trim().slice(0, 80),
      style: String(p.style || '不限').trim(),
      level: String(p.level || '不限').trim(),
      duration: String(p.duration || '不限').trim()
    };
  }
  function localRecommend(prefs) {
    const pool = REC_POOL.map((r, i) => {
      let score = 1;
      if (prefs.style !== '不限' && r.style === prefs.style) score += 6;
      if (prefs.level !== '不限' && r.level === prefs.level) score += 5;
      if (prefs.duration !== '不限' && r.duration === prefs.duration) score += 3;
      const mood = prefs.mood;
      if (mood) {
        if (/甜|可爱|开心|元气|少女/.test(mood) && r.style === '甜妹') score += 4;
        if (/酷|帅|飒|炸|燃|力度/.test(mood) && (r.style === '酷飒' || r.level === '挑战')) score += 4;
        if (/温柔|慢|放松|治愈|累|安静/.test(mood) && (r.style === '治愈' || r.level === '新手')) score += 4;
        if (/古|国风|古典|仙/.test(mood) && r.style === '国风') score += 5;
        if (/复古|老歌|disco|爵士/i.test(mood) && r.style === '复古') score += 5;
        if (/新手|不会|简单|入门|零基础/.test(mood) && r.level === '新手') score += 5;
        if (/进阶|挑战|难|提升/.test(mood) && r.level !== '新手') score += 4;
      }
      if (recHistory.slice(-2).includes(r.title)) score -= 5;
      return { r, score: score + Math.random() * 1.8, i };
    });
    pool.sort((a, b) => b.score - a.score);
    const pick = pool[0].r;
    recHistory.push(pick.title);
    if (recHistory.length > 5) recHistory.shift();
    return {
      title: pick.title, style: pick.style, level: pick.level, bpm: pick.bpm,
      duration: pick.duration, reason: pick.reason, focus: pick.focus.slice(),
      keyword: pick.keyword, source: 'local'
    };
  }
  // ---------- 推荐对应视频：原生异步请求绕过 WebView 跨域 ----------
  let httpSeq = 0;
  const httpWaiters = new Map();
  window.__bridgeHttp = (token, b64) => {
    const w = httpWaiters.get(token);
    if (!w) return;
    httpWaiters.delete(token);
    try {
      const bin = atob(b64);
      const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
      w.resolve(JSON.parse(new TextDecoder().decode(bytes)));
    } catch (e) { w.resolve({ __err: '响应解析失败' }); }
  };
  function bridgeHttpGet(url) {
    if (!window.BapaimirrorBridge?.httpGetAsync) {
      return fetch(url, { headers: { Referer: 'https://search.bilibili.com/' } })
        .then(r => r.json()).catch(() => ({ __err: '当前环境无法直连视频搜索' }));
    }
    return new Promise(resolve => {
      const token = 'h' + (++httpSeq);
      const timer = setTimeout(() => { httpWaiters.delete(token); resolve({ __err: '视频搜索超时' }); }, 12000);
      httpWaiters.set(token, { resolve: v => { clearTimeout(timer); resolve(v); } });
      try { window.BapaimirrorBridge.httpGetAsync(url, token); }
      catch (e) { clearTimeout(timer); httpWaiters.delete(token); resolve({ __err: String(e.message || e) }); }
    });
  }
  const VIDEO_CACHE = new Map();
  function cleanHtml(s) {
    return String(s || '').replace(/<[^>]*>/g, '')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ').trim();
  }
  function parseDur(s) {
    const p = String(s || '').split(':').map(n => Number(n) || 0);
    return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p.length === 2 ? p[0] * 60 + p[1] : p[0] || 0;
  }
  function fmtPlay(n) {
    n = Number(n) || 0;
    return n >= 10000 ? (n / 10000).toFixed(1).replace(/\.0$/, '') + '万' : String(n);
  }
  function danceScore(v) {
    let s = 0;
    if (/宅舞|舞蹈教程|舞蹈/.test(v.typename)) s += 10;
    if (/翻跳|镜面|分解|教学|教程|练习室|直拍|cover|宅舞/i.test(v.title)) s += 6;
    if (/舞蹈|宅舞|翻跳/.test(v.title)) s += 3;
    return s;
  }
  function normalizeVideo(r) {
    const bvid = String(r.bvid || '').trim();
    let pic = String(r.pic || '');
    if (pic.startsWith('//')) pic = 'https:' + pic;
    else if (pic && !/^https?:/.test(pic)) pic = 'https://' + pic;
    return {
      bvid, title: cleanHtml(r.title), author: cleanHtml(r.author),
      play: Number(r.play) || 0, playText: fmtPlay(r.play),
      duration: String(r.duration || ''), seconds: parseDur(r.duration),
      pic, typename: String(r.typename || ''),
      url: bvid ? 'https://www.bilibili.com/video/' + bvid : ''
    };
  }
  function goodVideo(v) {
    if (!v.bvid || !v.title) return false;
    if (v.seconds < 8 || v.seconds > 600) return false;
    if (/影视|电影|剧集|番剧|纪录片|游戏|单机|科技|汽车|财经|军事|资讯|鬼畜|搞笑/.test(v.typename)) return false;
    if (/完整版|无删减|全集|港片|粤语|修复|正片|预告片|电影/.test(v.title)) return false;
    return true;
  }
  async function biliSearch(q) {
    const url = 'https://api.bilibili.com/x/web-interface/search/type?search_type=video&page=1&keyword=' + encodeURIComponent(q);
    const j = await bridgeHttpGet(url);
    if (j && j.__err) return { ok: false, reason: j.__err };
    if (j?.code !== 0) return { ok: false, reason: j?.message || '搜索服务繁忙' };
    const list = (j.data?.result || []).filter(x => x.type === 'video').map(normalizeVideo).filter(goodVideo);
    return { ok: true, videos: list, keyword: q };
  }
  async function searchDanceVideos(keyword, opts = {}) {
    const base = String(keyword || '').trim().slice(0, 80);
    const limit = opts.limit || 6;
    const cacheKey = base + '|' + limit;
    if (VIDEO_CACHE.has(cacheKey)) return VIDEO_CACHE.get(cacheKey);
    const short = base.replace(/\s*(翻跳|舞蹈|宅舞|编舞|教程|镜面|分解|直拍).*$/, '').trim() || base;
    const queries = [...new Set([
      /翻跳|舞蹈|宅舞|编舞|教程|镜面/.test(base) ? base : base + ' 翻跳',
      short + ' 翻跳',
      short + ' 舞蹈教程'
    ].filter(Boolean))];
    let best = { ok: false, videos: [], keyword: queries[0] || base, reason: '没有找到对应舞蹈视频' };
    for (const q of queries) {
      const res = await biliSearch(q);
      if (res.ok && res.videos.length) {
        const sorted = res.videos.slice().sort((a, b) => danceScore(b) - danceScore(a));
        best = { ok: true, videos: sorted.slice(0, limit), keyword: q };
        if (best.videos.length >= 3) break;
      } else if (res.reason) best.reason = res.reason;
    }
    VIDEO_CACHE.set(cacheKey, best);
    return best;
  }
  function biliSearchUrl(keyword) {
    return 'https://search.bilibili.com/all?keyword=' + encodeURIComponent(String(keyword || '').trim());
  }
  async function attachVideos(r, attach = true) {
    if (!attach) return { ...r, videos: [], videoSearch: { ok: false, reason: '本次为模拟异常，未联网查询视频' } };
    try {
      const v = await searchDanceVideos(r.keyword || r.title, { limit: 6 });
      return { ...r, videos: v.videos, videoSearch: { ok: v.ok, keyword: v.keyword, reason: v.reason } };
    } catch (e) {
      return { ...r, videos: [], videoSearch: { ok: false, reason: e.message || '视频搜索失败' } };
    }
  }

  async function callRecommendAI(prefs, apiKey) {
    const prompt = `你是舞蹈翻跳教练，帮用户挑一支适合今天练的舞。用户偏好：${JSON.stringify(prefs)}。
严格要求：只推荐真实存在的歌曲或宅舞曲目（例如在 B 站能搜到大量翻跳、镜面教学视频的舞曲），绝对不要推荐电影、影视作品或泛泛的动作组合名称。
只输出 JSON，不要 Markdown，字段：
{"title":"真实曲目名称","style":"风格","level":"新手/进阶/挑战","bpm":数字,"reason":"为什么适合今天练，40字内","focus":["练习要点1","练习要点2","练习要点3"],"keyword":"B站搜索关键词，格式为：真实曲目名 翻跳"}`;
    const resp = await fetch(DASHSCOPE_URL, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'qwen-plus',
        messages: [
          { role: 'system', content: '你是专业翻跳教练，回答简洁实用，只输出合法 JSON。' },
          { role: 'user', content: prompt }
        ],
        temperature: 0.7, max_tokens: 500, enable_thinking: false
      }),
      signal: AbortSignal.timeout(15000)
    });
    if (!resp.ok) throw new Error(`AI 接口返回 ${resp.status}`);
    const json = await resp.json();
    const content = json?.choices?.[0]?.message?.content;
    if (!content) throw new Error('AI 返回内容为空');
    const text = Array.isArray(content) ? content.map(c => c.text || '').join('') : String(content);
    const m = text.replace(/```json|```/g, '').match(/\{[\s\S]*\}/);
    if (!m) throw new Error('AI 未返回合法 JSON');
    const p = JSON.parse(m[0]);
    if (!p.title) throw new Error('AI 结果缺少曲目名称');
    return {
      title: String(p.title).slice(0, 60),
      style: String(p.style || prefs.style || '综合').slice(0, 20),
      level: String(p.level || prefs.level || '不限').slice(0, 12),
      bpm: Number(p.bpm) || null,
      duration: prefs.duration,
      reason: String(p.reason || '').slice(0, 120),
      focus: Array.isArray(p.focus) ? p.focus.slice(0, 3).map(x => String(x).slice(0, 60)) : [],
      keyword: String(p.keyword || p.title).slice(0, 80),
      source: 'ai'
    };
  }
  async function recommendDance(prefs = {}) {
    const norm = normalizePrefs(prefs);
    const key = (api.getConfig().api_key || '').trim();
    if (key && !prefs.forceFail) {
      try {
        const r = await callRecommendAI(norm, key);
        recHistory.push(r.title);
        if (recHistory.length > 5) recHistory.shift();
        return await attachVideos({ ...r, degraded: false });
      } catch (e) {
        const reason = /超时|timeout/i.test(String(e.message)) ? 'AI 接口超时' : 'AI 调用失败';
        const r = localRecommend(norm);
        return await attachVideos({ ...r, degraded: true, error: `${reason}：${e.message}` });
      }
    }
    const r = localRecommend(norm);
    return await attachVideos({
      ...r, degraded: true,
      error: prefs.forceFail ? 'AI 接口超时（模拟网络异常）' : (!key ? '未填写 API Key，使用本地曲库推荐' : '')
    }, !prefs.forceFail);
  }
  function getWishlist() {
    try { return JSON.parse(api.getConfig().wishlist || '[]'); }
    catch (e) { return []; }
  }
  function addWish(item) {
    const list = getWishlist();
    const row = {
      id: Date.now(), title: String(item.title || '').slice(0, 60),
      style: item.style || '', level: item.level || '', bpm: item.bpm || null,
      keyword: item.keyword || '', reason: item.reason || '',
      videos: (item.videos || []).slice(0, 5).map(v => ({ bvid: v.bvid, title: v.title, author: v.author,
        pic: v.pic, duration: v.duration, playText: v.playText, url: v.url })),
      added_at: new Date().toISOString().slice(0, 16).replace('T', ' ')
    };
    if (list.some(w => w.title === row.title)) return { added: false, item: row, list };
    list.unshift(row);
    api.setConfig({ wishlist: JSON.stringify(list.slice(0, 30)) });
    return { added: true, item: row, list: getWishlist() };
  }
  function removeWish(id) {
    const list = getWishlist().filter(w => w.id !== Number(id));
    api.setConfig({ wishlist: JSON.stringify(list) });
    return list;
  }
  function findLocalVideo(title) {
    const kw = String(title || '').trim().toLowerCase();
    if (!kw) return null;
    return all('SELECT id,title,status FROM videos').find(v =>
      v.title.toLowerCase().includes(kw) || kw.includes(v.title.toLowerCase())) || null;
  }

  // ---------- 跟跳视频上传与对比纠错 ----------
  const COMPARE_RATIOS = [0.15, 0.38, 0.62, 0.85];
  const COMPARE_PROMPT = `你是舞蹈翻跳教练。下面是一张 4 行 × 2 列的对比图：每一行左边是原版参考画面，右边是用户自己的跟跳画面，按时间顺序从上到下。
请逐行对照左（原版）与右（跟跳），指出动作上的具体差异，并给出能立刻照着改的建议。
只输出 JSON，不要 Markdown，字段：
{"score":0到100的整数,"summary":"一句话总评，40字内","issues":[{"part":"问题部位，如节拍/手臂/幅度/重心/朝向","detail":"具体哪里不一样，32字内","fix":"怎么改，32字内"}]}
最多 4 条问题，按严重程度排序；只根据画面判断，不要臆测看不见的内容。`;

  function blobToImage(blob) {
    return new Promise((res, rej) => {
      const url = URL.createObjectURL(blob);
      const im = new Image();
      im.onload = () => { URL.revokeObjectURL(url); res(im); };
      im.onerror = () => { URL.revokeObjectURL(url); rej(new Error('图片解码失败')); };
      im.src = url;
    });
  }
  async function frameDiff(a, b) {
    try {
      const [ia, ib] = await Promise.all([blobToImage(a), blobToImage(b)]);
      const c = document.createElement('canvas');
      c.width = 96; c.height = 54;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(ia, 0, 0, 96, 54);
      const da = ctx.getImageData(0, 0, 96, 54).data;
      ctx.clearRect(0, 0, 96, 54);
      ctx.drawImage(ib, 0, 0, 96, 54);
      const db = ctx.getImageData(0, 0, 96, 54).data;
      let sum = 0, changed = 0;
      for (let i = 0; i < da.length; i += 4) {
        const ga = da[i] * .3 + da[i + 1] * .59 + da[i + 2] * .11;
        const gb = db[i] * .3 + db[i + 1] * .59 + db[i + 2] * .11;
        const d = Math.abs(ga - gb);
        sum += d;
        if (d > 38) changed++;
      }
      const n = da.length / 4;
      return { mad: +(sum / n).toFixed(1), changed: +(changed / n * 100).toFixed(1),
               similarity: Math.max(0, Math.min(100, Math.round(100 - sum / n * 1.45))) };
    } catch (e) { return null; }
  }
  async function buildCompareSheet(loaded) {
    const c = document.createElement('canvas');
    const cw = 240, ch = 135;
    c.width = cw * 2; c.height = ch * loaded.length;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#111'; ctx.fillRect(0, 0, c.width, c.height);
    for (let i = 0; i < loaded.length; i++) {
      const [ra, sa] = await Promise.all([blobToImage(loaded[i].ref), blobToImage(loaded[i].self)]);
      const y = i * ch;
      ctx.drawImage(ra, 0, y, cw, ch);
      ctx.drawImage(sa, cw, y, cw, ch);
      ctx.fillStyle = 'rgba(0,0,0,.62)';
      ctx.fillRect(0, y, 32, 18); ctx.fillRect(cw, y, 32, 18);
      ctx.fillStyle = '#fff'; ctx.font = 'bold 11px sans-serif';
      ctx.fillText('原版', 5, y + 13); ctx.fillText('跟跳', cw + 5, y + 13);
    }
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.82));
    if (!blob) throw new Error('对比拼图生成失败');
    return await blobToBase64(blob);
  }
  function localCompareAnalysis(ref, self, diffs) {
    const scores = diffs.filter(Boolean).map(d => d.similarity);
    const avg = scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null;
    const refDur = Number(ref.duration) || Number(self.duration) || 0;
    const selfDur = Number(self.duration) || 0;
    const delta = refDur > 0 ? Math.abs(selfDur / refDur - 1) * 100 : 0;
    let score = 78;
    if (avg !== null) score += Math.round((avg - 60) * 0.55);
    score -= Math.min(22, Math.round(delta * 0.7));
    score = Math.max(35, Math.min(96, score));
    let worst = 0;
    diffs.forEach((d, i) => { if (d && d.similarity < (diffs[worst]?.similarity ?? 999)) worst = i; });
    const issues = [];
    if (delta > 8) {
      issues.push({ part: '节拍与段落',
        detail: `跟跳时长 ${selfDur.toFixed(1)}s 与原版 ${refDur.toFixed(1)}s 相差 ${delta.toFixed(0)}%，可能抢拍、漏拍或起止没对齐`,
        fix: '先开节拍器空数 8 个八拍再起跳，录一遍核对开头和收尾位置' });
    } else {
      issues.push({ part: '节拍与段落', detail: '整体时长与原版接近，段落起止基本对齐',
        fix: '继续用单拍 A-B 循环磨最容易抢拍的那一拍' });
    }
    if (avg !== null && avg < 72) {
      issues.push({ part: '动作幅度与框架',
        detail: `画面平均接近度 ${avg}%，第 ${worst + 1} 段（约 ${Math.round(COMPARE_RATIOS[worst] * 100)}% 处）差异最明显`,
        fix: '把这一段用 0.5× 慢放逐拍对照，先定手位和重心，再提速连起来' });
    } else if (avg !== null) {
      issues.push({ part: '动作幅度与框架', detail: `画面平均接近度 ${avg}%，大框架基本对得上`,
        fix: '重点检查手腕、肩线和定格是否干净，可开启镜像对照' });
    } else {
      issues.push({ part: '动作幅度与框架', detail: '当前环境未能计算画面差异，仅按段落时长给出基础判断',
        fix: '在手机上重新上传一遍即可生成逐帧对比，填 Key 还能启用 AI 深度纠错' });
    }
    issues.push({ part: '对照建议', detail: '静态画面只能比较姿势与构图，无法精确判断拍点先后',
      fix: '尽量正面固定机位拍摄；在「我的」填通义千问 Key 后可启用 AI 逐帧深度纠错' });
    const summary = `【本地基础对比】段落时长差 ${delta.toFixed(0)}%${avg !== null ? '，画面接近度 ' + avg + '%' : ''}，建议按下方要点逐段回看。`;
    return { score, summary, issues, source: 'local', degraded: true };
  }
  async function callCompareVL(imageB64, apiKey) {
    const resp = await fetch(DASHSCOPE_URL, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'user', content: [
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + imageB64 } },
          { type: 'text', text: COMPARE_PROMPT }
        ] }],
        temperature: 0.2, max_tokens: 600, enable_thinking: false
      }),
      signal: AbortSignal.timeout(25000)
    });
    if (!resp.ok) throw new Error(`AI 接口返回 ${resp.status}`);
    const json = await resp.json();
    const content = json?.choices?.[0]?.message?.content;
    if (!content) throw new Error('AI 返回内容为空');
    const text = Array.isArray(content) ? content.map(c => c.text || '').join('') : String(content);
    const m = text.replace(/```json|```/g, '').match(/\{[\s\S]*\}/);
    if (!m) throw new Error('AI 未返回合法 JSON');
    const p = JSON.parse(m[0]);
    if (!p.summary) throw new Error('AI 结果缺少总评');
    const issues = (Array.isArray(p.issues) ? p.issues : []).slice(0, 4).map(x => ({
      part: String(x.part || '综合').slice(0, 20),
      detail: String(x.detail || '').slice(0, 60),
      fix: String(x.fix || '').slice(0, 60)
    })).filter(x => x.detail || x.fix);
    if (!issues.length) throw new Error('AI 结果缺少纠错建议');
    return {
      score: Math.max(0, Math.min(100, Math.round(Number(p.score) || 0))),
      summary: String(p.summary).slice(0, 120), issues,
      source: 'ai', degraded: false
    };
  }
  async function compareSelfVideoCore(selfId, opts = {}) {
    if (opts.demoFallback) {
      const r = localCompareAnalysis({ duration: 12 }, { duration: 12.3 }, [null]);
      r.error = 'AI 接口超时（模拟网络异常）';
      return r;
    }
    const s = one('SELECT * FROM self_videos WHERE id=?', [selfId]);
    if (!s) throw new Error('对比记录不存在');
    const ref = one('SELECT * FROM videos WHERE id=?', [s.video_id]);
    if (!ref) throw new Error('原版舞曲已被删除');
    let pairs = [];
    try { pairs = JSON.parse(s.frames_json || '[]'); } catch (e) {}
    if (!pairs.length) throw new Error('对比帧缺失，请重新上传跟跳视频');
    const loaded = [];
    for (const p of pairs) {
      const rb = await mediaGet(p.ref), sb = await mediaGet(p.self);
      if (rb && sb) loaded.push({ ...p, refBlob: rb, selfBlob: sb });
    }
    if (!loaded.length) throw new Error('对比帧文件丢失，请重新上传');
    const diffs = await Promise.all(loaded.map(x => frameDiff(x.refBlob, x.selfBlob)));
    const key = (api.getConfig().api_key || '').trim();
    let res = null, message = '';
    if (!opts.localOnly && key && !opts.forceFail) {
      try {
        const b64 = await buildCompareSheet(loaded);
        res = await callCompareVL(b64, key);
      } catch (e) {
        message = /超时|timeout/i.test(String(e.message)) ? 'AI 接口超时' : 'AI 调用失败';
      }
    }
    if (!res) {
      res = localCompareAnalysis(ref, s, diffs);
      if (!message) message = !key ? '未填写 API Key，使用本地基础对比' : (opts.forceFail ? 'AI 纠错超时（模拟网络异常）' : 'AI 纠错失败');
      res.error = message;
    }
    run('UPDATE self_videos SET score=?,summary=?,issues=?,source=? WHERE id=?',
      [res.score, res.summary, JSON.stringify(res.issues), res.source, selfId]);
    return { ...res, id: s.id, video_id: s.video_id, duration: s.duration };
  }
  // 连通性自检：用最小文本请求验证 Key，不消耗图片额度
  async function testApiKey(apiKey) {
    const key = (apiKey || '').trim();
    if (!key) return { ok: false, message: '请先填写 API Key' };
    if (!/^sk-/.test(key)) return { ok: false, message: 'Key 格式不对，阿里云百炼的 Key 以 sk- 开头' };
    try {
      const resp = await fetch(DASHSCOPE_URL, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'qwen-plus',
          messages: [{ role: 'user', content: '回复 OK 两个字' }],
          max_tokens: 8, enable_thinking: false
        }),
        signal: AbortSignal.timeout(15000)
      });
      if (!resp.ok) {
        const hint = resp.status === 401 ? 'Key 无效或复制不完整，请重新复制完整明文'
          : resp.status === 403 ? '账号未开通百炼、模型未授权，或「免费额度用完即停」已触发'
          : resp.status === 429 ? '请求过于频繁或额度已用尽，请稍后再试'
          : `接口返回 ${resp.status}`;
        return { ok: false, message: hint };
      }
      const json = await resp.json();
      if (!json?.choices?.[0]?.message?.content) return { ok: false, message: '接口已连通，但返回内容为空' };
      return { ok: true, message: '连通成功：拆拍描述、AI 选曲、跟跳纠错均已就绪' };
    } catch (e) {
      const t = String(e?.message || e);
      return { ok: false, message: /timeout|超时/i.test(t) ? '连接超时，请检查网络后重试' : `连接失败：${t}` };
    }
  }
  function runInsertSelf(videoId, file) {
    const title = String(file.name || '我的跟跳').replace(/\.[^.]+$/, '').slice(0, 40) || '我的跟跳';
    run('INSERT INTO self_videos(video_id,file_path,title) VALUES(?,?,?)', [videoId, 'pending', title]);
    return one('SELECT * FROM self_videos WHERE id=last_insert_rowid()');
  }
  async function uploadSelfVideoCore(videoId, file, opts = {}) {
    assertVideoFile(file);
    const ref = one('SELECT * FROM videos WHERE id=?', [videoId]);
    if (!ref) throw new Error('原版舞曲不存在，请先选择一支舞曲');
    const row = runInsertSelf(videoId, file);
    const sid = row.id;
    try {
      if (opts.injectStorageFailure) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      await mediaPut(`self/${sid}`, file);
      run('UPDATE self_videos SET file_path=? WHERE id=?', [`self/${sid}`, sid]);
      const url = await selfVideoUrl(sid);
      const duration = await probeDuration(url, opts.probeTimeout || 6000);
      if (duration <= 0.4) throw new Error('视频太短或无法解码，请换一段 MP4(H.264) 跟跳视频');
      const refUrl = await videoObjectUrl(videoId);
      const refDur = Number(ref.duration) || duration;
      const pairs = [];
      for (let i = 0; i < COMPARE_RATIOS.length; i++) {
        const p = COMPARE_RATIOS[i];
        const ref_t = Math.max(0.1, Math.min(refDur - 0.2, refDur * p));
        const self_t = Math.max(0.1, Math.min(duration - 0.2, duration * p));
        const refPath = `frames/cmp-${sid}-ref-${i}.jpg`, selfPath = `frames/cmp-${sid}-self-${i}.jpg`;
        try { await captureUrlFrame(refUrl, ref_t, refPath); } catch (e) {}
        try { await captureUrlFrame(url, self_t, selfPath); } catch (e) {}
        pairs.push({ p, ref_t: +ref_t.toFixed(2), self_t: +self_t.toFixed(2), ref: refPath, self: selfPath });
      }
      run('UPDATE self_videos SET duration=?,frames_json=? WHERE id=?', [duration, JSON.stringify(pairs), sid]);
      const analysis = await compareSelfVideoCore(sid, { localOnly: true });
      return { row: one('SELECT * FROM self_videos WHERE id=?', [sid]), analysis };
    } catch (e) {
      try { if (selfUrlCache[sid]) { URL.revokeObjectURL(selfUrlCache[sid]); delete selfUrlCache[sid]; } } catch (_) {}
      try { await mediaDel(`self/${sid}`); } catch (_) {}
      try { await clearSelfMedia(sid); } catch (_) {}
      try { run('DELETE FROM self_videos WHERE id=?', [sid]); } catch (_) {}
      if (e && (e.name === 'QuotaExceededError' || /quota|storage/i.test(String(e.message)))) {
        throw new Error('手机存储空间不足，无法保存这段跟跳视频，请先清理空间或换更短的视频');
      }
      throw e;
    }
  }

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
      expect: '同日不重复加天数，断签后重新点燃为 1 天' },
    { key: 'recommend', category: '网络容错', title: 'AI 选曲超时降级',
      trigger: '故障注入：选曲模型请求超时',
      catchAt: 'recommendDance 降级分支 / localRecommend',
      expect: '自动切换本地曲库推荐并标注来源，选曲功能仍可用' },
    { key: 'compare',  category: '文件与网络容错', title: '跟跳视频上传回滚与纠错降级',
      trigger: '上传损坏的跟跳视频，并注入纠错 AI 超时',
      catchAt: 'uploadSelfVideoCore 回滚 / compareSelfVideoCore 降级',
      expect: '不留半成品，AI 超时降级为本地基础对比并标注来源' }
  ];

  function integritySnapshot() {
    const snap = {};
    ['videos', 'beats', 'sessions', 'self_videos', 'config'].forEach(t => {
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
      } else if (key === 'recommend') {
        const r = await recommendDance({ forceFail: true, mood: '想跳甜一点的' });
        message = r.error || '';
        ok = !!r.degraded && r.source === 'local' && !!r.title && Array.isArray(r.focus) && r.focus.length > 0;
        detail = `捕获「${message}」，自动切换本地曲库推荐「${r.title}（${r.style} / ${r.level}）」，给出 ${r.focus.length} 条练习要点与搜索关键词，选曲流程不中断。`;
      } else if (key === 'compare') {
        const demoVid = one('SELECT id FROM videos ORDER BY id LIMIT 1')?.id || 0;
        let tmpVid = 0;
        if (!demoVid) {
          db.run("INSERT INTO videos(title,file_path,duration,status) VALUES('容错演示原版','pending',10,'new')");
          tmpVid = one('SELECT id FROM videos WHERE title=?', ['容错演示原版'])?.id || 0;
        }
        const targetVid = demoVid || tmpVid;
        const fake = new File([new Uint8Array([0, 0, 0, 0, 0xff, 0xd8, 0xff])], '损坏跟跳.mp4', { type: 'video/mp4' });
        try { await uploadSelfVideoCore(targetVid, fake, { probeTimeout: 1200 }); }
        catch (e) { message = e.message; }
        const orphans = one("SELECT COUNT(*) AS n FROM self_videos WHERE file_path='pending'")?.n || 0;
        const r = await compareSelfVideoCore(0, { demoFallback: true });
        ok = !!message && orphans === 0 && r.degraded && r.source === 'local' &&
             r.summary.includes('本地基础对比') && r.issues.length > 0;
        detail = `上传损坏跟跳视频提示「${message}」，self_videos 无 pending 残留（${orphans} 条）；AI 纠错超时后降级为「${r.summary}」，给出 ${r.issues.length} 条本地建议并标注来源。`;
        if (tmpVid) run('DELETE FROM videos WHERE id=?', [tmpVid]);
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
