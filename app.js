/* ============================================================
 * 工作台 · 任务与项目履约  (app.js)
 * 功能：任务/项目/里程碑管理、到期提醒引擎、微信推送、
 *       AI智能录入（内置规则解析 + 可选大模型API）
 * ============================================================ */
'use strict';

/* ---------------- 工具函数 ---------------- */
const DAY = 86400000;
const LS_KEY = 'workbench_db_v1';
const CATS = {
  daily: { label: '日常工作', cls: 'c-daily' },
  leader: { label: '领导交代', cls: 'c-leader' },
  responsibility: { label: '责任状', cls: 'c-responsibility' }
};
const TSTATUS = { todo: '待办', doing: '进行中', done: '已完成', risk: '有风险' };
const MSTATUS = { notstarted: '未开始', ongoing: '进行中', done: '已完成', risk: '有风险' };
const CYCLES = { daily: '每天', weekly: '每周', monthly: '每月', quarterly: '每季度', custom: '每N天' };
const WEEK_CN = ['日', '一', '二', '三', '四', '五', '六'];

function fmtDate(d) {
  const p = n => (n < 10 ? '0' + n : '' + n);
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
function parseDateStr(s) {
  const m = String(s).match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!m) return null;
  return new Date(+m[1], +m[2] - 1, +m[3]);
}
function todayStr() { return fmtDate(new Date()); }
function addDays(s, n) {
  const d = parseDateStr(s) || new Date();
  d.setDate(d.getDate() + n);
  return fmtDate(d);
}
function diffDays(fromStr, toStr) {
  const a = parseDateStr(fromStr), b = parseDateStr(toStr);
  if (!a || !b) return NaN;
  return Math.round((b - a) / DAY);
}
function cn2num(str) {
  const map = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10, '零': 0, '两': 2 };
  if (/^\d+$/.test(str)) return parseInt(str, 10);
  let total = 0, sec = 0;
  for (const ch of str) {
    const v = map[ch];
    if (v === undefined) return NaN;
    if (v === 10) { sec = (sec || 1) * 10; }
    else sec += v;
  }
  total += sec;
  return total;
}
function uid(prefix) { return prefix + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function daysLabel(diff) {
  if (isNaN(diff)) return { text: '', cls: '' };
  if (diff < 0) return { text: '已逾期' + (-diff) + '天', cls: 'd-overdue' };
  if (diff === 0) return { text: '今天到期', cls: 'd-today' };
  if (diff <= 3) return { text: '剩' + diff + '天', cls: 'd-soon' };
  if (diff <= 7) return { text: '剩' + diff + '天', cls: 'd-far' };
  return { text: diff + '天后', cls: 'd-far' };
}

/* ---------------- 数据模型 ---------------- */
let db = null;
let fileMode = false;
let editingTaskId = null, editingProjectId = null, editingMilestoneId = null;
let currentProjectId = null, followupMilestoneId = null;
let aiParsed = null;

function defaultSettings() {
  return {
    pushChannel: 'none', wecomWebhook: '', pushplusToken: '', serverchanKey: '',
    reminderTime: '09:00', browserNotify: true,
    aiApiEnabled: true, aiApiUrl: 'https://api.deepseek.com/v1/chat/completions', aiApiKey: '', aiApiModel: 'deepseek-v4-flash',
    aiMemory: { categoryHints: {}, recentCorrections: [], patterns: {} },
    cloudSync: true, jsonbinKey: '', jsonbinBinId: '',
    giteeSync: true, giteeOwner: 'xinchengtan', giteeRepo: 'workbench-data', giteeToken: '', giteePath: 'data.json', syncBackend: 'gitee'
  };
}
function defaultDb() {
  return { version: 1, settings: defaultSettings(), tasks: [], projects: [], reminders: [], meta: { lastCheck: '', seeded: false } };
}
function normalize(j) {
  const d = defaultDb();
  if (!j) return d;
  d.settings = Object.assign(defaultSettings(), j.settings || {});
  /* 私有化默认：Gitee/AI 等个人配置固定生效（用户明确要求不切换），仅当用户本地无值时用默认 */
  const def = defaultSettings();
  if (!d.settings.giteeOwner) d.settings.giteeOwner = def.giteeOwner;
  if (!d.settings.giteeRepo) d.settings.giteeRepo = def.giteeRepo;
  if (!d.settings.giteeToken) d.settings.giteeToken = def.giteeToken;
  if (!d.settings.giteePath) d.settings.giteePath = def.giteePath;
  if (!d.settings.syncBackend) d.settings.syncBackend = def.syncBackend;
  if (!d.settings.aiApiUrl) d.settings.aiApiUrl = def.aiApiUrl;
  if (!d.settings.aiApiModel) d.settings.aiApiModel = def.aiApiModel;
  if (!d.settings.aiApiKey) d.settings.aiApiKey = def.aiApiKey;
  /* Gitee 已配置齐全 → 云同步开关强制开启（个人私有使用） */
  if (d.settings.giteeOwner && d.settings.giteeRepo && d.settings.giteeToken) {
    d.settings.cloudSync = true;
    d.settings.giteeSync = true;
    d.settings.syncBackend = 'gitee';
  }
  d.tasks = Array.isArray(j.tasks) ? j.tasks.map(t => Object.assign({
    id: uid('t'), title: '', desc: '', category: 'daily', type: 'once', cycle: 'daily', cycleDays: 3,
    weekday: null, monthDay: null,
    startDate: todayStr(), dueDate: '', dueTime: '', status: 'todo', createdAt: new Date().toISOString(),
    lastDoneDate: null, reminded: {}
  }, t)) : [];
  d.projects = Array.isArray(j.projects) ? j.projects.map(p => Object.assign({
    id: uid('p'), name: '', party: '', contractNo: '', startDate: '', endDate: '', status: 'active', desc: '', createdAt: new Date().toISOString(), milestones: []
  }, p)).map(p => {
    p.milestones = (p.milestones || []).map(m => Object.assign({
      id: uid('m'), name: '', dueDate: '', status: 'notstarted', desc: '', followUps: [], reminded: {}
    }, m));
    return p;
  }) : [];
  d.reminders = Array.isArray(j.reminders) ? j.reminders.slice(0, 200) : [];
  d.meta = j.meta || {};
  return d;
}

function seedDemo() {
  const t = todayStr();
  db.tasks.push(
    { id: uid('t'), title: '提交本周经营周报', desc: '示例数据，可删除。每周五下班前提交给领导', category: 'leader', type: 'once', cycle: 'daily', cycleDays: 3, startDate: t, dueDate: addDays(t, 3), dueTime: '18:00', status: 'todo', createdAt: new Date().toISOString(), lastDoneDate: null, reminded: {} },
    { id: uid('t'), title: '更新项目履约进度台账', desc: '示例数据，可删除。每周一次', category: 'daily', type: 'recurring', cycle: 'weekly', cycleDays: 3, startDate: addDays(t, 2), dueDate: '', dueTime: '10:00', status: 'todo', createdAt: new Date().toISOString(), lastDoneDate: null, reminded: {} },
    { id: uid('t'), title: '安全生产责任目标季度自查', desc: '示例数据，可删除。责任状类事项', category: 'responsibility', type: 'once', cycle: 'daily', cycleDays: 3, startDate: t, dueDate: addDays(t, 40), dueTime: '', status: 'todo', createdAt: new Date().toISOString(), lastDoneDate: null, reminded: {} }
  );
  db.projects.push({
    id: uid('p'), name: '示例·科技园区A栋项目', party: '示例甲方公司', contractNo: 'XM2026-001',
    startDate: addDays(t, -30), endDate: addDays(t, 120), status: 'active', desc: '示例项目，可删除。展示项目履约节点跟踪', createdAt: new Date().toISOString(),
    milestones: [
      { id: uid('m'), name: '主体结构封顶', dueDate: addDays(t, 21), status: 'ongoing', desc: '土建主体封顶节点', followUps: [], reminded: {} },
      { id: uid('m'), name: '消防验收', dueDate: addDays(t, 55), status: 'notstarted', desc: '消防专项验收通过', followUps: [], reminded: {} },
      { id: uid('m'), name: '竣工验收交付', dueDate: addDays(t, 100), status: 'notstarted', desc: '整体竣工验收并交付甲方', followUps: [], reminded: {} }
    ]
  });
  db.meta.seeded = true;
}

/* ---------------- 存储 ---------------- */
async function loadData() {
  let raw = null;
  try {
    const res = await fetch('api/data', { cache: 'no-store' });
    if (res.ok) raw = await res.text();
  } catch (e) { /* 非服务模式 */ }
  if (raw) {
    try {
      const j = JSON.parse(raw);
      if (j && Array.isArray(j.tasks)) { db = normalize(j); fileMode = true; }
    } catch (e) { /* 忽略 */ }
  }
  if (!db) {
    fileMode = false;
    try {
      const ls = localStorage.getItem(LS_KEY);
      if (ls) db = normalize(JSON.parse(ls));
    } catch (e) { /* 忽略 */ }
  }
  if (!db) { db = defaultDb(); }
  if (!db.meta.seeded) { seedDemo(); db.meta.seeded = true; }
  if (typeof localStorage !== 'undefined') localStorage.setItem(LS_KEY, JSON.stringify(db));
  /* 文件模式下立即回写，避免刷新后重复播种示例 */
  if (fileMode) { try { fetch('api/data', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(db) }).catch(() => { /* 忽略 */ }); } catch (e) { /* 忽略 */ } }
}
let saveTimer = null;
let cloudTimer = null;
function persist(skipCloud) {
  if (!db.meta) db.meta = {};
  db.meta.updatedAt = new Date().toISOString();
  if (typeof localStorage !== 'undefined') {
    try { localStorage.setItem(LS_KEY, JSON.stringify(db)); } catch (e) { /* 空间不足时忽略 */ }
  }
  if (fileMode) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      fetch('api/data', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(db) })
        .catch(() => { /* 静默 */ });
    }, 350);
  }
  if (!skipCloud) {
    clearTimeout(cloudTimer);
    cloudTimer = setTimeout(() => { maybePushCloud(false); }, 2500);
  }
}

/* ============================================================
 * 自动云同步（JSONBin.io 免费云存储做中转，双端自动拉取/上传）
 * ============================================================ */
const JSBIN_API = 'https://api.jsonbin.io/v3/b';
let suppressCloud = false;      /* 同步过程中防止递归上传 */
let lastCloudHash = null;       /* 上次成功推送的业务内容指纹，避免无谓请求 */

/* ---------------- Gitee 同步后端（国内首选，替代 JSONBin） ---------------- */
function giteeEnabled() {
  const s = db.settings;
  /* 只要 cloudSync 总开关打开 + Gitee 字段齐全即可（不再要求单独的 giteeSync 字段） */
  return !!(s.cloudSync && s.giteeToken && s.giteeOwner && s.giteeRepo);
}
function giteeFileUrl() {
  const s = db.settings;
  return 'https://gitee.com/api/v5/repos/' + encodeURIComponent(s.giteeOwner) + '/' + encodeURIComponent(s.giteeRepo) +
    '/contents/' + encodeURIComponent(s.giteePath || 'data.json') + '?access_token=' + encodeURIComponent(s.giteeToken);
}
async function giteePull() {
  const s = db.settings;
  const res = await fetch(giteeFileUrl(), { headers: { 'Accept': 'application/json' } });
  if (res.status === 404) return null; /* 仓库里还没有文件 → 首次同步 */
  if (!res.ok) throw new Error('Gitee读取失败(' + res.status + ')');
  const j = await res.json();
  if (!j || !j.content) return null;
  /* Gitee 返回 base64 内容 */
  const text = decodeURIComponent(escape(atob(j.content.replace(/\s/g, ''))));
  const obj = JSON.parse(text);
  return obj;
}
async function giteePush() {
  const s = db.settings;
  /* 先查文件 sha（Gitee 更新文件必须带 sha；存在用 PUT，不存在用 POST 创建） */
  let sha = '', exists = false;
  try {
    const head = await fetch(giteeFileUrl(), { headers: { 'Accept': 'application/json' } });
    if (head.ok) { const hj = await head.json(); if (hj && hj.sha) { sha = hj.sha; exists = true; } }
  } catch (e) { /* 首次推送无文件 */ }
  const body = {
    access_token: s.giteeToken,
    content: btoa(unescape(encodeURIComponent(JSON.stringify(db)))),
    message: 'workbench sync ' + new Date().toISOString().slice(0, 19).replace('T', ' ')
  };
  if (sha) body.sha = sha;
  const res = await fetch(giteeFileUrl(), {
    method: exists ? 'PUT' : 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    const err = await res.text().catch(() => '');
    throw new Error('Gitee写入失败(' + res.status + ') ' + err.slice(0, 80));
  }
  return res.json();
}
function cloudEnabled() {
  const s = db.settings;
  if (giteeEnabled()) return true;
  return !!(s.cloudSync && s.jsonbinKey);
}
/* 业务内容指纹：不包含 updatedAt/凭据，用于判断“数据是否真的变了” */
function contentHash() {
  const s = db.settings;
  return JSON.stringify({
    t: db.tasks, p: db.projects, r: db.reminders,
    s: { pushChannel: s.pushChannel, reminderTime: s.reminderTime, browserNotify: s.browserNotify,
         aiApiEnabled: s.aiApiEnabled, aiApiUrl: s.aiApiUrl, aiApiModel: s.aiApiModel }
  });
}
async function jsonbinPull() {
  const s = db.settings;
  if (!s.jsonbinBinId) return null;
  const res = await fetch(JSBIN_API + '/' + encodeURIComponent(s.jsonbinBinId), { headers: { 'X-Master-Key': s.jsonbinKey } });
  if (!res.ok) throw new Error('云端读取失败(' + res.status + ')，请检查 Key/BinID');
  const j = await res.json();
  return (j && j.record) || null;
}
async function jsonbinPush() {
  const s = db.settings;
  const url = s.jsonbinBinId ? JSBIN_API + '/' + encodeURIComponent(s.jsonbinBinId) : JSBIN_API;
  const res = await fetch(url, {
    method: s.jsonbinBinId ? 'PUT' : 'POST',
    headers: { 'X-Master-Key': s.jsonbinKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(db)
  });
  if (!res.ok) throw new Error('云端写入失败(' + res.status + ')');
  const j = await res.json();
  const binId = j && ((j.metadata && j.metadata.id) || (j.record && j.record.id));
  if (!s.jsonbinBinId && binId) {
    s.jsonbinBinId = binId;
    persist(true); /* 保存 BinID，不再触发云上传 */
  }
  return j;
}
function cloudState(text, cls) {
  const el = $('cloudStateTag');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'mode-tag' + (cls ? ' ' + cls : '');
}
function localUpdatedAt() { return (db.meta && db.meta.updatedAt) || ''; }
/* 字段级合并：按 id 比对两边数据，元素级选较新版本；同时处理 tombstones（删除事件） */
function mergeDb(local, remote) {
  const merged = { tasks: [], projects: [], reminders: [], tombstones: [] };
  const tsOf = (item) => {
    if (!item) return '';
    return item.updatedAt || item.lastDoneDate || item.completedAt || item.createdAt || '';
  };
  /* 合并 tombstones（取较新 at；保留最多 500 条最旧的） */
  const tMap = new Map();
  for (const t of ((local && local.tombstones) || [])) tMap.set(t.kind + ':' + t.id, t);
  for (const t of ((remote && remote.tombstones) || [])) {
    const k = t.kind + ':' + t.id;
    if (!tMap.has(k) || t.at > tMap.get(k).at) tMap.set(k, t);
  }
  const tList = Array.from(tMap.values()).sort((x, y) => x.at.localeCompare(y.at));
  merged.tombstones = tList.slice(-500);
  const isTombed = (kind, id, itemAt) => {
    const t = tMap.get(kind + ':' + id);
    return !!(t && t.at > (itemAt || ''));
  };
  /* tasks 按 id 合并 */
  const tIds = new Set();
  for (const t of ((local && local.tasks) || [])) tIds.add(t.id);
  for (const t of ((remote && remote.tasks) || [])) tIds.add(t.id);
  for (const id of tIds) {
    const a = ((local && local.tasks) || []).find(x => x.id === id);
    const b = ((remote && remote.tasks) || []).find(x => x.id === id);
    if (a && !b) { if (!isTombed('task', id, a.updatedAt)) merged.tasks.push(a); }
    else if (!a && b) { if (!isTombed('task', id, b.updatedAt)) merged.tasks.push(b); }
    else {
      const w = tsOf(b) > tsOf(a) ? b : a;
      if (!isTombed('task', id, tsOf(w))) merged.tasks.push(w);
    }
  }
  /* projects 同理（含 milestones 嵌套合并） */
  const pIds = new Set();
  for (const p of ((local && local.projects) || [])) pIds.add(p.id);
  for (const p of ((remote && remote.projects) || [])) pIds.add(p.id);
  for (const id of pIds) {
    const a = ((local && local.projects) || []).find(x => x.id === id);
    const b = ((remote && remote.projects) || []).find(x => x.id === id);
    if (a && !b) { if (!isTombed('project', id, a.updatedAt)) merged.projects.push(a); }
    else if (!a && b) { if (!isTombed('project', id, b.updatedAt)) merged.projects.push(b); }
    else {
      const mIds = new Set();
      for (const m of (a.milestones || [])) mIds.add(m.id);
      for (const m of (b.milestones || [])) mIds.add(m.id);
      const mergedMs = [];
      for (const mid of mIds) {
        const ma = (a.milestones || []).find(x => x.id === mid);
        const mb = (b.milestones || []).find(x => x.id === mid);
        if (ma && !mb) { if (!isTombed('milestone', mid, ma.updatedAt)) mergedMs.push(ma); }
        else if (!ma && mb) { if (!isTombed('milestone', mid, mb.updatedAt)) mergedMs.push(mb); }
        else {
          const w = tsOf(mb) > tsOf(ma) ? mb : ma;
          if (!isTombed('milestone', mid, tsOf(w))) mergedMs.push(w);
        }
      }
      const base = tsOf(b) > tsOf(a) ? b : a;
      merged.projects.push(Object.assign({}, base, { milestones: mergedMs }));
    }
  }
  /* reminders 按 (taskId+kind+due) 去重并集 */
  const rMap = new Map();
  for (const r of (((local && local.reminders) || []).concat((remote && remote.reminders) || []))) {
    const k = r.taskId + '|' + (r.kind || '') + '|' + (r.due || '');
    if (!rMap.has(k)) rMap.set(k, r);
  }
  merged.reminders = Array.from(rMap.values());
  return merged;
}
/* 记录墓碑（删除事件） */
function tombstone(kind, id) {
  if (!Array.isArray(db.tombstones)) db.tombstones = [];
  db.tombstones.push({ kind, id, at: new Date().toISOString() });
  if (db.tombstones.length > 500) db.tombstones = db.tombstones.slice(-500);
}
async function syncNow() {
  if (!cloudEnabled()) {
    /* 兜底：从表单读取最新值（用户填了但没保存的场景） */
    const s = db.settings;
    if ($('giteeOwner')) s.giteeOwner = $('giteeOwner').value.trim();
    if ($('giteeRepo'))  s.giteeRepo  = $('giteeRepo').value.trim();
    if ($('giteeToken')) s.giteeToken = $('giteeToken').value.trim();
    if ($('cloudSync')) s.cloudSync = $('cloudSync').checked;
    s.giteeSync = !!s.cloudSync && !!(s.giteeToken && s.giteeOwner && s.giteeRepo);
    if (!cloudEnabled()) {
      toast('请先开启云同步并填写 Gitee 用户名/仓库名/令牌');
      return;
    }
  }
  if (suppressCloud) return;
  suppressCloud = true;
  cloudState('同步中…', 's-blue');
  const useGitee = giteeEnabled();
  try {
    const remote = useGitee ? await giteePull() : await jsonbinPull();
    if (remote && Array.isArray(remote.tasks)) {
      /* 按 id 字段级合并（而非简单时间戳覆盖）：避免一方时间戳错乱时导致另一端数据丢失 */
      const merged = mergeDb(db, remote);
      const before = JSON.stringify({ t: db.tasks, p: db.projects, tbs: db.tombstones });
      db = Object.assign(db, merged);
      db.tasks = merged.tasks; db.projects = merged.projects;
      db.reminders = merged.reminders;
      db.tombstones = merged.tombstones;
      db.meta.updatedAt = new Date().toISOString();
      const after = JSON.stringify({ t: db.tasks, p: db.projects, tbs: db.tombstones });
      if (before !== after) {
        /* 直接写 localStorage 和 fileMode 存储，避免触发 maybePushCloud 形成同步循环 */
        if (typeof localStorage !== 'undefined') localStorage.setItem(LS_KEY, JSON.stringify(db));
        if (fileMode && typeof fetch === 'function') {
          try { await fetch('api/data', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(db) }); } catch (e) {}
        }
        renderAll();
        toast('已合并云端数据 ✓');
      } else {
        toast('数据已是最新 ✓');
      }
    }
    if (useGitee) await giteePush(); else await jsonbinPush();
    lastCloudHash = contentHash();
    cloudState('已同步 ' + new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }), 's-green');
  } catch (e) {
    cloudState('同步失败', 's-red');
    toast('云同步失败：' + e.message);
  }
  suppressCloud = false;
}
/* ---------------- 自动拉取（每 30 秒静默同步） ---------------- */
let autoPullTimer = null;
function startAutoPull() {
  if (autoPullTimer) return;
  const tick = async () => {
    if (suppressCloud || !cloudEnabled()) { autoPullTimer = setTimeout(tick, 5000); return; }
    try {
      const remote = giteeEnabled() ? await giteePull() : await jsonbinPull();
      if (remote && Array.isArray(remote.tasks)) {
        const merged = mergeDb(db, remote);
        const before = JSON.stringify({ t: db.tasks, p: db.projects, tbs: db.tombstones });
        const after = JSON.stringify({ t: merged.tasks, p: merged.projects, tbs: merged.tombstones });
        if (before !== after) {
          db.tasks = merged.tasks; db.projects = merged.projects;
          db.reminders = merged.reminders; db.tombstones = merged.tombstones;
          db.meta.updatedAt = new Date().toISOString();
          /* 直接写存储，避免触发 maybePushCloud 循环 */
          if (typeof localStorage !== 'undefined') localStorage.setItem(LS_KEY, JSON.stringify(db));
          if (fileMode && typeof fetch === 'function') {
            try { await fetch('api/data', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(db) }); } catch (e) {}
          }
          renderAll();
          if (typeof toast === 'function') toast('已自动同步云端 ✓');
        }
      }
      lastCloudHash = contentHash();
      cloudState('已同步 ' + new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }), 's-green');
    } catch (e) { /* 静默失败，不打扰用户 */ }
    autoPullTimer = setTimeout(tick, 30000);
  };
  autoPullTimer = setTimeout(tick, 5000); /* 5s 后开始第一轮 */
}
async function maybePushCloud(force) {
  if (suppressCloud || !cloudEnabled()) return;
  const h = contentHash();
  if (!force && h === lastCloudHash) return;
  try {
    if (giteeEnabled()) await giteePush(); else await jsonbinPush();
    lastCloudHash = h;
    cloudState('已同步 ' + new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }), 's-green');
  } catch (e) {
    cloudState('同步失败', 's-red');
  }
}

/* ---------------- 周期任务：下次发生日期 ---------------- */
function matchesOccurrence(t, dateObj) {
  const start = parseDateStr(t.startDate || todayStr());
  if (!start || dateObj < start) return false;
  switch (t.cycle) {
    case 'daily': return true;
    case 'weekly': {
      /* 支持显式「每周几」；未设置则沿用开始日期的星期 */
      const wd = t.weekday != null && t.weekday !== '' ? Number(t.weekday) : start.getDay();
      return dateObj.getDay() === wd;
    }
    case 'monthly': {
      /* 支持显式「每月几号」（超月自动取月末）；未设置则沿用开始日期的日 */
      const sDay = t.monthDay ? Number(t.monthDay) : start.getDate();
      const lastDay = new Date(dateObj.getFullYear(), dateObj.getMonth() + 1, 0).getDate();
      return dateObj.getDate() === Math.min(sDay, lastDay);
    }
    case 'quarterly': {
      const diff = (dateObj.getFullYear() - start.getFullYear()) * 12 + (dateObj.getMonth() - start.getMonth());
      if (diff % 3 !== 0) return false;
      const sDay = t.monthDay ? Number(t.monthDay) : start.getDate();
      const lastDay = new Date(dateObj.getFullYear(), dateObj.getMonth() + 1, 0).getDate();
      return dateObj.getDate() === Math.min(sDay, lastDay);
    }
    case 'custom': {
      const n = Math.max(1, t.cycleDays || 1);
      return Math.round((dateObj - start) / DAY) % n === 0;
    }
    default: return false;
  }
}
function occurrenceDates(t, fromStr, toStr) {
  const out = [];
  if (t.type === 'once') {
    if (t.dueDate && t.dueDate >= fromStr && t.dueDate <= toStr) out.push(t.dueDate);
    return out;
  }
  const d = parseDateStr(fromStr), end = parseDateStr(toStr);
  let cur = new Date(d);
  let guard = 0;
  while (cur <= end && guard < 400) {
    if (matchesOccurrence(t, cur)) {
      const s = fmtDate(cur);
      if (s !== t.lastDoneDate) out.push(s);
    }
    cur = new Date(cur.getTime() + DAY);
    guard++;
  }
  return out;
}
function nextOccurrence(t) {
  if (t.type === 'once') return t.dueDate || '';
  const tdy = todayStr();
  const occ = occurrenceDates(t, tdy, addDays(tdy, 400));
  return occ.length ? occ[0] : '';
}

/* ---------------- 提醒引擎 ---------------- */
function buildTaskReminders(t, today, out) {
  if (t.status === 'done') return;
  let occs;
  if (t.type === 'once') occs = occurrenceDates(t, today, addDays(today, 21));
  else {
    // 周期任务：只对“下一次到期”发提前提醒，避免对远期周期重复打扰
    const nd = nextOccurrence(t);
    occs = nd ? [nd] : [];
  }
  for (const D of occs) {
    const diff = diffDays(today, D);
    let keys = [];
    if (diff === 14) keys.push(['d14', 'warn', '⏰ 距截止还有 2 周']);
    else if (diff === 7) keys.push(['d7', 'warn', '⏰ 距截止还有 1 周']);
    else if (diff === 3) keys.push(['d3', 'urgent', '⏰ 仅剩 3 天']);
    else if (diff === 2) keys.push(['d2', 'urgent', '⏰ 仅剩 2 天']);
    else if (diff === 1) {
      /* 刚完成当天不误报“明天截止”（如每天任务） */
      if (t.lastDoneDate !== today) keys.push(['d1', 'urgent', '⏰ 明天截止']);
    }
    else if (diff === 0) keys.push(['d0', 'urgent', '📌 今天截止']);
    if (diff < 0 || diff > 14) continue;
    if (!keys.length) {
      /* 补发：一直没打开应用错过提前档位、且未到截止 */
      const marked = [14, 7, 3, 2, 1, 0].some(n => t.reminded[D + ':d' + n]) || t.reminded[D + ':late'];
      if (!marked && diff > 0 && !(diff === 1 && t.lastDoneDate === today)) {
        t.reminded[D + ':late'] = true;
        const cat = CATS[t.category] ? CATS[t.category].label : '';
        out.push({ level: 'warn', text: '⏰ 距截止还有 ' + diff + ' 天「' + t.title + '」(' + cat + ')，截止 ' + D + (t.dueTime ? ' ' + t.dueTime : ''), refId: t.id, date: new Date().toISOString() });
      }
      continue;
    }
    for (const [k, lev, pre] of keys) {
      if (k === 'd0' && t.dueTime) {
        const now = new Date();
        const hm = t.dueTime.split(':');
        const dueAt = new Date(now.getFullYear(), now.getMonth(), now.getDate(), +hm[0] || 0, +hm[1] || 0);
        if (now < dueAt) continue;
      }
      const key = D + ':' + k;
      if (t.reminded[key]) continue;
      t.reminded[key] = true;
      const cat = CATS[t.category] ? CATS[t.category].label : '';
      out.push({
        level: lev, text: pre + '「' + t.title + '」(' + cat + ')，截止 ' + D + (t.dueTime ? ' ' + t.dueTime : ''),
        refId: t.id, date: new Date().toISOString()
      });
    }
  }
  if (t.type === 'once' && t.dueDate && t.dueDate < today && !t.reminded.ov) {
    t.reminded.ov = true;
    out.push({ level: 'urgent', text: '🚨 已逾期 ' + (-diffDays(today, t.dueDate)) + ' 天：「' + t.title + '」，请尽快处理', refId: t.id, date: new Date().toISOString() });
  }
}
function buildMilestoneReminders(p, m, today, out) {
  if (m.status === 'done' || !m.dueDate) return;
  const diff = diffDays(today, m.dueDate);
  if (diff === 21) emitMilestone('f21', 'warn', '🚩 距节点还有 3 周');
  else if (diff === 14) emitMilestone('f14', 'warn', '🚩 距节点还有 2 周');
  else if (diff === 7) emitMilestone('f7', 'warn', '🚩 距节点还有 1 周');
  else if (diff === 3) emitMilestone('d3', 'urgent', '⏰ 节点仅剩 3 天');
  else if (diff === 2) emitMilestone('d2', 'urgent', '⏰ 节点仅剩 2 天');
  else if (diff === 1) emitMilestone('d1', 'urgent', '⏰ 节点明天到期');
  else if (diff === 0) emitMilestone('d0', 'urgent', '📌 节点今天到期');
  else if (diff > 0 && diff < 21) {
    /* 补发：错过 f21/f14/f7 周提醒档期 */
    const marked = ['f21', 'f14', 'f7', 'd3', 'd2', 'd1', 'd0'].some(k => m.reminded[m.dueDate + ':' + k]) || m.reminded[m.dueDate + ':late'];
    if (!marked) {
      m.reminded[m.dueDate + ':late'] = true;
      out.push({ level: 'warn', text: '🚩 项目「' + p.name + '」节点「' + m.name + '」距到期还有 ' + diff + ' 天，记得跟进完成情况', refId: m.id, date: new Date().toISOString() });
    }
  }
  else if (diff < 0 && !m.reminded.ov) {
    m.reminded.ov = true;
    out.push({ level: 'urgent', text: '🚨 项目「' + p.name + '」节点「' + m.name + '」已逾期 ' + (-diff) + ' 天，请立即跟进', refId: m.id, date: new Date().toISOString() });
  }
  function emitMilestone(k, lev, pre) {
    const key = m.dueDate + ':' + k;
    if (m.reminded[key]) return;
    m.reminded[key] = true;
    out.push({ level: lev, text: pre + '：项目「' + p.name + '」节点「' + m.name + '」' + m.dueDate + ' 到期，记得跟进完成情况', refId: m.id, date: new Date().toISOString() });
  }
}
function checkReminders(force) {
  if (!db) return 0;
  const today = todayStr();
  const out = [];
  for (const t of db.tasks) buildTaskReminders(t, today, out);
  for (const p of db.projects) for (const m of p.milestones) buildMilestoneReminders(p, m, today, out);
  if (out.length) {
    for (const r of out) db.reminders.unshift({ id: uid('r'), level: r.level, text: r.text, refId: r.refId, date: r.date, read: false });
    db.reminders = db.reminders.slice(0, 200);
    persist();
    pushAll(out);
    notifyBrowser(out);
  }
  db.meta.lastCheck = new Date().toISOString();
  return out.length;
}
/* 删除任务/节点后清理其残留提醒记录 */
function cleanOrphanReminders() {
  const taskIds = new Set(db.tasks.map(t => t.id));
  const milIds = new Set();
  db.projects.forEach(p => p.milestones.forEach(m => milIds.add(m.id)));
  db.reminders = db.reminders.filter(r => taskIds.has(r.refId) || milIds.has(r.refId));
}
/* 每日提醒时间到点触发一次检查 */
function dailyTick() {
  if (!db || !db.settings || !db.settings.reminderTime) return;
  const now = new Date();
  const hm = String(db.settings.reminderTime).split(':');
  const cur = now.getHours() * 60 + now.getMinutes();
  const target = (+hm[0] || 0) * 60 + (+hm[1] || 0);
  if (cur >= target && db.meta.lastDaily !== todayStr()) {
    db.meta.lastDaily = todayStr();
    persist();
    checkReminders();
  }
}

/* ---------------- 推送 ---------------- */
function pushAll(items) {
  const s = db.settings;
  if (!s || s.pushChannel === 'none') return;
  const lines = items.map(i => '· ' + i.text);
  const title = '工作台提醒（' + items.length + '条）';
  pushWechat(title, lines.join('\n'));
}
async function pushWechat(title, content) {
  const s = db.settings;
  const ch = s.pushChannel;
  const fail = msg => toast('微信推送失败：' + msg + '（可改用电脑端 reminder.py 脚本推送）');
  if (ch === 'wecom') {
    if (!s.wecomWebhook) return fail('未填Webhook');
    try {
      const res = await fetch(s.wecomWebhook, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msgtype: 'text', text: { content: (title + '\n' + content).slice(0, 2000) } })
      });
      const j = await res.json();
      if (j.errcode === 0) { toast('已推送到企业微信 ✓'); return; }
      fail('errcode=' + j.errcode);
    } catch (e) { fail('网络/CORS拦截'); }
  } else if (ch === 'pushplus') {
    if (!s.pushplusToken) return fail('未填Token');
    imgPing('https://www.pushplus.plus/send?token=' + encodeURIComponent(s.pushplusToken) +
      '&title=' + encodeURIComponent(title) + '&content=' + encodeURIComponent(content) + '&template=txt',
      'PushPlus');
  } else if (ch === 'serverchan') {
    if (!s.serverchanKey) return fail('未填SendKey');
    imgPing('https://sctapi.ftqq.com/' + encodeURIComponent(s.serverchanKey) + '.send?title=' +
      encodeURIComponent(title) + '&desp=' + encodeURIComponent(content), 'Server酱');
  }
}
function imgPing(url, name) {
  /* 浏览器跨域无法读取响应内容：用 no-cors 发送并做中性提示，避免误报“失败” */
  fetch(url + '&_t=' + Date.now(), { mode: 'no-cors' })
    .then(() => toast('已向' + name + '发送推送，请到微信查收 ✓'))
    .catch(() => toast(name + '推送请求已发出（若未收到，请检查token/网络）'));
}
function notifyBrowser(items) {
  const s = db.settings;
  if (!s || !s.browserNotify) return;
  if (typeof Notification === 'undefined') return;
  if (Notification.permission === 'granted') {
    items.slice(0, 3).forEach(i => { try { new Notification('工作台提醒', { body: i.text }); } catch (e) { /* 忽略 */ } });
  }
}

/* ---------------- AI 解析：日期/时间 ---------------- */
function detectDate(s, base) {
  const today = base || new Date();
  const mk = (y, mo, d) => new Date(y, mo - 1, d);
  let m;
  m = s.match(/(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})日?/);
  if (m) { const d = mk(+m[1], +m[2], +m[3]); return d; }
  m = s.match(/(\d{1,2})月(\d{1,2})日?/);
  if (m) {
    let d = mk(today.getFullYear(), +m[1], +m[2]);
    if (d < today) d = mk(today.getFullYear() + 1, +m[1], +m[2]);
    return d;
  }
  m = s.match(/下个?月(\d{1,2})(日|号)?/);
  if (m) {
    const d = mk(today.getFullYear(), today.getMonth() + 2, +m[1]);
    return d;
  }
  m = s.match(/下个?月/);
  if (m) {
    const d = mk(today.getFullYear(), today.getMonth() + 2, 1);
    return d;
  }
  m = s.match(/年底|年末|年终/);
  if (m) {
    let d = mk(today.getFullYear(), 12, 31);
    if (d < today) d = mk(today.getFullYear() + 1, 12, 31);
    return d;
  }
  m = s.match(/(\d{1,2})号/);
  if (m) {
    let d = mk(today.getFullYear(), today.getMonth() + 1, +m[1]);
    if (d < today) d = mk(today.getFullYear(), today.getMonth() + 2, +m[1]);
    return d;
  }
  m = s.match(/(\d+)天后/);
  if (m) { const d = new Date(today); d.setDate(d.getDate() + +m[1]); return d; }
  m = s.match(/(大后天|后天|明天|明日|今天|今日)/);
  if (m) {
    const off = m[1] === '大后天' ? 3 : m[1] === '后天' ? 2 : m[1] === '明天' || m[1] === '明日' ? 1 : 0;
    const d = new Date(today); d.setDate(d.getDate() + off); return d;
  }
  m = s.match(/(本周|下周|周|星期)([一二三四五六日天])/);
  if (m) {
    const wd = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '日': 0, '天': 0 }[m[2]];
    const cur = today.getDay();
    let off = wd - cur;
    if (m[1] === '下周') off += 7;
    else if (m[1] === '本周') { if (off < 0) off += 7; }
    else { if (off <= 0) off += 7; }
    const d = new Date(today); d.setDate(d.getDate() + off); return d;
  }
  if (/月底|月末/.test(s)) {
    let d = mk(today.getFullYear(), today.getMonth() + 1, 0);
    if (d < today) d = mk(today.getFullYear(), today.getMonth() + 2, 0);
    return d;
  }
  return null;
}
function detectTime(s) {
  let m = s.match(/(上午|下午|晚上|中午|早上)?\s*([0-9一二三四五六七八九十]{1,2})\s*[点时:：]\s*([0-9一二三四五六七八九十]{1,2})?分?/);
  if (m) {
    let h = /^\d+$/.test(m[2]) ? +m[2] : cn2num(m[2]);
    if (isNaN(h)) return '';
    const ap = m[1];
    if ((ap === '下午' || ap === '晚上') && h < 12) h += 12;
    if (ap === '中午' && h < 12) h += 12;
    const min = m[3] ? (/^\d+$/.test(m[3]) ? +m[3] : cn2num(m[3])) : 0;
    return (h < 10 ? '0' + h : h) + ':' + (min < 10 ? '0' + min : min);
  }
  m = s.match(/(上午|早上|中午|下午|晚上)/);
  if (m) return m[1] === '下午' || m[1] === '晚上' ? '18:00' : '09:00';
  return '';
}
const DATE_TIME_RE = /(大后天|后天|明天|明日|今天|今日|每天|每日|天天|每周[一二三四五六日天]|每星期[一二三四五六日天]|每月\d{1,2}(日|号)?|每个月|每季度|每季|(每隔|每|隔)[0-9一二三四五六七八九十两]{1,3}天|隔天|隔日|下个?月\d{1,2}(日|号)?|下个?月|年底|年末|年终|本周[一二三四五六日天]|下周[一二三四五六日天]|周[一二三四五六日天]|星期[一二三四五六日天]|月底|月末|\d{4}[-/年.]\d{1,2}[-/月.]\d{1,2}日?|\d{1,2}月\d{1,2}(日|号)?|\d{1,2}号|\d+天后)((上午|下午|晚上|中午|早上)?\s*[0-9一二三四五六七八九十]{1,2}\s*[点时:：]\s*(?:[0-9一二三四五六七八九十]{1,2}\s*分?)?)?(前|之前|以前|以内|内|完成前)?/g;
const LEAD_RE = /^(请|麻烦|记得|提醒我|帮我|帮忙|把|请在|要在|需要在|务必|一定|尽快|完成|提交|处理|跟进|落实|组织|开展|做好|进行)/;

/* ---------------- AI 解析：主入口 ---------------- */
function parseInput(text) {
  const src = String(text || '').replace(/\s+/g, ' ').trim();
  if (!src) return null;
  const r = {
    title: '', desc: src, category: 'daily', type: 'once', cycle: 'daily', cycleDays: 3,
    weekday: null, monthDay: null,
    startDate: '', dueDate: '', dueTime: '', projectName: '', milestone: false, hits: []
  };
  const hit = k => r.hits.push(k);
  if (/领导|老板|上级|交代|安排|指示|布置|吩咐|要求我/.test(src)) { r.category = 'leader'; hit('分类：领导交代'); }
  else if (/责任状|军令状|考核|承诺书|签约目标|年度目标|指标/.test(src)) { r.category = 'responsibility'; hit('分类：责任状'); }
  else hit('分类：日常工作');
  if (/每天|每日|天天/.test(src)) { r.type = 'recurring'; r.cycle = 'daily'; hit('周期：每天'); }
  else if (/每季度|每季/.test(src)) { r.type = 'recurring'; r.cycle = 'quarterly'; hit('周期：每季度'); }
  else if (/每月|每个月/.test(src)) { r.type = 'recurring'; r.cycle = 'monthly'; hit('周期：每月'); }
  else if (/(每|隔)\s*([0-9一二三四五六七八九十两]{1,3})\s*天/.test(src)) {
    const n = cn2num(RegExp.$2);
    r.type = 'recurring'; r.cycle = 'custom'; r.cycleDays = n > 0 ? n : 3; hit('周期：每' + (n > 0 ? n : 3) + '天');
  }
  else if (/隔天|隔日/.test(src)) { r.type = 'recurring'; r.cycle = 'custom'; r.cycleDays = 2; hit('周期：每2天'); }
  else if (/每周|每星期/.test(src)) { r.type = 'recurring'; r.cycle = 'weekly'; hit('周期：每周'); }
  /* 硬规则补齐：每月X号 / 每周X 的精确日子 */
  const hc = detectHardCycle(src);
  if (hc.cycle) {
    r.type = 'recurring'; r.cycle = hc.cycle;
    if (hc.cycle === 'custom' && hc.cycleDays) r.cycleDays = hc.cycleDays;
    if (hc.monthDay != null) { r.monthDay = hc.monthDay; hit('每月' + hc.monthDay + '号'); }
    if (hc.weekday != null) { r.weekday = hc.weekday; hit('每周' + ['日','一','二','三','四','五','六'][hc.weekday]); }
  }
  const dd = detectDate(src);
  if (dd) { r.dueDate = fmtDate(dd); hit('日期：' + r.dueDate); }
  const dt = detectTime(src);
  if (dt) { r.dueTime = dt; hit('时间：' + dt); }
  const pm = src.match(/【([^】]+)】/);
  if (pm) r.projectName = pm[1].trim();
  else {
    const pm2 = src.match(/([\u4e00-\u9fa5A-Za-z0-9]{2,12}项目)/);
    if (pm2) {
      const name = pm2[1];
      const bad = /[\d点时]/.test(name) || /(每天|每日|每周|每月|早上|下午|晚上|更新|整理|查看|负责)/.test(name) ||
        /(更新|跟进|查看|整理|完成|提交|负责)$/.test(name);
      if (!bad) r.projectName = name;
    }
  }
  if (r.projectName) {
    hit('项目：' + r.projectName);
    if (/节点|里程碑|封顶|验收|交付|进场|开工|竣工|完工|签约|回款|检查|评审|结算|出图|交底|测量|复核/.test(src)) { r.milestone = true; hit('识别为项目履约节点'); }
  }
  r.title = extractTitle(src);
  return r;
}
function extractTitle(src) {
  let s = src;
  s = s.replace(/【[^】]+】/g, '');
  s = s.replace(DATE_TIME_RE, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(LEAD_RE, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/^(领导交代|老板交代|领导安排|责任状|日常工作|领导|老板|上级)[:：]?/, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/(^|，|,)(把|请|麻烦|记得|提醒我|帮我|完成|提交|处理|跟进|落实)/g, '$1').replace(/\s+/g, ' ').trim();
  s = s.replace(/[。！？!?；;]+.*$/, '').trim();
  s = s.replace(/[,，、；;]?\s*(跟进|处理|落实|完成|提交)$/, '').trim();
  s = s.replace(/[,，。、；;：:\s]+$/, '').trim();
  s = s.replace(/^(领导交代|老板交代|领导安排|责任状|日常工作|领导|老板)[:：]?\s*/, '').trim();
  s = s.replace(/^(关于|进行|开展|做好|落实|推进|完成|组织)/, '').trim();
  if (s.length >= 2) return s.slice(0, 40);
  const first = src.split(/[。！？!?\n]/)[0].replace(/【[^】]+】/g, '').replace(DATE_TIME_RE, ' ').replace(LEAD_RE, ' ').replace(/\s+/g, ' ').trim();
  return first.slice(0, 40) || src.slice(0, 40);
}

/* ---------------- 可选：大模型 API 解析 ---------------- */
/* 硬规则周期检测：原文里有明确的周期词就定死，AI 无权覆盖（用户原文字面量 > AI 猜测） */
function detectHardCycle(text) {
  const t = text || '';
  const r = { cycle: null, monthDay: null, weekday: null, cycleDays: null };
  // 每月X号（含 每个月X号 / 每月初X / 每个月1号）
  let m = t.match(/每(?:个)?月(?:初)?\s*(\d{1,2})\s*号/);
  if (m) {
    r.cycle = 'monthly'; r.monthDay = Math.min(31, Math.max(1, +m[1]));
    return r;
  }
  // 每周X（周一~周日）
  const wmap = { '日': 0, '天': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6 };
  m = t.match(/每(?:周|星期|礼拜)([一二三四五六日天])/);
  if (m && m[1] in wmap) {
    r.cycle = 'weekly'; r.weekday = wmap[m[1]];
    return r;
  }
  // 每周（无具体天，取开始日期）→ 仍识别为每周
  if (/每(?:周|星期|礼拜)/.test(t)) { r.cycle = 'weekly'; return r; }
  // 每天 / 每日 / 天天
  if (/(每天|每日|天天|天天都要|每日都要)/.test(t)) { r.cycle = 'daily'; return r; }
  // 每季度 / 每季
  if (/(每季度|每季)/.test(t)) {
    const qm = t.match(/每季度(?:的)?\s*(\d{1,2})\s*号/);
    if (qm) { r.cycle = 'quarterly'; r.monthDay = Math.min(31, Math.max(1, +qm[1])); }
    else r.cycle = 'quarterly';
    return r;
  }
  // 每N天（每隔N天 / 每N天 / 隔N天）——支持中文数字
  m = t.match(/(?:每隔|每|隔)([0-9一二三四五六七八九十两]{1,3})\s*(?:天|日)/);
  if (m) {
    const cn = { '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 };
    let n = /^\d+$/.test(m[1]) ? +m[1] : (cn[m[1]] || (m[1].length === 2 && m[1][0] === '十' ? 10 + (cn[m[1][1]] || 0) : 3));
    r.cycle = 'custom'; r.cycleDays = Math.max(1, Math.min(31, n));
    return r;
  }
  return r;
}
async function parseWithAI(text) {
  const s = db.settings;
  if (!s.aiApiEnabled || !s.aiApiKey || !s.aiApiUrl) return null;
  try {
    // 1. 先跑硬规则（原文周期词优先，AI 无权覆盖）
    const hard = detectHardCycle(text);
    // 2. 注入用户偏好（学习/记忆）
    const mem = s.aiMemory || {};
    const memHints = [];
    if (mem.categoryHints && Object.keys(mem.categoryHints).length) {
      memHints.push('用户分类习惯：' + Object.entries(mem.categoryHints).map(([k, v]) => `含"${k}"→${v==='daily'?'日常工作':v==='leader'?'领导交代':'责任状'}`).join('，'));
    }
    if (mem.recentCorrections && mem.recentCorrections.length) {
      const tops = mem.recentCorrections.slice(-5);
      memHints.push('最近用户修正的模式（务必避免再错）：' + tops.map(c => c.summary).join('；'));
    }
    const sys = '你是一个拟人化的工作秘书。用户会粘贴口语化的工作描述（群消息、口述、标题段），你要把它精准解析为结构化任务。\n' +
      '【输出格式】严格只输出一个 JSON 对象（不要 Markdown、解释、注释）：\n' +
      '{"title":"≤15字精准标题（剔除时间描述如『每个月25号』、剔除客套词）",' +
      '"category":"daily|leader|responsibility",' +
      '"type":"once|recurring",' +
      '"cycle":"daily|weekly|monthly|quarterly|custom",' +
      '"cycleDays":1-31的数字（仅custom时）, ' +
      '"monthDay":1-31的数字（仅当cycle=monthly或quarterly，从原文『每月X号』严格提取X，绝不能用今天日期）, ' +
      '"weekday":0-6（仅当cycle=weekly，JS getDay口径：周日=0、周一=1…周六=6，从『每周X』提取）, ' +
      '"dueDate":"YYYY-MM-DD或空（一次性任务或下次具体日期）",' +
      '"dueTime":"HH:MM或空（精确时间点，没说就空，不要错猜）, ' +
      '"projectName":"项目名（无则空，不要乱造）",' +
      '"milestone":布尔（仅当含节点/里程碑/封顶/验收/交付等明确触发词时true）, ' +
      '"description":"原文（保留以便复盘）",' +
      '"confidence":0-1的整体置信度（你自己评估，模糊不清时<0.7）}\n' +
      '【特别注意】\n' +
      '1. 含『每月X号』『每个月初X』时 X 必须严格填入 monthDay；今天日期 ≠ 几号。今天是几号不要用，始终从原文提取。\n' +
      '2. 含『每周X』时 X 填入 weekday，不要填空。\n' +
      '3. 标题去时间/去客套：写"整理履约月报"而不是"每个月25号整理履约月报"。\n' +
      '4. 领导/老板明确交代的归 leader；责任状/绩效/承诺的归 responsibility；其余日常归 daily。\n' +
      '5. 周期任务识别词：周报/月报/汇总/提交/统计/跟进/盘点 等一般是 recurring。\n' +
      (memHints.length ? '\n【用户偏好】\n' + memHints.join('\n') : '');
    const res = await fetch(s.aiApiUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + s.aiApiKey },
      body: JSON.stringify({ model: s.aiApiModel || 'deepseek-v4-flash', messages: [{ role: 'system', content: sys }, { role: 'user', content: text }], temperature: 0, max_tokens: 1200 })
    });
    if (!res.ok) return null;
    const j = await res.json();
    const content = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    const m = content.match(/\{[\s\S]*\}/);
    if (!m) return null;
    const o = JSON.parse(m[0]);
    // 2. 硬规则合并：原文周期词 > AI 猜测
    const hardCycle = hard.cycle || null;
    // cycle：原文明确说了周期 → 以原文为准（AI 无权覆盖）
    const cycle = hardCycle || o.cycle || 'daily';
    // monthDay：原文「每月X号」> AI monthDay > 无
    const finalMD = hard.monthDay != null ? hard.monthDay : (o.monthDay || null);
    // weekday：原文「每周X」> AI weekday > 无
    const finalWD = hard.weekday != null ? hard.weekday : (o.weekday != null ? o.weekday : null);
    // type：原文有周期词 → 强制周期性；否则听 AI
    const type = hardCycle ? 'recurring' : (o.type === 'recurring' ? 'recurring' : 'once');
    // cycleDays：custom 且原文有 N → 用原文；否则 AI
    const finalCD = hard.cycleDays != null ? hard.cycleDays : Math.max(1, +o.cycleDays || 3);
    // 3. 字段来源标注（前端展示【原】/【？】）
    const src = {
      monthDay: hard.monthDay != null ? 'rule' : (o.monthDay ? 'ai' : 'none'),
      weekday: hard.weekday != null ? 'rule' : (o.weekday != null ? 'ai' : 'none'),
      cycle: hardCycle ? 'rule' : 'ai',
      title: o.title ? 'ai' : 'rule',
      dueDate: o.dueDate ? 'ai' : 'none',
      category: o.category ? 'ai' : 'rule',
    };
    return {
      title: o.title || extractTitle(text), desc: text,
      category: o.category || 'daily', type: type,
      cycle: cycle, cycleDays: finalCD,
      monthDay: finalMD, weekday: finalWD,
      startDate: '', dueDate: o.dueDate || '', dueTime: o.dueTime || '', projectName: o.projectName || '', milestone: !!o.milestone,
      confidence: typeof o.confidence === 'number' ? o.confidence : 0.8,
      hits: ['AI 解析'], source: src,
      // 保留 AI 原始输出（用于偏差检测）
      _ai: o
    };
  } catch (e) { return null; }
}
/* 兜底：从原文提取「每月X号」「X号」 */
function extractMonthDay(text) {
  let m = text.match(/每(?:个)?月(?:初)?\s*(\d{1,2})\s*号/);
  if (m) return Math.min(31, Math.max(1, +m[1]));
  m = text.match(/(\d{1,2})\s*号/);
  if (m) { const n = +m[1]; if (n >= 1 && n <= 31) return n; }
  return null;
}
/* 兜底：从原文提取「每周X」 */
function extractWeekday(text) {
  const map = { '日': 0, '天': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6 };
  const m = text.match(/每(?:周|星期|礼拜)([一二三四五六日天])/);
  if (m) return map[m[1]] ?? null;
  return null;
}
/* ---------------- AI 学习 / 记忆 ---------------- */
function ensureMemory() {
  const s = db.settings;
  if (!s.aiMemory) s.aiMemory = { categoryHints: {}, recentCorrections: [], patterns: {} };
  if (!s.aiMemory.categoryHints) s.aiMemory.categoryHints = {};
  if (!s.aiMemory.recentCorrections) s.aiMemory.recentCorrections = [];
  if (!s.aiMemory.patterns) s.aiMemory.patterns = {};
  return s.aiMemory;
}
/* 比较 AI 建议 vs 用户实际保存的差异，记录到学习记忆 */
function recordCorrection(input, aiSuggested, finalSaved) {
  if (!aiSuggested) return;
  const mem = ensureMemory();
  const diffs = [];
  const ai = aiSuggested._ai || {};
  if (aiSuggested.monthDay && finalSaved.monthDay && aiSuggested.monthDay !== finalSaved.monthDay) {
    diffs.push(`monthDay 从 ${aiSuggested.monthDay} 改为 ${finalSaved.monthDay}（原文含具体日期时优先原文）`);
  }
  if (aiSuggested.weekday != null && finalSaved.weekday != null && aiSuggested.weekday !== finalSaved.weekday) {
    diffs.push(`weekday 从 ${aiSuggested.weekday} 改为 ${finalSaved.weekday}`);
  }
  if (aiSuggested.category && finalSaved.category && aiSuggested.category !== finalSaved.category) {
    diffs.push(`分类从 ${aiSuggested.category} 改为 ${finalSaved.category}`);
  }
  if (aiSuggested.dueDate && finalSaved.dueDate && aiSuggested.dueDate !== finalSaved.dueDate) {
    diffs.push(`截止日期从 ${aiSuggested.dueDate} 改为 ${finalSaved.dueDate}`);
  }
  if (aiSuggested.cycle && finalSaved.cycle && aiSuggested.cycle !== finalSaved.cycle) {
    diffs.push(`周期从 ${aiSuggested.cycle} 改为 ${finalSaved.cycle}`);
  }
  if (!diffs.length) return;
  // 提取学习词条
  if (finalSaved.category === 'daily' || finalSaved.category === 'leader' || finalSaved.category === 'responsibility') {
    const keywords = extractKeywords(input);
    for (const kw of keywords) {
      if (kw.length >= 2 && !mem.categoryHints[kw]) mem.categoryHints[kw] = finalSaved.category;
    }
  }
  // 记录最近修正（最多 20 条）
  const summary = diffs.join('；');
  mem.recentCorrections.push({ input: input.slice(0, 60), summary, when: new Date().toISOString() });
  if (mem.recentCorrections.length > 20) mem.recentCorrections = mem.recentCorrections.slice(-20);
  toast('已记住本次调整，下次识别会更好');
}
function extractKeywords(text) {
  // 简单分词：取 2-6 字的中文片段作为候选关键词
  const kws = [];
  const cleaned = text.replace(/[【】()（）\[\]「」、，。！？!?\d]/g, ' ').replace(/\s+/g, ' ').trim();
  const parts = cleaned.split(' ');
  for (const p of parts) {
    if (p.length >= 2 && p.length <= 6) kws.push(p);
  }
  return kws;
}

/* ---------------- 状态统计 ---------------- */
function dueStats() {
  const today = todayStr();
  let overdue = 0, todayDue = 0, week = 0;
  const collect = (due, status) => {
    if (!due || status === 'done') return;
    const d = diffDays(today, due);
    if (d < 0) overdue++;
    else if (d === 0) todayDue++;
    else if (d <= 7) week++;
  };
  for (const t of db.tasks) {
    if (t.type === 'once') collect(t.dueDate, t.status);
    else { const nd = nextOccurrence(t); if (nd) collect(nd, t.status); }
  }
  for (const p of db.projects) for (const m of p.milestones) collect(m.dueDate, m.status);
  const projCount = db.projects.filter(p => p.status !== 'done').length;
  return { overdue, todayDue, week, projCount };
}
function upcomingList() {
  const today = todayStr();
  const items = [];
  for (const t of db.tasks) {
    if (t.status === 'done') continue;
    if (t.type === 'once') {
      if (t.dueDate) items.push({ date: t.dueDate, title: t.title, cat: t.category, type: 'task', kind: 'once', sub: (t.dueTime ? t.dueTime : ''), refId: t.id });
    } else {
      const nd = nextOccurrence(t);
      if (nd) items.push({ date: nd, title: t.title, cat: t.category, type: 'task', kind: 'recurring', sub: CYCLES[t.cycle] + ' · 下次', refId: t.id });
    }
  }
  for (const p of db.projects) for (const m of p.milestones) {
    if (m.status === 'done' || !m.dueDate) continue;
    items.push({ date: m.dueDate, title: m.name, cat: 'project', type: 'milestone', kind: 'milestone', sub: '项目：' + p.name, refId: p.id, projectId: p.id });
  }
  items.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
  return items.filter(i => { const d = diffDays(today, i.date); return d >= -30 && d <= 14; });
}

/* ============================================================
 * 渲染
 * ============================================================ */
const $ = id => document.getElementById(id);

function renderAll() { renderHome(); renderTasks(); renderProjects(); renderAIProjects(); renderMe(); renderBoard(); renderNotiBadge(); }
function renderNotiBadge() {
  const n = db.reminders.filter(r => !r.read).length;
  const b = $('notiBadge');
  b.textContent = n;
  b.classList.toggle('hidden', n === 0);
}

/* ---- 首页 ---- */
function renderHome() {
  const st = dueStats();
  $('statOverdue').textContent = st.overdue;
  $('statToday').textContent = st.todayDue;
  $('statWeek').textContent = st.week;
  $('statProjects').textContent = st.projCount;
  const today = todayStr();
  $('topDate').textContent = (new Date().getMonth() + 1) + '月' + new Date().getDate() + '日 周' + WEEK_CN[new Date().getDay()];
  const items = upcomingList();
  const box = $('homeUpcoming');
  if (!items.length) { box.innerHTML = '<div class="empty"><div class="big"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 12l2.6 2.6L16 9.5"/></svg></div>未来14天暂无到期事项</div>'; return; }
  /* 五分组：紧急 / 临期 / 周期任务 / 项目节点 / 后续 */
  const groups = [
    { key: 'urgent', label: '紧急 · 逾期与今日', cls: 'hg-red' },
    { key: 'soon', label: '临期 · 未来3天', cls: 'hg-orange' },
    { key: 'recur', label: '周期任务 · 下次执行', cls: 'hg-blue' },
    { key: 'proj', label: '项目履约节点', cls: 'hg-purple' },
    { key: 'later', label: '后续 · 4-14天', cls: 'hg-gray' }
  ];
  const bucket = { urgent: [], soon: [], recur: [], proj: [], later: [] };
  for (const i of items) {
    const dd = diffDays(today, i.date);
    if (i.kind === 'milestone') bucket.proj.push(i);
    else if (i.kind === 'recurring') bucket.recur.push(i);
    else if (dd <= 0) bucket.urgent.push(i);
    else if (dd <= 3) bucket.soon.push(i);
    else bucket.later.push(i);
  }
  box.innerHTML = groups.map(g => {
    const arr = bucket[g.key];
    if (!arr.length) return '';
    return '<div class="hg-group ' + g.cls + '">' +
      '<div class="hg-head"><span class="hg-dot"></span>' + g.label + '<span class="hg-cnt">' + arr.length + '项</span></div>' +
      arr.slice(0, 10).map(i => {
        const d = parseDateStr(i.date);
        const dd = diffDays(today, i.date);
        const dl = daysLabel(dd);
        const catCls = i.type === 'milestone' ? 'c-responsibility' : (CATS[i.cat] ? CATS[i.cat].cls : 'c-daily');
        const catLabel = i.type === 'milestone' ? '履约节点' : (CATS[i.cat] ? CATS[i.cat].label : '');
        const dateTxt = (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + (dl.text || '');
        return '<div class="hg-item" data-ref="' + esc(i.refId) + '" data-pid="' + esc(i.projectId || '') + '">' +
          '<div class="hg-date">' + dateTxt + '</div>' +
          '<div><div class="hg-title">' + esc(i.title) + '</div>' +
          '<div class="hg-sub"><span class="badge-cat ' + catCls + '">' + catLabel + '</span> ' + esc(i.sub) + '</div></div></div>';
      }).join('') + '</div>';
  }).join('');
}

/* ---- 任务 ---- */
let catFilter = 'all', typeFilter = 'all';
function renderTasks() {
  const list = db.tasks.filter(t => {
    if (catFilter !== 'all' && t.category !== catFilter) return false;
    if (typeFilter === 'once' && t.type !== 'once') return false;
    if (typeFilter === 'recurring' && t.type !== 'recurring') return false;
    if (typeFilter === 'undone' && t.status === 'done') return false;
    if (typeFilter === 'done' && t.status !== 'done') return false;
    return true;
  });
  const box = $('taskList');
  if (!list.length) { box.innerHTML = '<div class="empty"><div class="big"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5 5h14l3 7v7a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-7z"/></svg></div>没有符合条件的任务</div>'; return; }
  const today = todayStr();
  box.innerHTML = list.map(t => {
    const cat = CATS[t.category] || CATS.daily;
    const nd = t.type === 'once' ? t.dueDate : nextOccurrence(t);
    const dl = daysLabel(nd ? diffDays(today, nd) : NaN);
    const typeTxt = t.type === 'recurring' ? '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 3v6h-6"/></svg> ' + CYCLES[t.cycle] + (t.cycle === 'custom' ? '(' + (t.cycleDays || 3) + '天)' : '') : '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M8 3h8l-1.5 5H9.5z"/><path d="M10 8v8h4V8"/></svg> 一次性';
    return '<div class="task-item" data-id="' + esc(t.id) + '">' +
      '<button class="task-check' + (t.status === 'done' ? ' done' : '') + '" data-act="toggle" aria-label="标记完成/恢复">' + (t.status === 'done' ? '✓' : '') + '</button>' +
      '<div class="task-body"><div class="task-title' + (t.status === 'done' ? ' done-text' : '') + '">' + esc(t.title) + '</div>' +
      '<div class="task-meta"><span class="badge-cat ' + cat.cls + '">' + cat.label + '</span>' +
      '<span class="badge-status st-' + esc(t.status) + '">' + esc(TSTATUS[t.status] || '') + '</span>' +
      '<span class="badge-days ' + (dl.cls || 'd-far') + '">' + (t.type === 'recurring' ? '下次' : '') + dl.text + '</span>' +
      '<span style="font-size:11px;color:var(--muted)">' + typeTxt + '</span></div>' +
      (t.desc ? '<div class="task-desc">' + esc(t.desc) + '</div>' : '') +
      (t.type === 'recurring' && t.lastDoneDate ? '<div class="task-desc">最近完成：' + esc(t.lastDoneDate) + '</div>' : '') +
      '</div><div class="task-ops"><button class="op-btn" data-act="edit"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg></button><button class="op-btn del" data-act="del"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg></button></div></div>';
  }).join('');
}

/* ---- 项目 ---- */
function renderProjects() {
  const box = $('projectList');
  if (!db.projects.length) { box.innerHTML = '<div class="empty"><div class="big"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M5 21V4"/><path d="M5 4c4-1 7 2 11 1v9c-4 1-7-2-11-1"/></svg></div>还没有项目，点右下角「＋」新建，或到 AI录入 粘贴群消息自动创建</div>'; return; }
  const today = todayStr();
  box.innerHTML = db.projects.map(p => {
    const total = p.milestones.length;
    const done = p.milestones.filter(m => m.status === 'done').length;
    const pct = total ? Math.round(done / total * 100) : 0;
    const endDl = p.endDate ? daysLabel(diffDays(today, p.endDate)) : { text: '', cls: '' };
    return '<div class="card proj-card" data-id="' + esc(p.id) + '">' +
      '<div class="proj-head"><div><div class="proj-name">' + esc(p.name) + '</div>' +
      '<div class="proj-sub">' + (p.party ? esc(p.party) + ' · ' : '') + (p.contractNo ? esc(p.contractNo) : '') + '</div></div>' +
      '<div style="display:flex; align-items:center; gap:6px"><span class="badge-status st-' + esc(p.status === 'active' ? 'doing' : p.status) + '">' + (p.status === 'active' ? '履约中' : esc(TSTATUS[p.status] || '')) + '</span>' +
      '<button class="icon-btn danger" data-act="pdel" title="删除项目" style="width:32px;height:32px;padding:0;color:var(--red)"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg></button></div></div>' +
      '<div class="prog-wrap"><div class="prog-label"><span>节点 ' + done + '/' + total + '</span>' +
      (endDl.text ? '<span class="badge-days ' + endDl.cls + '">计划完成' + endDl.text + '</span>' : '') + '</div>' +
      '<div class="progress"><i style="width:' + pct + '%"></i></div></div></div>';
  }).join('');
}
function openProjectDetail(pid, fromHash) {
  currentProjectId = pid;
  renderProjectDetail();
  $('projectDetail').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
  syncTitle('projects');
  if (!fromHash) {
    suppressHash = true;
    const target = '#/project/' + encodeURIComponent(pid);
    if (location.hash !== target) { try { location.hash = target; } catch (e) { /* 忽略 */ } }
    suppressHash = false;
  }
}
function closeProjectDetail(skipHash) {
  $('projectDetail').classList.add('hidden');
  document.body.style.overflow = '';
  currentProjectId = null;
  if (!skipHash) {
    const h = parseHash();
    if (h.projectId) {
      suppressHash = true;
      try { location.hash = '#/projects'; } catch (e) { /* 忽略 */ }
      suppressHash = false;
    }
  }
}
function renderProjectDetail() {
  const p = db.projects.find(x => x.id === currentProjectId);
  if (!p) return closeProjectDetail();
  $('pdName').textContent = p.name;
  const today = todayStr();
  $('pdInfo').innerHTML =
    (p.party ? '甲方：' + esc(p.party) + '<br>' : '') +
    (p.contractNo ? '合同：' + esc(p.contractNo) + '<br>' : '') +
    (p.startDate ? '开始：' + esc(p.startDate) + '　' : '') + (p.endDate ? '计划完成：' + esc(p.endDate) : '') +
    (p.desc ? '<br>备注：' + esc(p.desc) : '');
  const total = p.milestones.length, done = p.milestones.filter(m => m.status === 'done').length;
  $('pdProgText').textContent = done + '/' + total;
  $('pdProgBar').style.width = (total ? Math.round(done / total * 100) : 0) + '%';
  const ml = $('milestoneList');
  if (!total) ml.innerHTML = '<div class="empty"><div class="big"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M5 21V4"/><path d="M5 4c4-1 7 2 11 1v9c-4 1-7-2-11-1"/></svg></div>还没有节点，点「＋ 添加节点」或到 AI录入 粘贴群消息自动生成</div>';
  else ml.innerHTML = p.milestones.map(m => {
    const dl = daysLabel(m.dueDate ? diffDays(today, m.dueDate) : NaN);
    return '<div class="milestone-row" data-id="' + esc(m.id) + '">' +
      '<div class="mil-row-top"><div><div class="mil-name">' + esc(m.name) + '</div>' +
      '<div class="mil-sub">节点日期 ' + esc(m.dueDate || '未定') + '　<span class="badge-days ' + (dl.cls || 'd-far') + '">' + dl.text + '</span></div></div>' +
      '<span class="badge-status st-' + esc(m.status === 'notstarted' ? 'todo' : m.status) + '">' + esc(MSTATUS[m.status] || '') + '</span></div>' +
      (m.desc ? '<div class="mil-sub">' + esc(m.desc) + '</div>' : '') +
      (m.followUps && m.followUps.length ? '<div class="followup-box fu-list">' + m.followUps.slice().reverse().map(f =>
        '<div><span class="fu-date">' + esc(f.date) + '</span> ' + esc(f.content) + '</div>').join('') + '</div>' : '') +
      '<div style="display:flex; gap:6px; margin-top:8px; flex-wrap:wrap">' +
      '<button class="btn btn-ghost btn-sm" data-act="fu"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V6z"/><path d="M14 2v4h4"/><path d="M9 13h6M9 17h4"/></svg> 跟进</button>' +
      (m.status === 'done' ? '' : '<button class="btn btn-green btn-sm" data-act="mdone">✓ 完成</button>') +
      '<button class="btn btn-ghost btn-sm" data-act="medit">编辑</button>' +
      '<button class="btn btn-danger btn-sm" data-act="mdel">删除</button></div></div>';
  }).join('');
  const fups = [];
  p.milestones.forEach(m => (m.followUps || []).forEach(f => fups.push({ date: f.date, content: f.content, ms: m.name })));
  fups.sort((a, b) => a.date < b.date ? 1 : -1);
  $('pdFollowups').innerHTML = fups.length ? fups.map(f =>
    '<div class="followup-box" style="margin-top:8px"><span class="fu-date">' + esc(f.date) + '</span> <b>[' + esc(f.ms) + ']</b> ' + esc(f.content) + '</div>').join('')
    : '<div class="empty" style="padding:18px">暂无跟进记录。节点前每周提醒时，点「跟进」记录进展。</div>';
}

/* ---- AI 视图 ---- */
function renderAIProjects() {
  const sel = $('aiProject');
  const cur = sel.value;
  sel.innerHTML = '<option value="">（不关联）</option>' + db.projects.map(p => '<option value="' + esc(p.id) + '">' + esc(p.name) + '</option>').join('');
  if (cur) sel.value = cur;
}
function fillAIResult(r) {
  aiParsed = r;
  $('aiTitle').value = r.title;
  $('aiCategory').value = r.category;
  $('aiType').value = r.type;
  $('aiCycle').value = r.cycle;
  $('aiCycleDays').value = r.cycleDays;
  $('aiWeekday').value = r.weekday != null && r.weekday !== '' ? String(r.weekday) : String(1);
  $('aiMonthDay').value = r.monthDay ? String(r.monthDay) : String(1);
  $('aiCycleRow').style.display = r.type === 'recurring' ? '' : 'none';
  if (r.type === 'recurring') syncCycleUI('ai'); else $('aiCycleOptsRow').style.display = 'none';
  syncAIDueLabel();
  $('aiDueDate').value = r.dueDate || '';
  $('aiDueTime').value = r.dueTime || '';
  $('aiMilestone').checked = r.milestone;
  $('aiDesc').value = r.desc;
  if (r.projectName) {
    const hit = db.projects.find(p => p.name === r.projectName);
    if (hit) $('aiProject').value = hit.id;
    else { $('aiProject').value = ''; $('aiNewProject').value = r.projectName; }
  }
  $('aiNewProjBox').style.display = $('aiProject').value ? 'none' : '';
  // 拟人化：置信度 + 字段来源 + 温和提示
  const conf = (typeof r.confidence === 'number') ? r.confidence : 0;
  const src = r.source || {};
  const confPct = Math.round(conf * 100);
  let confTag = conf >= 0.85 ? 's-green' : conf >= 0.65 ? 's-green' : 's-red';
  const confText = conf >= 0.85 ? 'AI 把握十足' : conf >= 0.65 ? '大致还行，有不确定的地方' : '不太确定，建议核验';
  const tags = ['分类', '类型', '周期'];
  let warnHints = [];
  if (src.monthDay === 'rule') warnHints.push('每月几号是从原文提取的');
  else if (src.monthDay === 'ai' && r.cycle) warnHints.push('AI 推测的每月几号');
  if (src.weekday === 'rule') warnHints.push('每周几是从原文提取的');
  else if (src.weekday === 'ai' && r.cycle === 'weekly') warnHints.push('AI 推测的每周几');
  $('aiConf').innerHTML = '' +
    '<span class="mode-tag ' + confTag + '" style="margin-right:6px">' + confPct + '% 把握</span>' +
    '<span style="color:var(--muted)">' + confText + '</span>' +
    (warnHints.length ? '<br><span style="font-size:11px;color:var(--orange)">⚠ ' + warnHints.join('；') + '</span>' : '');
  $('aiResult').classList.remove('hidden');
  $('aiResult').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function getAIProjectTarget() {
  const sel = $('aiProject').value;
  if (sel) return db.projects.find(p => p.id === sel);
  const name = $('aiNewProject').value.trim();
  if (name) {
    let p = db.projects.find(x => x.name === name);
    if (!p) { p = { id: uid('p'), name: name, party: '', contractNo: '', startDate: todayStr(), endDate: '', status: 'active', desc: '', createdAt: new Date().toISOString(), milestones: [] }; db.projects.push(p); }
    return p;
  }
  return null;
}

/* ---- 我的 ---- */
function renderMe() {
  const s = db.settings;
  $('pushChannel').value = s.pushChannel;
  $('wecomWebhook').value = s.wecomWebhook || '';
  $('pushplusToken').value = s.pushplusToken || '';
  $('serverchanKey').value = s.serverchanKey || '';
  $('reminderTime').value = s.reminderTime || '09:00';
  $('browserNotify').checked = !!s.browserNotify;
  $('aiApiEnabled').checked = !!s.aiApiEnabled;
  $('aiApiUrl').value = s.aiApiUrl || '';
  $('aiApiKey').value = s.aiApiKey || '';
  $('aiApiModel').value = s.aiApiModel || 'deepseek-v4-flash';
  $('cloudSync').checked = !!s.cloudSync;
  $('jsonbinKey').value = s.jsonbinKey || '';
  $('jsonbinBinId').value = s.jsonbinBinId || '';
  $('giteeOwner').value = s.giteeOwner || '';
  $('giteeRepo').value = s.giteeRepo || '';
  $('giteeToken').value = s.giteeToken || '';
  const backend = s.syncBackend || (giteeEnabled() ? 'gitee' : 'jsonbin');
  document.querySelectorAll('#view-me [data-backend]').forEach(b => b.classList.toggle('active', b.dataset.backend === backend));
  $('cloudGiteeBox').classList.toggle('hidden', backend !== 'gitee');
  $('cloudJsonbinBox').classList.toggle('hidden', backend !== 'jsonbin');
  syncPushFields();
  syncAiApiBox();
  syncCloudBox();
  const labels = { none: '未配置', wecom: '企业微信', pushplus: 'PushPlus', serverchan: 'Server酱' };
  $('pushStateTag').textContent = labels[s.pushChannel] || '未配置';
  $('pushHelpText').textContent = s.pushChannel === 'none'
    ? '未配置推送通道。配置后：任务/节点到期前提醒会直接推送到微信（见下方指引）。'
    : '已启用 ' + labels[s.pushChannel] + '。提醒触发时会自动推送微信，也可点「发送测试消息」验证。';
  const tag = $('dataModeTag');
  const hint = $('dataModeHint');
  if (fileMode) { tag.textContent = '本地文件'; hint.innerHTML = '数据自动保存到电脑本地 data.json（配合 server.py）。<br>手机与电脑之间可用「自动双端同步」或「导出/导入」同步。'; }
  else { tag.textContent = '浏览器存储'; hint.innerHTML = '数据保存在当前浏览器（手机/电脑各自独立）。<br>多端同步：开启「自动双端同步」自动完成；也可手动「导出/导入」。'; }
  if (!cloudEnabled()) cloudState('未开启', '');
  else if (backend === 'gitee') cloudState('Gitee 待同步', 's-blue');
  else if (!s.jsonbinBinId) cloudState('待首次同步', 's-blue');
  // AI 学习记忆
  renderAIMemory();
}
function renderAIMemory() {
  const s = db.settings;
  const mem = s.aiMemory || { categoryHints: {}, recentCorrections: [] };
  const cnt = (mem.recentCorrections || []).length + Object.keys(mem.categoryHints || {}).length;
  $('aiMemTag').textContent = '学习 ' + cnt + ' 条';
  const list = $('aiMemList');
  const hints = mem.categoryHints || {};
  const corrects = (mem.recentCorrections || []).slice(-3).reverse();
  const parts = [];
  if (Object.keys(hints).length) {
    parts.push('<div style="margin-bottom:4px"><b>分类词库：</b>' +
      Object.entries(hints).map(([k, v]) => '「' + esc(k) + '」→' + (v === 'daily' ? '日常' : v === 'leader' ? '领导' : '责任状')).join('，') + '</div>');
  }
  if (corrects.length) {
    parts.push('<div><b>最近修正：</b><ul style="margin:4px 0 0; padding-left:18px">' +
      corrects.map(c => '<li style="margin-bottom:2px"><span style="color:var(--muted)">' + esc((c.input || '').slice(0, 18)) + '</span> → ' + esc(c.summary) + '</li>').join('') + '</ul></div>');
  }
  if (!parts.length) list.innerHTML = '<span style="color:var(--muted)">暂无学习记录。下次 AI 录入后尝试修正，下次识别会更准。</span>';
  else list.innerHTML = parts.join('');
}
function showFullMemory() {
  const s = db.settings;
  const mem = s.aiMemory || {};
  const lines = [];
  lines.push('【分类词库】' + Object.keys(mem.categoryHints || {}).length + ' 条');
  for (const [k, v] of Object.entries(mem.categoryHints || {})) lines.push('  · 「' + k + '」→ ' + (v === 'daily' ? '日常工作' : v === 'leader' ? '领导交代' : '责任状'));
  lines.push('');
  lines.push('【最近修正】' + (mem.recentCorrections || []).length + ' 条');
  for (const c of (mem.recentCorrections || []).slice().reverse()) {
    lines.push('  · [' + (c.when || '').slice(0, 16) + '] ' + c.input + ' → ' + c.summary);
  }
  alert(lines.join('\n'));
}
function syncCloudBox() {
  $('cloudBox').classList.toggle('hidden', !$('cloudSync').checked);
}
function syncPushFields() {
  const ch = $('pushChannel').value;
  $('fWecom').classList.toggle('hidden', ch !== 'wecom');
  $('fPushplus').classList.toggle('hidden', ch !== 'pushplus');
  $('fServerchan').classList.toggle('hidden', ch !== 'serverchan');
}
function syncAiApiBox() { $('aiApiBox').classList.toggle('hidden', !$('aiApiEnabled').checked); }

/* ---- 提醒中心 ---- */
function renderNoti() {
  const box = $('notiList');
  if (!db.reminders.length) { box.innerHTML = '<div class="empty"><div class="big"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 0 0-9.3-5"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/><path d="M6.3 6.3C4.5 7.8 3 9.5 3 17h13"/><path d="M3 3l18 18"/></svg></div>暂无提醒记录</div>'; return; }
  box.innerHTML = db.reminders.map(r => {
    const lev = r.level || 'info';
    return '<div class="noti-item' + (r.read ? '' : ' unread') + '">' + esc(r.text) +
      '<div style="margin-top:4px"><span class="noti-time">' + esc((r.date || '').replace('T', ' ').slice(5, 16)) + '</span>' +
      '<span class="noti-lev n-' + lev + '">' + ({ info: '提示', warn: '提醒', urgent: '紧急' }[lev] || '提醒') + '</span></div></div>';
  }).join('');
}

/* ---------------- 弹窗/交互 ---------------- */
function openModal(id) { const el = $(id); if (el) el.classList.remove('hidden'); }
function closeModal(id) { const el = $(id); if (el) el.classList.add('hidden'); }
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 2600);
}
function confirmBox(text, onYes) {
  $('confirmText').innerHTML = text;
  window._confirmYes = onYes;
  openModal('modalConfirm');
}

/* 任务表单 */
/* 周期选项联动：每周几 / 每月几号（t 任务表单 与 ai AI表单 共用） */
function syncAIDueLabel() {
  const rec = $('aiType').value === 'recurring';
  $('aiDueLabel').textContent = rec ? '首次执行日（基准）' : '截止日期';
  $('aiDueBox').style.opacity = rec ? '0.7' : '1';
  $('aiDueHint').classList.toggle('hidden', !rec);
}
function syncCycleUI(prefix) {
  const c = $((prefix === 'ai' ? 'ai' : 't') + 'Cycle').value;
  $(prefix + 'CycleDaysBox').style.display = c === 'custom' ? '' : 'none';
  const showWeek = c === 'weekly';
  const showMonth = c === 'monthly' || c === 'quarterly';
  $(prefix + 'WeekdayBox').style.display = showWeek ? '' : 'none';
  $(prefix + 'MonthDayBox').style.display = showMonth ? '' : 'none';
  $(prefix + 'CycleOptsRow').style.display = (showWeek || showMonth) ? '' : 'none';
}
function openTaskForm(task) {
  editingTaskId = task ? task.id : null;
  $('taskModalTitle').textContent = task ? '编辑任务' : '新建任务';
  $('tTitle').value = task ? task.title : '';
  $('tCategory').value = task ? task.category : 'daily';
  $('tType').value = task ? task.type : 'once';
  $('tCycle').value = task ? (task.cycle || 'daily') : 'daily';
  $('tCycleDays').value = task ? (task.cycleDays || 3) : 3;
  const startD = task && task.startDate ? parseDateStr(task.startDate) : new Date();
  $('tWeekday').value = task && task.weekday != null && task.weekday !== '' ? String(task.weekday) : String(startD.getDay());
  $('tMonthDay').value = task && task.monthDay ? String(task.monthDay) : String(startD.getDate());
  $('tStartDate').value = task ? (task.startDate || todayStr()) : todayStr();
  $('tDueDate').value = task ? (task.dueDate || '') : '';
  $('tDueTime').value = task ? (task.dueTime || '') : '';
  $('tStatus').value = task ? task.status : 'todo';
  $('tDesc').value = task ? (task.desc || '') : '';
  const rec = (task ? task.type : 'once') === 'recurring';
  $('tCycleRow').style.display = rec ? '' : 'none';
  $('tDueLabel').textContent = rec ? '基准日期' : '截止日期 *';
  $('tDueBox').style.opacity = rec ? '0.55' : '1';
  $('tDueDate').disabled = rec;
  if (rec) syncCycleUI('t');
  else $('tCycleOptsRow').style.display = 'none';
  $('btnDelTask').classList.toggle('hidden', !task);
  openModal('modalTask');
}
function saveTaskForm() {
  const title = $('tTitle').value.trim();
  if (!title) { toast('请填写任务标题'); return; }
  const type = $('tType').value;
  const data = {
    title: title,
    category: $('tCategory').value,
    type: type,
    cycle: $('tCycle').value,
    cycleDays: Math.max(1, +$('tCycleDays').value || 3),
    weekday: type === 'recurring' && $('tCycle').value === 'weekly' ? +$('tWeekday').value : null,
    monthDay: type === 'recurring' && ($('tCycle').value === 'monthly' || $('tCycle').value === 'quarterly') ? +$('tMonthDay').value : null,
    startDate: $('tStartDate').value || todayStr(),
    dueDate: type === 'once' ? $('tDueDate').value : '',
    dueTime: $('tDueTime').value,
    status: $('tStatus').value,
    desc: $('tDesc').value.trim()
  };
  if (type === 'once' && !data.dueDate) { toast('一次性任务请填写截止日期'); return; }
  if (editingTaskId) {
    const t = db.tasks.find(x => x.id === editingTaskId);
    Object.assign(t, data);
    toast('任务已更新');
  } else {
    db.tasks.unshift(Object.assign({ id: uid('t'), createdAt: new Date().toISOString(), lastDoneDate: null, reminded: {} }, data));
    toast('任务已创建');
  }
  editingTaskId = null;
  persist();
  closeModal('modalTask');
  renderAll();
  checkReminders();
}

/* 项目表单 */
function openProjectForm(p) {
  editingProjectId = p ? p.id : null;
  $('projModalTitle').textContent = p ? '编辑项目' : '新建项目';
  $('pName').value = p ? p.name : '';
  $('pParty').value = p ? (p.party || '') : '';
  $('pContract').value = p ? (p.contractNo || '') : '';
  $('pStart').value = p ? (p.startDate || '') : '';
  $('pEnd').value = p ? (p.endDate || '') : '';
  $('pStatus').value = p ? p.status : 'active';
  $('pDesc').value = p ? (p.desc || '') : '';
  $('btnDelProject').classList.toggle('hidden', !p);
  openModal('modalProject');
}
function saveProjectForm() {
  const name = $('pName').value.trim();
  if (!name) { toast('请填写项目名称'); return; }
  const data = { name, party: $('pParty').value.trim(), contractNo: $('pContract').value.trim(), startDate: $('pStart').value, endDate: $('pEnd').value, status: $('pStatus').value, desc: $('pDesc').value.trim() };
  if (editingProjectId) {
    const p = db.projects.find(x => x.id === editingProjectId);
    Object.assign(p, data);
    toast('项目已更新');
  } else {
    db.projects.push(Object.assign({ id: uid('p'), createdAt: new Date().toISOString(), milestones: [] }, data));
    toast('项目已创建');
  }
  editingProjectId = null;
  persist();
  closeModal('modalProject');
  renderAll();
  if (currentProjectId) renderProjectDetail();
}
/* 节点表单 */
function openMilestoneForm(m) {
  editingMilestoneId = m ? m.id : null;
  $('milModalTitle').textContent = m ? '编辑节点' : '添加履约节点';
  $('mName').value = m ? m.name : '';
  $('mDue').value = m ? (m.dueDate || '') : '';
  $('mStatus').value = m ? m.status : 'notstarted';
  $('mDesc').value = m ? (m.desc || '') : '';
  $('btnDelMilestone').classList.toggle('hidden', !m);
  openModal('modalMilestone');
}
function saveMilestoneForm() {
  const p = db.projects.find(x => x.id === currentProjectId);
  if (!p) return;
  const name = $('mName').value.trim();
  const due = $('mDue').value;
  if (!name || !due) { toast('请填写节点名称和日期'); return; }
  if (editingMilestoneId) {
    const m = p.milestones.find(x => x.id === editingMilestoneId);
    Object.assign(m, { name, dueDate: due, status: $('mStatus').value, desc: $('mDesc').value.trim() });
    toast('节点已更新');
  } else {
    p.milestones.push({ id: uid('m'), name, dueDate: due, status: $('mStatus').value, desc: $('mDesc').value.trim(), followUps: [], reminded: {} });
    toast('节点已添加');
  }
  editingMilestoneId = null;
  persist();
  closeModal('modalMilestone');
  renderAll();
  renderProjectDetail();
  checkReminders();
}
function openFollowupForm(milestoneId) {
  followupMilestoneId = milestoneId;
  $('fuDate').value = todayStr();
  $('fuContent').value = '';
  openModal('modalFollowup');
}
function saveFollowup() {
  const content = $('fuContent').value.trim();
  if (!content) { toast('请填写跟进内容'); return; }
  const p = db.projects.find(x => x.id === currentProjectId);
  if (!p) return;
  const m = p.milestones.find(x => x.id === followupMilestoneId);
  if (!m) return;
  m.followUps.push({ date: $('fuDate').value || todayStr(), content: content });
  if (m.status === 'notstarted') m.status = 'ongoing';
  persist();
  closeModal('modalFollowup');
  renderAll();
  renderProjectDetail();
  toast('跟进记录已保存');
}

/* ============================================================
 * 台账看板：日历视图 + 台账列表（数据来自任务与项目节点）
 * ============================================================ */
let boardYear = new Date().getFullYear();
let boardMonth = new Date().getMonth();          /* 0-based */
let boardMode = 'calendar';                      /* calendar | ledger */
let boardSelDate = todayStr();

/* 周期任务在某区间内的所有发生日（不剔除已完成日，供台账展示） */
function occurrenceDatesAll(t, fromStr, toStr) {
  const out = [];
  if (t.type !== 'recurring') {
    if (t.dueDate && t.dueDate >= fromStr && t.dueDate <= toStr) out.push(t.dueDate);
    return out;
  }
  const end = parseDateStr(toStr);
  let cur = new Date(parseDateStr(fromStr));
  let guard = 0;
  while (cur <= end && guard < 400) {
    if (matchesOccurrence(t, cur)) out.push(fmtDate(cur));
    cur = new Date(cur.getTime() + DAY);
    guard++;
  }
  return out;
}

/* 某一天的事项清单：一次性任务按截止日、周期任务按发生日、节点按节点日 */
function boardItemsFor(dateStr) {
  const items = [];
  const dObj = parseDateStr(dateStr);
  if (!dObj) return items;
  for (const t of db.tasks) {
    if (t.type === 'once') {
      if (t.dueDate === dateStr) items.push({ kind: 'task', id: t.id, title: t.title, cat: t.category, time: t.dueTime || '', done: t.status === 'done', recurring: false, cycleLabel: '' });
    } else if (matchesOccurrence(t, dObj)) {
      items.push({ kind: 'task', id: t.id, title: t.title, cat: t.category, time: t.dueTime || '', done: t.lastDoneDate === dateStr || t.status === 'done', recurring: true, cycleLabel: CYCLES[t.cycle] || '' });
    }
  }
  for (const p of db.projects) for (const m of p.milestones) {
    if (m.dueDate === dateStr) items.push({ kind: 'milestone', id: m.id, pid: p.id, title: m.name, cat: 'project', time: '', done: m.status === 'done', recurring: false, cycleLabel: '' });
  }
  items.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  return items;
}

function boardMonthData() {
  const days = new Date(boardYear, boardMonth + 1, 0).getDate();
  const today = todayStr();
  const map = {};
  let total = 0, doneCnt = 0;
  for (let i = 1; i <= days; i++) {
    const s = fmtDate(new Date(boardYear, boardMonth, i));
    const items = boardItemsFor(s);
    const undone = items.filter(x => !x.done).length;
    map[s] = { items, undone };
    total += items.length;
    doneCnt += items.length - undone;
  }
  return { map, total, doneCnt, days, today };
}

function boardRowHtml(it) {
  if (it.kind === 'milestone') {
    return '<div class="bd-row" data-kind="milestone" data-pid="' + esc(it.pid) + '">' +
      '<span class="bd-flag" style="background:#f4ece0;color:#9c7438">节点</span>' +
      '<div class="bd-body"><div class="bd-title' + (it.done ? ' done-text' : '') + '">' + esc(it.title) + '</div>' +
      '<div class="bd-sub">履约节点' + (it.done ? ' · 已完成' : '') + '，点击查看项目</div></div></div>';
  }
  const cat = CATS[it.cat] || CATS.daily;
  return '<div class="bd-row" data-kind="task" data-id="' + esc(it.id) + '">' +
    '<button class="task-check' + (it.done ? ' done' : '') + '" data-act="toggle" aria-label="标记完成/恢复">' + (it.done ? '✓' : '') + '</button>' +
    '<div class="bd-body"><div class="bd-title' + (it.done ? ' done-text' : '') + '">' + esc(it.title) + '</div>' +
    '<div class="bd-sub"><span class="badge-cat ' + cat.cls + '">' + cat.label + '</span>' +
    (it.time ? '<span class="bd-time">' + esc(it.time) + '</span>' : '') +
    (it.cycleLabel ? '<span>' + esc(it.cycleLabel) + '</span>' : '') + '</div></div>' +
    '<button class="op-btn" data-act="edit" aria-label="编辑"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg></button></div>';
}

function renderBoard() {
  const data = boardMonthData();
  /* 本月统计 */
  const pct = data.total ? Math.round(data.doneCnt / data.total * 100) : 0;
  $('boardSummary').innerHTML = '<div class="card board-sum">' +
    '<div class="bnum"><div class="bv">' + data.total + '</div><div class="bl">本月事项</div></div>' +
    '<div class="bnum"><div class="bv" style="color:var(--green)">' + data.doneCnt + '</div><div class="bl">已完成</div></div>' +
    '<div class="bnum"><div class="bv" style="color:var(--red)">' + (data.total - data.doneCnt) + '</div><div class="bl">未完成</div></div>' +
    '<div style="flex:1; min-width:96px"><div class="prog-label"><span>完成率</span><span>' + pct + '%</span></div>' +
    '<div class="progress"><i style="width:' + pct + '%"></i></div></div></div>';
  const isCal = boardMode === 'calendar';
  $('boardCal').classList.toggle('hidden', !isCal);
  $('boardDayPanel').classList.toggle('hidden', !isCal);
  $('boardLedger').classList.toggle('hidden', isCal);
  if (isCal) { renderCal(data); renderBoardDay(); }
  else renderLedger(data);
}

function renderCal(data) {
  $('calTitle').textContent = boardYear + '年' + (boardMonth + 1) + '月';
  const firstWeekday = new Date(boardYear, boardMonth, 1).getDay();
  let html = '';
  for (let i = 0; i < firstWeekday; i++) html += '<div class="cal-cell blank"></div>';
  for (let d = 1; d <= data.days; d++) {
    const s = fmtDate(new Date(boardYear, boardMonth, d));
    const e = data.map[s];
    const isToday = s === data.today;
    const over = e.undone > 0 && s < data.today;
    let dots = '';
    if (e.items.length) {
      const cs = e.items.slice(0, 4).map(it => it.done ? '#5b8c6a' : (over ? '#b05f57' : (isToday ? '#b0864a' : '#40566b')));
      dots = '<div class="cal-dots">' + cs.map(c => '<i style="background:' + c + '"></i>').join('') + '</div>' +
        (e.items.length > 4 ? '<div class="cal-cnt">+' + (e.items.length - 4) + '</div>' : '');
    }
    html += '<div class="cal-cell' + (isToday ? ' today' : '') + (over ? ' over' : '') + (s === boardSelDate ? ' sel' : '') + '" data-date="' + s + '" role="button" tabindex="0" aria-label="' + (boardMonth + 1) + '月' + d + '日">' +
      '<span class="n">' + d + '</span>' + dots + '</div>';
  }
  $('calGrid').innerHTML = html;
}

function renderBoardDay() {
  const items = boardItemsFor(boardSelDate);
  const d = parseDateStr(boardSelDate);
  const undone = items.filter(i => !i.done).length;
  const today = todayStr();
  const late = undone > 0 && boardSelDate < today;
  $('boardDayPanel').innerHTML = '<div class="sec-head" style="padding-top:14px"><h3>事项明细</h3></div>' +
    '<div class="card" style="padding-top:4px; padding-bottom:6px">' +
    '<div class="ledger-head" style="padding:5px 0 2px"><span class="ledger-date">' + (d.getMonth() + 1) + '月' + d.getDate() + '日 · 周' + WEEK_CN[d.getDay()] + '</span>' +
    '<span class="ledger-cnt' + (late ? ' late' : '') + '">' + (items.length - undone) + '/' + items.length + ' 完成' + (late ? ' · 有逾期' : '') + '</span></div>' +
    (items.length ? items.map(boardRowHtml).join('') :
      '<div class="empty" style="padding:16px"><div class="big"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 12l2.6 2.6L16 9.5"/></svg></div>当天无事项</div>') +
    '</div>';
}

function renderLedger(data) {
  let html = '';
  for (let d = 1; d <= data.days; d++) {
    const s = fmtDate(new Date(boardYear, boardMonth, d));
    const e = data.map[s];
    if (!e.items.length) continue;
    const dd = parseDateStr(s);
    const late = e.undone > 0 && s < data.today;
    html += '<div class="card" style="padding-top:4px; padding-bottom:6px; margin-top:10px">' +
      '<div class="ledger-head" style="padding:6px 0 2px"><span class="ledger-date">' + (s === data.today ? '今天 · ' : '') + (dd.getMonth() + 1) + '月' + dd.getDate() + '日 · 周' + WEEK_CN[dd.getDay()] + '</span>' +
      '<span class="ledger-cnt' + (late ? ' late' : '') + '">' + (e.items.length - e.undone) + '/' + e.items.length + ' 完成' + (late ? ' · 有逾期' : '') + '</span></div>' +
      e.items.map(boardRowHtml).join('') + '</div>';
  }
  $('boardLedger').innerHTML = html || '<div class="empty"><div class="big"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="17" rx="3"/><path d="M8 2v4M16 2v4M3 9.5h18"/></svg></div>' + boardYear + '年' + (boardMonth + 1) + '月暂无事项记录</div>';
}

function boardRowClick(e) {
  const row = e.target.closest('.bd-row');
  if (!row) return;
  if (row.dataset.kind === 'milestone') {
    if (row.dataset.pid) openProjectDetail(row.dataset.pid);
    return;
  }
  const t = db.tasks.find(x => x.id === row.dataset.id);
  if (!t) return;
  const act = e.target.closest('[data-act]');
  if (!act) return;
  if (act.dataset.act === 'toggle') {
    if (t.type === 'recurring') {
      if (t.status === 'done') { t.status = 'todo'; toast('已恢复进行'); }
      else { t.lastDoneDate = todayStr(); t.status = 'todo'; toast('已记录本期完成，下次：' + (nextOccurrence(t) || '—')); }
    } else {
      t.status = t.status === 'done' ? 'todo' : 'done';
      toast(t.status === 'done' ? '已完成 ✓' : '已改为待办');
    }
    persist(); renderAll(); renderBoard(); checkReminders();
  } else if (act.dataset.act === 'edit') openTaskForm(t);
}

/* ---------------- 视图切换（hash 路由） ---------------- */
const VIEWS = ['home', 'tasks', 'projects', 'board', 'ai', 'me'];
const TITLES = { home: '首页', tasks: '我的任务', projects: '项目履约', board: '日历台账', ai: 'AI录入', me: '我的设置' };
let currentViewName = 'home';
let suppressHash = false;

function parseHash() {
  const h = (location.hash || '').replace(/^#\/?/, '').trim();
  const parts = h.split('/');
  const name = VIEWS.includes(parts[0]) ? parts[0] : 'home';
  return { name, projectId: parts[0] === 'project' && parts[1] ? decodeURIComponent(parts[1]) : null };
}
function syncTitle(name) {
  document.title = TITLES[name] ? TITLES[name] + ' · 工作台' : '工作台';
}
function switchView(name) {
  if (!VIEWS.includes(name)) name = 'home';
  currentViewName = name;
  if (name !== 'projects') closeProjectDetail(true);
  VIEWS.forEach(v => {
    $('view-' + v).classList.toggle('hidden', v !== name);
  });
  document.querySelectorAll('.bottom-nav button').forEach(b => b.classList.toggle('active', b.dataset.view === name));
  $('btnFab').classList.toggle('hidden', name !== 'tasks' && name !== 'projects');
  if (name === 'projects') { closeProjectDetail(); renderProjects(); }
  if (name === 'tasks') renderTasks();
  if (name === 'board') renderBoard();
  if (name === 'ai') renderAIProjects();
  if (name === 'me') renderMe();
  if (name === 'home') renderHome();
  syncTitle(name);
  if (!suppressHash) {
    const target = '#/' + name;
    if (location.hash !== target) { try { location.hash = target; } catch (e) { /* 忽略 */ } }
  }
  window.scrollTo(0, 0);
}
if (typeof window !== 'undefined') {
  window.addEventListener('hashchange', () => {
    if (suppressHash) return;
    const h = parseHash();
    if (h.projectId) { openProjectDetail(h.projectId, true); return; }
    if (h.name !== currentViewName || $('view-' + h.name).classList.contains('hidden')) {
      suppressHash = true;
      switchView(h.name);
      suppressHash = false;
    }
  });
}

/* ---------------- 事件绑定 ---------------- */
function bindEvents() {
  document.querySelectorAll('.bottom-nav button').forEach(b => b.addEventListener('click', () => switchView(b.dataset.view)));
  $('btnHomeSettings').addEventListener('click', () => switchView('me'));
  $('btnQuickTask').addEventListener('click', () => openTaskForm(null));
  $('btnQuickProject').addEventListener('click', () => openProjectForm(null));
  $('btnCheckNow').addEventListener('click', () => {
    const n = checkReminders(true);
    toast(n ? '已生成 ' + n + ' 条提醒' : '本次检查无新增提醒 ✓');
    renderNotiBadge();
  });
  $('btnNoti').addEventListener('click', () => { renderNoti(); openModal('modalNoti'); });
  $('btnMarkRead').addEventListener('click', () => { db.reminders.forEach(r => r.read = true); persist(); renderNoti(); renderNotiBadge(); });
  document.querySelectorAll('[data-close]').forEach(el => el.addEventListener('click', () => closeModal(el.dataset.close)));
  document.querySelectorAll('.overlay').forEach(ov => ov.addEventListener('click', e => { if (e.target === ov) ov.classList.add('hidden'); }));

  /* 统计卡跳转 */
  document.querySelectorAll('.stat-card').forEach(c => c.addEventListener('click', () => switchView(c.dataset.goto)));

  /* 首页时间线点击 → 定位 */
  $('homeUpcoming').addEventListener('click', e => {
    const item = e.target.closest('.hg-item');
    if (!item) return;
    if (item.dataset.pid) { openProjectDetail(item.dataset.pid); return; }
    switchView('tasks');
  });

  /* 任务筛选 */
  $('catFilter').addEventListener('click', e => {
    const chip = e.target.closest('.fchip'); if (!chip) return;
    catFilter = chip.dataset.cat;
    document.querySelectorAll('#catFilter .fchip').forEach(c => c.classList.toggle('active', c === chip));
    renderTasks();
  });
  $('typeFilter').addEventListener('click', e => {
    const chip = e.target.closest('.fchip'); if (!chip) return;
    typeFilter = chip.dataset.type;
    document.querySelectorAll('#typeFilter .fchip').forEach(c => c.classList.toggle('active', c === chip));
    renderTasks();
  });
  $('taskList').addEventListener('click', e => {
    const item = e.target.closest('.task-item'); if (!item) return;
    const t = db.tasks.find(x => x.id === item.dataset.id); if (!t) return;
    const act = e.target.closest('[data-act]');
    if (!act) return;
    const a = act.dataset.act;
    if (a === 'toggle') {
      if (t.type === 'recurring') {
        if (t.status === 'done') { t.status = 'todo'; toast('已恢复进行'); }
        else { t.lastDoneDate = todayStr(); t.status = 'todo'; toast('已记录本期完成，下次：' + (nextOccurrence(t) || '—')); }
      } else {
        t.status = t.status === 'done' ? 'todo' : 'done';
        toast(t.status === 'done' ? '已完成 ✓' : '已改为待办');
      }
      persist(); renderAll(); checkReminders();
    } else if (a === 'edit') openTaskForm(t);
    else if (a === 'del') {
      confirmBox('确定删除任务「' + esc(t.title) + '」？', () => {
        tombstone('task', t.id);
        db.tasks = db.tasks.filter(x => x.id !== t.id); cleanOrphanReminders();
        persist(); renderAll(); toast('已删除');
      });
    }
  });

  /* 台账看板 */
  $('boardModeBar').addEventListener('click', e => {
    const chip = e.target.closest('.fchip'); if (!chip) return;
    boardMode = chip.dataset.mode;
    document.querySelectorAll('#boardModeBar .fchip').forEach(c => c.classList.toggle('active', c === chip));
    renderBoard();
  });
  $('calPrev').addEventListener('click', () => {
    boardMonth--; if (boardMonth < 0) { boardMonth = 11; boardYear--; }
    if (boardSelDate.slice(0, 7) !== fmtDate(new Date(boardYear, boardMonth, 1)).slice(0, 7)) boardSelDate = fmtDate(new Date(boardYear, boardMonth, 1));
    renderBoard();
  });
  $('calNext').addEventListener('click', () => {
    boardMonth++; if (boardMonth > 11) { boardMonth = 0; boardYear++; }
    if (boardSelDate.slice(0, 7) !== fmtDate(new Date(boardYear, boardMonth, 1)).slice(0, 7)) boardSelDate = fmtDate(new Date(boardYear, boardMonth, 1));
    renderBoard();
  });
  $('calToday').addEventListener('click', () => {
    const n = new Date();
    boardYear = n.getFullYear(); boardMonth = n.getMonth(); boardSelDate = todayStr();
    renderBoard();
  });
  $('calGrid').addEventListener('click', e => {
    const cell = e.target.closest('.cal-cell');
    if (!cell || cell.classList.contains('blank') || !cell.dataset.date) return;
    boardSelDate = cell.dataset.date;
    renderCal(boardMonthData()); renderBoardDay();
  });
  $('boardDayPanel').addEventListener('click', boardRowClick);
  $('boardLedger').addEventListener('click', boardRowClick);

  /* 任务表单联动 */
  $('tType').addEventListener('change', () => {
    const rec = $('tType').value === 'recurring';
    $('tCycleRow').style.display = rec ? '' : 'none';
    $('tDueLabel').textContent = rec ? '基准日期' : '截止日期 *';
    $('tDueBox').style.opacity = rec ? '0.55' : '1';
    $('tDueDate').disabled = rec;
  });
  $('tCycle').addEventListener('change', () => { syncCycleUI('t'); });
  $('btnSaveTask').addEventListener('click', saveTaskForm);
  $('btnDelTask').addEventListener('click', () => {
    if (!editingTaskId) return;
    confirmBox('确定删除该任务？', () => {
      tombstone('task', editingTaskId);
      db.tasks = db.tasks.filter(x => x.id !== editingTaskId); cleanOrphanReminders();
      editingTaskId = null;
      closeModal('modalTask'); persist(); renderAll(); toast('已删除');
    });
  });

  /* 项目 */
  $('projectList').addEventListener('click', e => {
    const btn = e.target.closest('[data-act="pdel"]');
    if (btn) {
      const card = e.target.closest('.proj-card'); if (!card) return;
      const p = db.projects.find(x => x.id === card.dataset.id); if (!p) return;
      e.stopPropagation();
      confirmBox('确定删除项目「' + esc(p.name) + '」及其全部节点、跟进记录？', () => {
        tombstone('project', p.id);
        db.projects = db.projects.filter(x => x.id !== p.id); cleanOrphanReminders();
        persist(); renderAll(); toast('项目已删除');
      });
      return;
    }
    const card = e.target.closest('.proj-card'); if (!card) return;
    openProjectDetail(card.dataset.id);
  });
  $('btnBackProjects').addEventListener('click', closeProjectDetail);
  $('btnEditProject').addEventListener('click', () => {
    const p = db.projects.find(x => x.id === currentProjectId); if (p) openProjectForm(p);
  });
  $('btnDelProjectDetail').addEventListener('click', () => {
    const p = db.projects.find(x => x.id === currentProjectId); if (!p) return;
    confirmBox('确定删除项目「' + esc(p.name) + '」及其全部节点、跟进记录？', () => {
      tombstone('project', p.id);
      db.projects = db.projects.filter(x => x.id !== p.id); cleanOrphanReminders();
      currentProjectId = null;
      persist(); renderAll(); closeProjectDetail(true); toast('项目已删除');
    });
  });
  $('btnSaveProject').addEventListener('click', saveProjectForm);
  $('btnDelProject').addEventListener('click', () => {
    if (!editingProjectId) return;
    confirmBox('确定删除该项目及其全部节点、跟进记录？', () => {
      tombstone('project', editingProjectId);
      db.projects = db.projects.filter(x => x.id !== editingProjectId); cleanOrphanReminders();
      editingProjectId = null; closeModal('modalProject'); persist(); renderAll(); toast('已删除');
    });
  });
  $('btnAddMilestone').addEventListener('click', () => openMilestoneForm(null));
  $('milestoneList').addEventListener('click', e => {
    const row = e.target.closest('.milestone-row'); if (!row) return;
    const p = db.projects.find(x => x.id === currentProjectId); if (!p) return;
    const m = p.milestones.find(x => x.id === row.dataset.id); if (!m) return;
    const act = e.target.closest('[data-act]');
    if (!act) return;
    const a = act.dataset.act;
    if (a === 'fu') openFollowupForm(m.id);
    else if (a === 'mdone') {
      m.status = 'done'; persist(); renderAll(); renderProjectDetail(); checkReminders(); toast('节点已完成 ✓');
    }
    else if (a === 'medit') openMilestoneForm(m);
    else if (a === 'mdel') {
      confirmBox('确定删除节点「' + esc(m.name) + '」？', () => {
        tombstone('milestone', m.id);
        p.milestones = p.milestones.filter(x => x.id !== m.id); cleanOrphanReminders();
        persist(); renderAll(); renderProjectDetail(); toast('已删除');
      });
    }
  });
  $('btnSaveMilestone').addEventListener('click', saveMilestoneForm);
  $('btnDelMilestone').addEventListener('click', () => {
    if (!editingMilestoneId) return;
    const p = db.projects.find(x => x.id === currentProjectId); if (!p) return;
    confirmBox('确定删除该节点？', () => {
      tombstone('milestone', editingMilestoneId);
      p.milestones = p.milestones.filter(x => x.id !== editingMilestoneId); cleanOrphanReminders();
      editingMilestoneId = null; closeModal('modalMilestone'); persist(); renderAll(); renderProjectDetail(); toast('已删除');
    });
  });
  $('btnSaveFollowup').addEventListener('click', saveFollowup);

  /* AI */
  const EXAMPLES = [
    '明天下午3点前把周报发给领导',
    '领导交代：本周五前完成Q3经营分析报告',
    '责任状：12月31日前完成年度销售目标',
    '【示例·科技园区A栋项目】10月20日消防验收节点，记得跟进',
    '每天早上9点更新项目进度表',
    '每三天给甲方发一次进度周报'
  ];
  $('exampleChips').innerHTML = EXAMPLES.map(s => '<button class="ex-chip">' + esc(s) + '</button>').join('');
  $('exampleChips').addEventListener('click', e => {
    const chip = e.target.closest('.ex-chip'); if (!chip) return;
    $('aiInput').value = chip.textContent;
    $('aiInput').focus();
  });
  $('btnParse').addEventListener('click', async () => {
    const text = $('aiInput').value.trim();
    if (!text) { toast('请先粘贴或输入内容'); return; }
    $('btnParse').textContent = '正在解析…';
    $('btnParse').disabled = true;
    let r = await parseWithAI(text);
    if (!r) r = parseInput(text);
    $('btnParse').textContent = '智能识别并生成';
    $('btnParse').disabled = false;
    if (!r) { toast('未能识别'); return; }
    fillAIResult(r);
  });
  $('aiType').addEventListener('change', () => {
    const rec = $('aiType').value === 'recurring';
    $('aiCycleRow').style.display = rec ? '' : 'none';
    if (!rec) $('aiCycleOptsRow').style.display = 'none';
    else syncCycleUI('ai');
    syncAIDueLabel();
  });
  $('aiCycle').addEventListener('change', () => { syncCycleUI('ai'); });
  $('aiProject').addEventListener('change', () => {
    $('aiNewProjBox').style.display = $('aiProject').value ? 'none' : '';
    if ($('aiProject').value) $('aiNewProject').value = '';
  });
  $('btnCreateTask').addEventListener('click', () => {
    const title = $('aiTitle').value.trim();
    if (!title) { toast('请填写任务标题'); return; }
    const type = $('aiType').value;
    const task = {
      id: uid('t'), title: title, desc: $('aiDesc').value.trim() || (aiParsed ? aiParsed.desc : ''),
      category: $('aiCategory').value, type: type, cycle: $('aiCycle').value, cycleDays: Math.max(1, +$('aiCycleDays').value || 3),
      weekday: type === 'recurring' && $('aiCycle').value === 'weekly' ? +$('aiWeekday').value : null,
      monthDay: type === 'recurring' && ($('aiCycle').value === 'monthly' || $('aiCycle').value === 'quarterly') ? +$('aiMonthDay').value : null,
      startDate: type === 'recurring' ? ($('aiDueDate').value || todayStr()) : todayStr(),
      dueDate: type === 'once' ? $('aiDueDate').value : '',
      dueTime: $('aiDueTime').value, status: 'todo', createdAt: new Date().toISOString(), lastDoneDate: null, reminded: {}
    };
    if (type === 'once' && !task.dueDate) { toast('请填写截止日期'); return; }
    // 学习：检测用户对 AI 建议的修正
    if (aiParsed && aiParsed._ai) {
      recordCorrection(aiParsed.desc || $('aiInput').value, aiParsed, task);
    }
    db.tasks.unshift(task);
    getAIProjectTarget(); /* 若填了项目名则创建 */
    persist(); closeAIResult(); renderAll(); checkReminders();
    toast('任务已创建 ✓');
    switchView('tasks');
  });
  $('btnCreateMilestone').addEventListener('click', () => {
    const name = $('aiTitle').value.trim();
    const due = $('aiDueDate').value;
    if (!name || !due) { toast('请填写节点名称和节点日期'); return; }
    const p = getAIProjectTarget();
    if (!p) { toast('请选择或填写关联项目'); return; }
    p.milestones.push({ id: uid('m'), name: name, dueDate: due, status: 'notstarted', desc: $('aiDesc').value.trim(), followUps: [], reminded: {} });
    persist(); closeAIResult(); renderAll(); checkReminders();
    toast('项目节点已创建 ✓');
    openProjectDetail(p.id);
  });
  $('btnCancelAI').addEventListener('click', closeAIResult);
  function closeAIResult() { $('aiResult').classList.add('hidden'); aiParsed = null; }
  // AI 反馈按钮：好/坏
  $('btnAIFeedbackGood').addEventListener('click', () => {
    if (!aiParsed) return;
    const mem = ensureMemory();
    const summary = '用户确认准确：' + esc((aiParsed.title || '').slice(0, 12));
    mem.recentCorrections.push({ input: (aiParsed.desc || '').slice(0, 60), summary, positive: true, when: new Date().toISOString() });
    if (mem.recentCorrections.length > 20) mem.recentCorrections = mem.recentCorrections.slice(-20);
    toast('👍 收到！记住你说的对');
    document.getElementById('aiFeedbackBar').style.display = 'none';
  });
  $('btnAIFeedbackBad').addEventListener('click', () => {
    if (!aiParsed) return;
    /* 用户点错了时，引导 ta 去手动改字段 + 创建任务时 recordCorrection 会自动记录 */
    document.getElementById('aiFeedbackBar').style.display = 'none';
    toast('请直接修改下面的字段，然后点「创建任务」——我会记住你的修正');
  });
  $('btnViewMemory').addEventListener('click', showFullMemory);
  $('btnResetMemory').addEventListener('click', () => {
    if (!confirm('确认清空所有 AI 学习记忆？此操作不可撤销。')) return;
    db.settings.aiMemory = { categoryHints: {}, recentCorrections: [], patterns: {} };
    persist(); renderMe(); renderAIMemory();
    toast('学习记忆已清空');
  });

  /* 我的/设置 */
  $('pushChannel').addEventListener('change', syncPushFields);
  $('aiApiEnabled').addEventListener('change', syncAiApiBox);
  $('cloudSync').addEventListener('change', syncCloudBox);
  $('btnSaveSettings').addEventListener('click', () => {
    const s = db.settings;
    s.pushChannel = $('pushChannel').value;
    s.wecomWebhook = $('wecomWebhook').value.trim();
    s.pushplusToken = $('pushplusToken').value.trim();
    s.serverchanKey = $('serverchanKey').value.trim();
    s.reminderTime = $('reminderTime').value || '09:00';
    s.browserNotify = $('browserNotify').checked;
    s.aiApiEnabled = $('aiApiEnabled').checked;
    s.aiApiUrl = $('aiApiUrl').value.trim();
    s.aiApiKey = $('aiApiKey').value.trim();
    s.aiApiModel = $('aiApiModel').value.trim();
    s.cloudSync = $('cloudSync').checked;
    s.jsonbinKey = $('jsonbinKey').value.trim();
    s.jsonbinBinId = $('jsonbinBinId').value.trim();
    s.giteeOwner = $('giteeOwner').value.trim();
    s.giteeRepo = $('giteeRepo').value.trim();
    s.giteeToken = $('giteeToken').value.trim();
    /* 同步 giteeSync 兜底：cloudSync 开启且 Gitee 字段齐全 → 视为启用 */
    s.giteeSync = !!s.cloudSync && !!(s.giteeToken && s.giteeOwner && s.giteeRepo);
    persist(); renderMe(); toast('设置已保存');
    if (cloudEnabled()) { syncNow(); startAutoPull(); } else { if (autoPullTimer) { clearTimeout(autoPullTimer); autoPullTimer = null; } }
  });
  $('btnCloudSync').addEventListener('click', () => {
    /* 同步前先把当前表单里的值（特别是 Gitee 三件套）静默存到 db.settings，避免用户漏点保存 */
    const s = db.settings;
    if ($('giteeOwner')) s.giteeOwner = $('giteeOwner').value.trim();
    if ($('giteeRepo'))  s.giteeRepo  = $('giteeRepo').value.trim();
    if ($('giteeToken')) s.giteeToken = $('giteeToken').value.trim();
    if ($('jsonbinKey')) s.jsonbinKey = $('jsonbinKey').value.trim();
    if ($('jsonbinBinId')) s.jsonbinBinId = $('jsonbinBinId').value.trim();
    if ($('cloudSync')) s.cloudSync = $('cloudSync').checked;
    s.giteeSync = !!s.cloudSync && !!(s.giteeToken && s.giteeOwner && s.giteeRepo);
    syncNow();
  });
  /* 同步后端切换 */
  document.querySelectorAll('#view-me [data-backend]').forEach(b => b.addEventListener('click', () => {
    db.settings.syncBackend = b.dataset.backend;
    document.querySelectorAll('#view-me [data-backend]').forEach(x => x.classList.toggle('active', x === b));
    $('cloudGiteeBox').classList.toggle('hidden', b.dataset.backend !== 'gitee');
    $('cloudJsonbinBox').classList.toggle('hidden', b.dataset.backend !== 'jsonbin');
    persist();
  }));
  $('btnTestPush').addEventListener('click', () => {
    const s = db.settings;
    if (s.pushChannel === 'none') { toast('请先选择推送通道'); return; }
    pushWechat('工作台测试消息', '✅ 微信推送配置成功！\n之后任务/节点到期提醒都会推送到这里。\n时间：' + new Date().toLocaleString());
  });
  $('browserNotify').addEventListener('change', () => {
    if ($('browserNotify').checked && typeof Notification !== 'undefined' && Notification.permission === 'default') {
      Notification.requestPermission();
    }
  });
  $('btnExport').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(db, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = '工作台数据_' + todayStr() + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500); /* 延迟释放，避免部分iOS下载失败 */
    toast('已导出数据文件（含推送凭据，请勿外传）');
  });
  $('btnImport').addEventListener('click', () => $('importFile').click());
  $('importFile').addEventListener('change', e => {
    const f = e.target.files[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = ev => {
      try {
        const j = JSON.parse(ev.target.result);
        if (!j || !Array.isArray(j.tasks)) throw new Error('bad');
        confirmBox('导入将<b>覆盖</b>当前全部数据，确定继续？', () => {
          db = normalize(j);
          persist(); renderAll(); toast('数据已导入');
        });
      } catch (err) { toast('文件格式不正确'); }
    };
    reader.readAsText(f);
    e.target.value = '';
  });
  $('btnSeed').addEventListener('click', () => {
    confirmBox('将在现有数据上追加一套示例任务与示例项目，方便体验，确定？', () => {
      seedDemo(); persist(); renderAll(); toast('已追加示例数据');
    });
  });
  $('btnWipe').addEventListener('click', () => {
    confirmBox('<b style="color:#a05a52">⚠️ 将清空全部任务、项目与提醒记录，且不可恢复！</b>建议先导出备份。确定清空？', () => {
      db = defaultDb(); db.meta.seeded = true;
      persist(); renderAll(); toast('已清空');
    });
  });

  /* 确认弹窗 */
  $('btnConfirmYes').addEventListener('click', () => { closeModal('modalConfirm'); if (window._confirmYes) window._confirmYes(); window._confirmYes = null; });

  /* FAB */
  $('btnFab').addEventListener('click', () => {
    if (!$('view-tasks').classList.contains('hidden')) openTaskForm(null);
    else openProjectForm(null);
  });

  /* 无障碍：label 与输入控件自动关联（for/id） */
  document.querySelectorAll('.fgroup').forEach(g => {
    const label = g.querySelector('label');
    const input = g.querySelector('input:not([type=checkbox]):not([type=radio]), select, textarea');
    if (label && input && !input.id && !label.getAttribute('for')) {
      const id = 'f_' + Math.random().toString(36).slice(2, 8);
      input.id = id;
      label.setAttribute('for', id);
    }
  });

  /* Esc 关闭弹窗（确认框除外，避免误操作） */
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      document.querySelectorAll('.overlay:not(.hidden)').forEach(ov => {
        if (ov.id !== 'modalConfirm') ov.classList.add('hidden');
      });
    }
  });
}

/* ---------------- 小组件模式 (?widget=1) ---------------- */
const WIDGET_MODE = typeof location !== 'undefined' && new URLSearchParams(location.search).get('widget') === '1';
function renderWidget() {
  const st = dueStats();
  $('wOverdue').textContent = st.overdue;
  $('wToday').textContent = st.todayDue;
  $('wWeek').textContent = st.week;
  $('wProj').textContent = st.projCount;
  const today = todayStr();
  const items = upcomingList();
  const box = $('wList');
  if (!items.length) { box.innerHTML = '<div class="empty"><div class="big"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 12l2.6 2.6L16 9.5"/></svg></div>未来14天暂无到期事项</div>'; return; }
  box.innerHTML = items.slice(0, 8).map(i => {
    const d = parseDateStr(i.date);
    const dd = diffDays(today, i.date);
    const dl = daysLabel(dd);
    const catCls = i.type === 'milestone' ? 'c-responsibility' : (CATS[i.cat] ? CATS[i.cat].cls : 'c-daily');
    const catLabel = i.type === 'milestone' ? '履约节点' : (CATS[i.cat] ? CATS[i.cat].label : '');
    return '<div class="tl-item"><div class="tl-date"><div class="m">' + (d.getMonth() + 1) + '月</div><div class="d">' + d.getDate() + '</div></div>' +
      '<div class="tl-body"><div class="tl-title">' + esc(i.title) + '</div>' +
      '<div class="tl-sub"><span class="badge-cat ' + catCls + '">' + catLabel + '</span> <span class="badge-days ' + dl.cls + '">' + dl.text + '</span></div></div></div>';
  }).join('');
}
function widgetClock() {
  const now = new Date();
  $('wClock').textContent = (now.getHours() < 10 ? '0' : '') + now.getHours() + ':' + (now.getMinutes() < 10 ? '0' : '') + now.getMinutes();
  $('wDate').textContent = now.getFullYear() + '年' + (now.getMonth() + 1) + '月' + now.getDate() + '日 周' + WEEK_CN[now.getDay()];
}
function enterWidgetMode() {
  document.body.classList.add('widget-mode');
  VIEWS.forEach(v => $('view-' + v).classList.add('hidden'));
  $('view-widget').classList.remove('hidden');
  widgetClock();
  renderWidget();
  $('btnOpenFull').addEventListener('click', () => {
    const url = location.href.replace(/[?&]widget=1/, '');
    location.href = url;
  });
  setInterval(() => { widgetClock(); renderWidget(); }, 5 * 60 * 1000);
}

/* ---------------- 启动 ---------------- */
function init() {
  bindEvents();
  loadData().then(() => {
    if (WIDGET_MODE) {
      enterWidgetMode();
      if (cloudEnabled()) syncNow();
      return;
    }
    renderAll();
    /* 开启自动双向同步：每 30 秒静默拉取并合并 */
    if (cloudEnabled()) startAutoPull();
    /* 恢复上次视图：hash 路由 */
    const h = parseHash();
    if (h.projectId) {
      const p = db.projects.find(x => x.id === h.projectId);
      if (p) openProjectDetail(p.id, true);
      else switchView('projects');
    } else if (h.name !== 'home') {
      switchView(h.name);
    } else {
      syncTitle('home');
    }
    const n = checkReminders();
    if (n) toast('🔔 有 ' + n + ' 条新提醒，点击右上角铃铛查看');
    if (cloudEnabled()) syncNow(); /* 启动即自动双向同步一次 */
    setInterval(() => { checkReminders(); }, 10 * 60 * 1000);
    setInterval(dailyTick, 30 * 1000);
    if (typeof Notification !== 'undefined' && db.settings.browserNotify && Notification.permission === 'default') {
      setTimeout(() => Notification.requestPermission(), 1500);
    }
  });
}
if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', init);
}

/* Node 环境测试导出 */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { parseInput, detectDate, detectTime, extractTitle, occurrenceDates, nextOccurrence, diffDays, addDays, todayStr, buildTaskReminders, buildMilestoneReminders, CATS };
}
