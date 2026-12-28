// memory-assist —— 多层级记忆辅助系统
//
// 第一版（2026-11-03）：只做「注入」，验证通道。
// 第二版（2026-11-04）：加四级记忆 + 惰性降级 + 过期删除。
//
// 设计要点：
//   1. 没有常驻定时器 —— 每次 pre-step 时顺手跑一次 tick()（惰性衰减）。
//      好处：DSH 不开着的时候不会漏算；坏处：只在你说话时才结算。
//      对这个场景够用，而且不占资源。
//   2. 文件仍然权威：memories.json 是人能读能改的纯 JSON，插件只负责算级别。
//   3. 注入只发「一级」，其余级别等关键词匹配（下一版）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const name = 'memory-assist';

// connection：设置页那几个接口要用（ctx.connection.fetch.register）。
// tools：给模型注册 remember / search / forget 三个工具。
// 少了对应的 inject，apply 里读那个服务会抛。
export const inject = ['connection', 'tools'];

// 数据目录：优先读环境变量 MEMORY_ASSIST_DIR，没设就用 ~/.dsh/memory-assist。
// 这样换台机器、换个人用都不用改代码（0.2.1 之前这里写死了一个绝对路径）。
const MEMORY_DIR = (() => {
  const fromEnv = process.env.MEMORY_ASSIST_DIR;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return path.resolve(fromEnv.trim());
  return path.join(os.homedir(), '.dsh', 'memory-assist');
})();
const DB_FILE = path.join(MEMORY_DIR, 'memories.json');
// 遗忘海：被归档的条目搬到这里，主库只留活着的。
// 分文件是为了让主库不随时间膨胀 —— 注入和打分都只扫 memories.json。
const SEA_FILE = path.join(MEMORY_DIR, 'forgetful-sea.json');
// 最近说过的话（跨会话）。只存用户消息原文，保留最近 30 条，不参与打分、不进主库。
// 用途：新会话的第一句话能带上"你在别的窗口刚说过什么"。
const RECENT_FILE = path.join(MEMORY_DIR, 'recent.json');
const MISSES_FILE = path.join(MEMORY_DIR, 'misses.json'); // 差点命中但没过阈值的查询（用于补 keys）
const STATS_FILE = path.join(MEMORY_DIR, 'stats.json');   // 使用统计：只记计数，不记内容
const LAST_INJECTION_FILE = path.join(MEMORY_DIR, 'last-injection.json'); // 上一次注入的快照（现场回放用）
const RECENT_KEEP = 30;
const RECENT_SHOW = 3;
const SETTINGS_FILE = path.join(MEMORY_DIR, 'settings.json');
// settings.json 也走内存缓存（每轮都读，但平时不变）
let settingsCache = null;
const LEGACY_FILE = path.join(MEMORY_DIR, 'level1.json');
const DIAG_FILE = path.join(MEMORY_DIR, 'debug.log');

const DAY = 24 * 60 * 60 * 1000;
const DOWNGRADE_DAYS = 3; // 3 天没被提及 → 降一级
const LEVEL1_IDLE_DAYS = 14; // 一级不该因为"没人提"就掉太快，给它 14 天
const ARCHIVE_DAYS = 14; // 四级记忆 14 天没被升级 → 归档（不删除，原文留着）

// ── 生命周期三态 ──
// active   正常参与注入与召回
// pending  「待复核」：ttl 到期后停在这，不注入、不算事实，但条目不丢；
//          以后再被提到（remember 命中）就自动复活成 active
// archived 「遗忘海」：被淘汰但原文保留，不注入；可以人工捞回
const STATE_ACTIVE = 'active';
const STATE_PENDING = 'pending';
const STATE_ARCHIVED = 'archived';

/** 老条目没有 state 字段 → 一律当 active（向后兼容，不做数据迁移）。 */
function stateOf(it) {
  const s = it && it.state;
  if (s === STATE_PENDING || s === STATE_ARCHIVED) return s;
  return STATE_ACTIVE;
}

// ── 星级权重（第二步：开始参与注入与归档判断）──
// 设计：星级 = 有多重要，1~5，不随时间变；新鲜度单独算。
// 综合权重 w = wS × wF，用来决定"这一轮谁上常驻层"。
const STAR_BASE = 0.8;      // 1 星的权重
const STAR_STEP = 0.1;      // 每高一星 +0.1 → 0.80/0.90/1.00/1.10/1.20
const FRESH_DIVISOR = 30;   // 30 天不提及 → wF = 0.5
const ARCHIVE_WEIGHT = 0.2; // wF 掉到 0.2 以下（约 120 天）→ 归档
const ALWAYS_CAP = 9;       // 常驻层最多几条（含 pinned）
const GUARANTEE_DAYS = 30;  // 保底条件：5 星且这么多天内被提到

/** 距上次被真正提到的天数。 */
function stalenessDays(it, now) {
  const last = Math.max(
    Date.parse((it && it.lastMentionedAt) || '') || 0,
    Date.parse((it && it.lastUpgradedAt) || '') || 0,
  );
  if (last === 0) return 0;
  return Math.max(0, (now - last) / DAY);
}

/** 一条记忆的综合权重：星级 × 新鲜度。 */
function starWeight(it, now) {
  const star = starOf(it);
  const days = stalenessDays(it, now);
  const wS = STAR_BASE + STAR_STEP * (star - 1);
  const wF = 1 / (1 + days / FRESH_DIVISOR);
  return { star, days, wS, wF, w: wS * wF };
}

/**
 * 选常驻层：pinned 全进，其余按 w 降序补到 cap。
 * 保底：5 星且 30 天内被提到的，必须有一条在常驻里（挤掉权重最低的非 pinned）。
 */
function pickAlways(pool, now, cap = ALWAYS_CAP) {
  const pinned = pool.filter((it) => it.pinned === true);
  const rest = pool
    .filter((it) => it.pinned !== true)
    .map((it) => ({ it, w: starWeight(it, now).w }))
    .sort((a, b) => b.w - a.w
      // 同分时：最近提过的优先，再同就新的优先（避免并列靠数组顺序，导致玄学）
      || (Date.parse(b.it.lastMentionedAt) || 0) - (Date.parse(a.it.lastMentionedAt) || 0)
      || (Date.parse(b.it.createdAt) || 0) - (Date.parse(a.it.createdAt) || 0));

  const picked = [...pinned];
  for (const { it } of rest) {
    if (picked.length >= cap) break;
    picked.push(it);
  }
  if (picked.length > cap) picked.length = cap; // pinned 超预算时也只能截断

  const inPicked = (it) => picked.some((x) => x.id === it.id);
  const eligible = (it) => starOf(it) === 5 && stalenessDays(it, now) <= GUARANTEE_DAYS;
  if (!picked.some(eligible)) {
    const cand = rest.find(({ it }) => eligible(it));
    if (cand && !inPicked(cand.it)) {
      // 挤掉权重最低的非 pinned
      let worstIdx = -1;
      let worstW = Infinity;
      picked.forEach((it, i) => {
        if (it.pinned) return;
        const w = starWeight(it, now).w;
        if (w < worstW) { worstW = w; worstIdx = i; }
      });
      if (worstIdx >= 0) picked[worstIdx] = cand.it;
      else picked.push(cand.it);
    }
  }
  return picked;
}

// ── 星级（第一步：只加数据，不改任何注入/衰减行为）──
// 设计：星级表示"有多重要"，1~5，不随时间变；新鲜度另外算。
// 现在先用 level 映射出一个初始值，等行为切换时再改成真正的打分。
const STAR_MIN = 1;
const STAR_MAX = 5;

function starOf(it) {
  const s = Number(it && it.star);
  if (Number.isFinite(s) && s >= STAR_MIN && s <= STAR_MAX) return Math.round(s);
  // 没有 star 就按现有 level 推：pinned 5、一级 4、二级 3、三级 2、四级 1
  if (it && it.pinned === true) return 5;
  const lv = Math.min(4, Math.max(1, Number(it && it.level) || 2));
  return 5 - lv; // 1→4, 2→3, 3→2, 4→1
}
const MAX_LEVEL1 = 10;
// 一次 tick 最多降几条。防"两天没开会话、一开全库集体掉级"的 cliff（2026-11-29 实测一次掉 12 条）。
const MAX_DEMOTE_PER_TICK = 3; // 一级最多常驻几条，超了把最久没被提到的降回二级

// ---------------------------------------------------------------- 工具

function diag(msg) {
  try {
    if (!fs.existsSync(MEMORY_DIR)) fs.mkdirSync(MEMORY_DIR, { recursive: true });
    fs.appendFileSync(DIAG_FILE, `[${new Date().toISOString()}] ${msg}\n`);
  } catch {
    /* 诊断日志写不进去不影响主流程 */
  }
}

function readJson(file) {
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
  if (raw === '') return null;
  return JSON.parse(raw);
}

/**
 * 原子写：先写 <file>.tmp，再 rename 覆盖。
 *
 * 为什么必须这样（2026-12-09 定）：
 *   直接 fs.writeFileSync(file, ...) 是先截断再写 —— 写到一半断电/被 kill，
 *   磁盘上就只剩半截 JSON，下次读库直接解析失败，等于整个记忆库报废。
 *   rename 在同一磁盘上是原子操作：要么是旧文件，要么是完整新文件，没有中间态。
 *
 * 顺带：writeFileSync 默认不带 BOM（Windows 记事本也能正常打开）。
 */
function writeJson(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function newId() {
  return 'm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
}

// ---------------------------------------------------------------- 设置

const DEFAULT_SETTINGS = {
  enabled: true, // 总开关
  hitThreshold: 0.16, // 关键词命中阈值（0.15→0.16：压掉一条正好卡在 0.150 的负样本，召回没损失）
  maxPromote: 5, // 一轮最多临时提升几条
  maxChars: 1500, // 注入正文总字数上限
  mutedSessions: [], // 被静音的会话 id（这些窗口不注入）
  scopeFilter: true, // 按工作区/通道隔离：QQ 桥接里记的东西不串进个人窗口（false = 关掉这层过滤）
  starMode: true, // 星级模式：常驻层按「星级 × 新鲜度」选，不再按 level。false = 退回四级
  sessionGapMinutes: 30, // 会话收尾：距上次活动超过这么多分钟，就把"没提炼的原话"在下一段开头摆出来
  sessions: {}, // 见过的会话：{ [id]: { lastSeen } }，只用来在设置页列出来
};

function loadSettings() {
  // 同样走内存缓存：settings.json 每轮都要读，但绝大多数时候没变
  let st = null;
  try {
    st = fs.statSync(SETTINGS_FILE);
  } catch {
    st = null;
  }
  if (st && settingsCache && settingsCache.mtimeMs === st.mtimeMs && settingsCache.size === st.size) {
    return settingsCache.settings;
  }

  const s = readJson(SETTINGS_FILE);
  if (!s || typeof s !== 'object' || Array.isArray(s)) {
    return { ...DEFAULT_SETTINGS, mutedSessions: [], sessions: {} };
  }
  const out = { ...DEFAULT_SETTINGS, ...s };
  out.hitThreshold = Math.min(0.9, Math.max(0.05, Number(out.hitThreshold) || DEFAULT_SETTINGS.hitThreshold));
  out.maxPromote = Math.min(20, Math.max(0, Math.floor(Number(out.maxPromote) || 0)));
  out.maxChars = Math.min(8000, Math.max(200, Math.floor(Number(out.maxChars) || 0)));
  out.enabled = out.enabled !== false;
  out.mutedSessions = Array.isArray(out.mutedSessions) ? out.mutedSessions.filter((x) => typeof x === 'string').slice(0, 80) : [];
  out.sessions = out.sessions && typeof out.sessions === 'object' && !Array.isArray(out.sessions) ? out.sessions : {};
  if (st) settingsCache = { mtimeMs: st.mtimeMs, size: st.size, settings: out };
  return out;
}

/** 写设置：统一入口，写完把缓存作废。 */
function writeSettings(next) {
  writeJson(SETTINGS_FILE, next);
  settingsCache = null;
}

/** 记一下这个会话。只在"第一次见"或"上次记录超过 30 分钟"时返回 true（避免每步都写盘）。 */
function rememberSession(settings, id, nowIso, cwd) {
  if (!id) return false;
  const prev = settings.sessions[id];
  const stale = !prev || !prev.lastSeen || Date.now() - Date.parse(prev.lastSeen) > 30 * 60 * 1000;
  // cwd 是唯一能拿到的人话线索（header 里只有 id / createdAt / cwd / agentPreset，没有标题）
  settings.sessions[id] = { lastSeen: nowIso, cwd: cwd || (prev && prev.cwd) || '' };
  if (!stale) return false;

  // 只留最近 30 个
  const entries = Object.entries(settings.sessions).sort(
    (a, b) => (Date.parse(b[1].lastSeen) || 0) - (Date.parse(a[1].lastSeen) || 0),
  );
  settings.sessions = Object.fromEntries(entries.slice(0, 30));
  return true;
}

function saveSettings(next) {
  writeSettings(next);
  return next;
}

// ---------------------------------------------------------------- 数据

/**
 * 记忆库形状：
 * {
 *   version: 2,
 *   items: [
 *     {
 *       id, text, level,
 *       createdAt,          // 创建时间
 *       lastMentionedAt,    // 最后一次被提及（或创建）
 *       lastUpgradedAt,     // 最后一次升级（四级删除看这个）
 *       bounceFrom,         // 从哪一级被临时提升到一级（3→1 记 3，4→1 记 4）
 *       dueAt               // 时间记忆：到这一天自动升到二级（null 表示不是时间记忆）
 *     }
 *   ]
 * }
 */
function emptyDb() {
  return { version: 2, items: [] };
}

function migrateLegacy() {
  // 从旧的 level1.json 迁过来（第一次升级时用）
  try {
    const legacy = readJson(LEGACY_FILE);
    if (!legacy) return null;
    const list = Array.isArray(legacy) ? legacy : Array.isArray(legacy.items) ? legacy.items : [];
    if (list.length === 0) return null;
    const now = new Date().toISOString();
    const items = list
      .filter((it) => it && typeof it.text === 'string' && it.text.trim() !== '')
      .map((it) => ({
        id: newId(),
        text: it.text.trim(),
        level: Number(it.level) || 1,
        createdAt: now,
        lastMentionedAt: now,
        lastUpgradedAt: now,
        bounceFrom: null,
        dueAt: null,
      }));
    diag(`从 level1.json 迁移了 ${items.length} 条记忆`);
    return { version: 2, items };
  } catch (error) {
    diag(`迁移 level1.json 失败: ${error && error.message ? error.message : String(error)}`);
    return null;
  }
}

// memories.json 坏了的时候，绝不能拿空库去覆盖它。
// 2026-11-14 实测：文件里少一个逗号 → loadDb 抛 → 返回空库 → 下一次 remember 写回，
// 原来 2 条记忆全没了，而且返回 {"ok":true}。
let dbBroken = false;
let dbBrokenCopy = '';
let dbBrokenReason = '';
// 曾经成功读到过非空库。用来识别"文件突然不见了"——
// 以前这种情况会被当成空库，下一次写入就新建一个只有新条目的库（2026-11-14 实测）。
let hadDb = false;

// 内存缓存：文件没变（mtime + size 都没动）就直接用上次解析好的对象。
// 实测 1 万条时"读盘 + JSON.parse"占了大头（约 20~40 ms/次），而打分只要几 ms。
// 注意：只缓存解析结果，不缓存"该不该衰减"——tick 每次都照跑。
let dbCache = { mtimeMs: 0, size: -1, db: null };

/** 把坏文件另存一份（同一份坏文件只处理一次），并记下原因。 */
function markBroken(error) {
  if (dbBroken) return;
  dbBroken = true;
  try {
    if (fs.existsSync(DB_FILE)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      dbBrokenCopy = `${DB_FILE}.broken-${stamp}`;
      fs.copyFileSync(DB_FILE, dbBrokenCopy);
    }
  } catch {
    dbBrokenCopy = '';
  }
  const msg = error && error.message ? error.message : String(error);
  dbBrokenReason = msg;
  diag(`!! memories.json 现在不能用（${msg}）→ 已另存 ${dbBrokenCopy || '(没有可另存的原文件)'}，本次拒绝写入`);
}

let seaCache = { mtimeMs: 0, size: -1, sea: null };

/** 读遗忘海。文件不存在 = 空海（不是错误）。 */
function loadSea() {
  let st = null;
  try {
    st = fs.statSync(SEA_FILE);
  } catch {
    st = null;
  }
  if (!st) {
    seaCache = { mtimeMs: 0, size: -1, sea: null };
    return { items: [] };
  }
  if (seaCache.sea && seaCache.mtimeMs === st.mtimeMs && seaCache.size === st.size) return seaCache.sea;
  const raw = readJson(SEA_FILE);
  const sea = raw && Array.isArray(raw.items) ? raw : { items: [] };
  seaCache = { mtimeMs: st.mtimeMs, size: st.size, sea };
  return sea;
}

function writeSea(sea) {
  writeJson(SEA_FILE, sea);
  try {
    const st = fs.statSync(SEA_FILE);
    seaCache = { mtimeMs: st.mtimeMs, size: st.size, sea };
  } catch {
    seaCache = { mtimeMs: 0, size: -1, sea: null };
  }
}

let recentCache = { mtimeMs: 0, size: -1, recent: null };

/** 读"最近说过的话"。文件不存在 = 空。 */
function loadRecent() {
  let st = null;
  try {
    st = fs.statSync(RECENT_FILE);
  } catch {
    st = null;
  }
  if (!st) {
    recentCache = { mtimeMs: 0, size: -1, recent: null };
    return { items: [] };
  }
  if (recentCache.recent && recentCache.mtimeMs === st.mtimeMs && recentCache.size === st.size) return recentCache.recent;
  const raw = readJson(RECENT_FILE);
  const recent = raw && Array.isArray(raw.items) ? raw : { items: [] };
  recentCache = { mtimeMs: st.mtimeMs, size: st.size, recent };
  return recent;
}

function writeRecent(recent) {
  writeJson(RECENT_FILE, recent);
  try {
    const st = fs.statSync(RECENT_FILE);
    recentCache = { mtimeMs: st.mtimeMs, size: st.size, recent };
  } catch {
    recentCache = { mtimeMs: 0, size: -1, recent: null };
  }
}

// ---------------------------------------------------------------- 差点命中的查询
// 为什么要记：keys 覆盖率靠"写入时猜"永远补不全，得让真实查询暴露缺口。
// 只记 0.08~阈值 之间的（真正相关但差一口气），0.08 以下当噪音丢掉。
const MISS_LOW = 0.08;
const MISS_KEEP = 50;
const MISS_DEDUPE_MS = 7 * 86400000;

function emptyMisses() {
  return { items: [] };
}

function loadMisses() {
  const raw = readJson(MISSES_FILE);
  if (!raw || !Array.isArray(raw.items)) return emptyMisses();
  return raw;
}

function writeMisses(misses) {
  if (misses.items.length > MISS_KEEP) misses.items = misses.items.slice(-MISS_KEEP);
  writeJson(MISSES_FILE, misses);
}

/** 记一条"差点命中"的查询。同文本 7 天内不重复记。 */
/**
 * 是不是 DSH 自己注入的系统行（不是用户说的话）。
 * recordRecent 和 recordMiss 都要用同一套判定 —— 2026-12-12 发现
 * 「⚠ 想事情一律用中文」这种行被记进了"差点命中"（因为只给 recordRecent 做了过滤）。
 */
function isSystemLine(t) {
  if (/^[⚠⚠]/.test(t)) return true;
  if (/^(Time sampled|Elapsed since)/.test(t)) return true;
  if (/想事情一律用中文/.test(t) && t.length < 60) return true;
  return false;
}

function recordMiss(text, score, now) {
  const t = String(text || '').trim();
  if (t.length < 6) return false;
  if (isSystemLine(t)) return false;   // 系统注入的提示行不算"用户问的话"
  if (!(score >= MISS_LOW)) return false;
  const misses = loadMisses();
  const dup = misses.items.some((m) => m.q === t && (now - (Date.parse(m.ts) || 0)) < MISS_DEDUPE_MS);
  if (dup) return false;
  misses.items.push({ q: t.slice(0, 60), score: Math.round(score * 100) / 100, ts: new Date(now).toISOString() });
  writeMisses(misses);
  return true;
}

/** 取出并清空（只用一次，不反复显示）。 */
function takeMisses() {
  const misses = loadMisses();
  if (misses.items.length === 0) return [];
  const out = misses.items.slice();
  writeMisses(emptyMisses());
  return out;
}

// ---------------------------------------------------------------- 使用统计
// 只记计数，绝不记内容 —— 志愿者才敢用，导出时也能直接给人看。
// 冷启动：库小于 COLD_START_ITEMS 条时只记 rounds 和 items，不计命中率（否则前期数字没意义）。
const STATS_COLD_START = 10;
const STATS_KEEP_DAYS = 60;

function dayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 上一次注入的快照（2026-12-12）：现场回放用 —— "它刚才为什么记得这个"。 */
function recordInjection(always, related, hitInfo, chars, now) {
  try {
    const snap = {
      at: new Date(now).toISOString(),
      alwaysCount: always.length,
      chars: Number(chars) || 0,
      related: related.map((it) => ({
        id: it.id,
        text: String(it.text).slice(0, 40),
        star: starOf(it),
        why: (hitInfo && hitInfo.get(it.id) && hitInfo.get(it.id).why) || '',
      })),
    };
    writeJson(LAST_INJECTION_FILE, snap);
  } catch (err) {
    diag(`!! 注入快照写入失败：${err && err.message ? err.message : err}`);
  }
}

function loadLastInjection() {
  const raw = readJson(LAST_INJECTION_FILE);
  return raw && raw.at ? raw : null;
}

function loadStats() {
  const raw = readJson(STATS_FILE);
  if (!raw || typeof raw !== 'object' || !raw.days) return { version: 1, days: {}, totals: {} };
  return raw;
}

function writeStats(stats) {
  const keys = Object.keys(stats.days).sort();
  if (keys.length > STATS_KEEP_DAYS) {
    for (const k of keys.slice(0, keys.length - STATS_KEEP_DAYS)) delete stats.days[k];
  }
  writeJson(STATS_FILE, stats);
}

/**
 * 记一轮注入。sample = { hits, keyHits, literalHits, alwaysSum, items, firstHitRound, round }
 */
function recordStats(sample, now) {
  const stats = loadStats();
  const day = dayKey(now);
  if (!stats.days[day]) {
    stats.days[day] = { rounds: 0, hitRounds: 0, hitItems: 0, alwaysSum: 0, keyHits: 0, literalHits: 0, items: 0 };
  }
  const d = stats.days[day];
  d.rounds += 1;
  d.alwaysSum += Number(sample.alwaysSum) || 0;
  d.items = Number(sample.items) || 0;
  // 冷启动期不计命中率
  if (Number(sample.items) >= STATS_COLD_START) {
    if (Number(sample.hits) > 0) d.hitRounds += 1;
    d.hitItems += Number(sample.hits) || 0;
    d.keyHits += Number(sample.keyHits) || 0;
    d.literalHits += Number(sample.literalHits) || 0;
  }
  const t = stats.totals;
  t.rounds = (Number(t.rounds) || 0) + 1;
  t.alwaysSum = (Number(t.alwaysSum) || 0) + (Number(sample.alwaysSum) || 0);
  if (Number(sample.items) >= STATS_COLD_START) {
    if (Number(sample.hits) > 0) t.hitRounds = (Number(t.hitRounds) || 0) + 1;
    t.hitItems = (Number(t.hitItems) || 0) + (Number(sample.hits) || 0);
    t.keyHits = (Number(t.keyHits) || 0) + (Number(sample.keyHits) || 0);
    t.literalHits = (Number(t.literalHits) || 0) + (Number(sample.literalHits) || 0);
  }
  // 首次命中轮次也要过冷启动门 —— 否则冷启动期那几轮会把数字占掉
  if (Number(sample.items) >= STATS_COLD_START && t.firstHitRound === undefined && Number(sample.hits) > 0) {
    t.firstHitRound = Number(sample.round) || 0;
  }
  stats.coldStartItems = STATS_COLD_START;
  stats.updatedAt = new Date(now).toISOString();
  writeStats(stats);
  return stats;
}

/**
 * 记一条"刚说过的话"。只存用户消息，短于 6 个字不记（"嗯""好"没信息量），
 * 与上一条完全相同的也不记（防口头禅刷屏）。
 * 这是"原话"，不是"提炼后的记忆"—— 提炼仍然靠 remember。
 */
function recordRecent(sessionId, text, now) {
  const t = String(text || '').trim();
  if (t.length < 6) return false;
  // 系统注入的提示行不算"你说过的话"（2026-12-06 实测：提炼提醒里混进了
  // "⚠ 想事情一律用中文"和 "Time sampled while preparing turn …" 这类文字）
  if (isSystemLine(t)) return false;
  const recent = loadRecent();
  const last = recent.items[recent.items.length - 1];
  if (last && last.text === t && last.session === sessionId) return false;
  recent.items.push({
    session: String(sessionId || ''),
    ts: new Date(now).toISOString(),
    text: t.slice(0, 160),
    distilled: false,      // 真的被提炼成记忆了才置 true
    exposedCount: 0,       // 被"提醒"过几次（最多 3 次，之后放弃）
  });
  if (recent.items.length > RECENT_KEEP) recent.items = recent.items.slice(-RECENT_KEEP);
  writeRecent(recent);
  return true;
}

/** 取"别的会话"最近说过的话，最新的在前。当前会话的不取（它自己有上下文）。 */
function recentOtherSessions(sessionId, limit = RECENT_SHOW) {
  const recent = loadRecent();
  const out = [];
  for (let i = recent.items.length - 1; i >= 0 && out.length < limit; i -= 1) {
    const it = recent.items[i];
    if (String(it.session || '') === String(sessionId || '')) continue;
    out.push({ stamp: stampOf(it.ts), text: String(it.text || '').slice(0, 60) });
  }
  return out;
}

/** 把 ISO 时间格式成 "MM-DD HH:MM"（本地时区）。 */
function stampOf(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** 最近一条原话（用于给新记忆记下"它出自哪句话"）。没有就返回 null。 */
function lastRecentItem() {
  const recent = loadRecent();
  const last = recent.items[recent.items.length - 1];
  return last && last.text ? { text: String(last.text), ts: last.ts || null, session: last.session || '' } : null;
}

/** 最近一次"有人说话"的时间（毫秒）。recent 为空返回 0。 */
function lastActivityAt() {
  const recent = loadRecent();
  const last = recent.items[recent.items.length - 1];
  if (!last) return 0;
  const t = Date.parse(last.ts) || 0;
  return t;
}

/** 还没被提炼提醒过的原话（最多 n 条，按时间正序）。 */
const DISTILL_MAX_EXPOSED = 3;

/**
 * 「上次会话收尾」那段文字。
 * 抽成纯函数是为了能单测 —— 它会进首轮注入块，写错就把开场弄花了。
 */
function wrapUpText(pending, minutes) {
  const lines = pending.map((o) => `- [${stampOf(o.ts)}] ${String(o.text).slice(0, 60)}`);
  return `\n\n上次会话（隔了 ${minutes} 分钟）还有 ${pending.length} 条没提炼成记忆：\n${lines.join('\n')}\n（先花一句话把它们记下来，再回答我 —— 别又漏掉。）`;
}
/**
 * 回顾：最近 days 天新增了什么、归档了什么。
 * 抽成纯函数方便单测 —— 工具只是把它包一层。
 */
function digestOf(db, sea, days, now) {
  // 注意：不能写 Number(days) || 7 —— 那样传 0 会变成 7。
  // 约定：不传 = 7 天；显式传 0 = 1 天（最小）；上限 90。
  const given = days === undefined || days === null ? 7 : Number(days);
  const n = Math.min(90, Math.max(1, Math.floor(Number.isFinite(given) ? given : 7)));
  const since = now - n * 86400000;
  const added = (db.items || []).filter((it) => (Date.parse(it.createdAt) || 0) >= since);
  const archived = ((sea && sea.items) || []).filter((it) => (Date.parse(it.archivedAt) || 0) >= since);
  const byDay = new Map();
  for (const it of added.slice().sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0))) {
    const d = new Date(Date.parse(it.createdAt) || now);
    const key = `${d.getMonth() + 1}月${d.getDate()}日`;
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key).push(`${starOf(it)}★ ${String(it.text).slice(0, 60)}`);
  }
  return {
    days: n,
    addedCount: added.length,
    archivedCount: archived.length,
    days_: [...byDay.entries()].map(([date, items]) => ({ date, items })),
  };
}

const REMIND_COOLDOWN_MS = 30 * 60 * 1000;

/**
 * 决定这一轮要不要提醒「该提炼了」，以及用哪档文案。
 * 纯函数（不读盘），方便单测。
 *
 * @param idleMinutes 距上次有人说话过了多少分钟
 * @param pending     还没提炼的原话（数组）
 * @param lastRemindMs 上次提醒的时间戳（毫秒，0 = 从没提醒过）
 * @param now         当前时间戳
 * @param opts        { gapMinutes: 最早多少分钟才提醒, distillMinutes: 多少分钟以上用「提炼」文案 }
 */
function decideReminder(idleMinutes, pending, lastRemindMs, now, opts = {}) {
  const gapMinutes = Number(opts.gapMinutes) > 0 ? Number(opts.gapMinutes) : 30;
  const distillMinutes = Number(opts.distillMinutes) > 0 ? Number(opts.distillMinutes) : 120;
  if (!Array.isArray(pending) || pending.length === 0) return null;
  if (idleMinutes < gapMinutes) return null;                       // 太近，靠上下文硬抗
  if (lastRemindMs > 0 && now - lastRemindMs < REMIND_COOLDOWN_MS) return null;  // 冷却中
  if (idleMinutes < distillMinutes) {
    return { kind: 'wrapUp', pending, text: wrapUpText(pending, idleMinutes).replace(/^\n\n/, '') };
  }
  const lines = pending.map((o) => `- [${stampOf(o.ts)}] ${String(o.text).slice(0, 80)}`);
  const hours = Math.floor(idleMinutes / 60);
  return {
    kind: 'distill',
    pending,
    text: `这期间你说过、但还没提炼成记忆的话（隔了 ${hours} 小时）：\n${lines.join('\n')}\n（如果有值得长期记住的，调用 memory_remember 存下来；没有就忽略。）`,
  };
}

/** 上次提醒的时间（毫秒）。存在 recent.json 里，0 表示没提醒过。 */
function lastRemindAt() {
  const recent = loadRecent();
  return Number(recent.lastRemindAt) || 0;
}

function setLastRemindAt(ms) {
  const recent = loadRecent();
  recent.lastRemindAt = ms;
  writeRecent(recent);
}

/**
 * 还没提炼的原话。
 * 注意：**展示不等于处理** —— 2026-12-08 之前是"展示一次就置 distilled"，
 * 结果模型一轮走神（先回答用户的问题）就永久丢掉那段记忆。
 * 现在改成：展示只加 exposedCount，最多重提 3 次；只有真的 remember 了才置 distilled。
 */
function undistilledRecent(n = 8) {
  const recent = loadRecent();
  return recent.items
    .filter((it) => it.distilled !== true && (Number(it.exposedCount) || 0) < DISTILL_MAX_EXPOSED)
    .slice(-n);
}

/** 提醒过一次：只加计数，满 3 次才放弃（distilled 留给"真的记住"）。 */
function markExposed(items) {
  if (!items || items.length === 0) return;
  const recent = loadRecent();
  const keys = new Set(items.map((it) => `${it.ts}|${it.text}`));
  for (const it of recent.items) {
    if (!keys.has(`${it.ts}|${it.text}`)) continue;
    it.exposedCount = (Number(it.exposedCount) || 0) + 1;
    if (it.exposedCount >= DISTILL_MAX_EXPOSED) it.distilled = true; // 放弃，别再烦
  }
  writeRecent(recent);
}

/**
 * 真的记住了某条 → 把 recent 里与它高度重合的原话标成已提炼。
 * 用子串或 bigram 相似度判断，阈值放低一点（原话 vs 提炼后的句子差别大）。
 */
function markDistilledByText(memText) {
  const t = String(memText || '').trim();
  if (t === '') return;
  const recent = loadRecent();
  let changed = false;
  for (const it of recent.items) {
    if (it.distilled === true) continue;
    const a = String(it.text || '');
    if (a.includes(t) || t.includes(a)) {
      it.distilled = true;
      changed = true;
      continue;
    }
    if (similarity(a, t) >= 0.4) {
      it.distilled = true;
      changed = true;
    }
  }
  if (changed) writeRecent(recent);
}

/**
 * 规则自动入库：用户明确说"以后都……""每次都要……""别再……"时，不等模型决定，直接写。
 *
 * 为什么需要它：记忆写入一直靠模型在对话里主动调 remember ——
 * 用户 2026-12-06 指出"每次都是你主动提起才写"，那等于没有自动保存。
 * 这里只抓**明确的长期指令**，宁可漏也不要误伤：
 *   - 必须含"以后/今后/每次/一律/千万/别再"这类长期语气的词
 *   - 必须带动作（要 / 不要 / 别 / 必须 / 一定）
 *   - 问句（？/吗）不抓，太短的也不抓
 */
const AUTO_RULE_PATTERNS = [
  /(以后|今后|从今往后|从现在起)[^。！？\n]{0,6}(都|每次|一律|必须|一定|不要|别|要)/,
  /(以后|今后)[^。！？\n]{0,12}(开始|讲|用|写|做|按|直接)/,
  /(每次|一律|统统)[^。！？\n]{0,4}(都)?(要|不要|别|必须|一定)/,
  /(千万|再也)?(别|不要)(再)?[^。！？\n]{2,}/,
  /(千万|一定)(要)?(记得|记住)/,
  /^(记住|记得)[：:，,、\s]/,
];

/**
 * 按换行/分号拆句，逐句判断 —— 一次说两件事要存成两条。
 * 2026-12-06 实测：两句连在一起被存成了一条（含换行的整段）。
 */
function autoCaptureRules(text, db, now, scopeArg) {
  const segs = String(text || '')
    .split(/[\n\r；;]+/)
    .map((s) => s.trim())
    .filter((s) => s !== '');
  const out = [];
  for (const seg of segs) {
    const r = autoCaptureOne(seg, db, now, scopeArg);
    if (r) out.push(r);
  }
  return out;
}

function autoCaptureOne(text, db, now, scopeArg) {
  const t = String(text || '').trim();
  if (t.length < 8 || t.length > 200) return null;
  if (/[？?]\s*$/.test(t) || /吗$/.test(t)) return null; // 问句不是指令
  const hit = AUTO_RULE_PATTERNS.find((re) => re.test(t));
  if (!hit) return null;

  // 已经有很像的条目 → 刷新它，不新增
  const dup = db.items.find((it) => {
    if (stateOf(it) !== STATE_ACTIVE) return false;
    return shouldMerge(it.text, t).merge;
  });
  if (dup) {
    dup.text = t;
    dup.lastMentionedAt = new Date(now).toISOString();
    dup.lastUpgradedAt = new Date(now).toISOString();
    if (!dup.star || dup.star < 4) dup.star = 4;
    diag(`规则自动记住（更新已有）：${t.slice(0, 24)}`);
    return { updated: true, item: dup };
  }

  const item = {
    id: newId(),
    text: t,
    level: 2,
    star: 3, // 规则抓的给 3★：能被检索到，但不一定进常驻层，避免误伤
    pinned: false,
    scope: scopeArg || 'global',
    sourceSession: '',
    createdAt: new Date(now).toISOString(),
    lastMentionedAt: new Date(now).toISOString(),
    lastUpgradedAt: new Date(now).toISOString(),
    bounceFrom: null,
    dueAt: null,
    keys: null,
    keyAt: null,
  };
  db.items.push(item);
  diag(`规则自动记住（新增）：${t.slice(0, 24)}`);
  return { updated: false, item };
}

/** 把条目从主库搬到遗忘海（不是删除）。 */
function moveToSea(item, now, reason) {
  const sea = loadSea();
  const moved = { ...item, state: STATE_ARCHIVED, archivedAt: new Date(now).toISOString() };
  if (reason) moved.archiveReason = reason;
  sea.items.push(moved);
  writeSea(sea);
  return moved;
}

/** 从遗忘海捞回主库。 */
function moveBackFromSea(id) {
  const sea = loadSea();
  const idx = sea.items.findIndex((it) => it.id === id);
  if (idx < 0) return null;
  const [item] = sea.items.splice(idx, 1);
  writeSea(sea);
  item.state = STATE_ACTIVE;
  delete item.archivedAt;
  delete item.archiveReason;
  const db = loadDb();
  db.items.push(item);
  writeDb(db);
  return item;
}

/** 唯一的写库出口：坏了就抛，不覆盖。 */
function writeDb(db) {
  if (dbBroken) {
    throw new Error(
      `memories.json 现在不能用：${dbBrokenReason || '读取失败'}`
        + `${dbBrokenCopy ? `（原文件已另存为 ${dbBrokenCopy}）` : ''}。`
        + '为避免覆盖，本次不写入 —— 修好原文件（或把它删掉重建）再试。',
    );
  }
  writeJson(DB_FILE, db);
  if (Array.isArray(db.items) && db.items.length > 0) hadDb = true;
  // 刚写下去的就是这份内容，直接把缓存对齐，省掉下一步的重读
  try {
    const st = fs.statSync(DB_FILE);
    dbCache = { mtimeMs: st.mtimeMs, size: st.size, db };
  } catch {
    dbCache = { mtimeMs: 0, size: -1, db: null };
  }
}

function loadDb() {
  try {
    // 先看文件有没有动过。没动就直接给缓存（这是 pre-step 每轮都会走的热路径）
    let st = null;
    try {
      st = fs.statSync(DB_FILE);
    } catch {
      st = null;
    }
    if (st && dbCache.db && dbCache.mtimeMs === st.mtimeMs && dbCache.size === st.size) {
      dbBroken = false;
      dbBrokenCopy = '';
      return dbCache.db;
    }

    // 文件不见了，但之前明明读到过数据 → 别当空库，更别拿空库去覆盖
    if (!st && hadDb) {
      markBroken(new Error('memories.json 不见了（之前是有数据的）'));
      return emptyDb();
    }

    const db = readJson(DB_FILE);
    if (db && Array.isArray(db.items)) {
      dbBroken = false;
      dbBrokenCopy = '';
      if (Array.isArray(db.items) && db.items.length > 0) hadDb = true;
      if (st) dbCache = { mtimeMs: st.mtimeMs, size: st.size, db };
      return db;
    }
    if (db) {
      // 能解析但形状不对：同样当坏，别拿它去覆盖
      markBroken(new Error('结构不对（没有 items 数组）'));
      return emptyDb();
    }
    if (st) {
      // 文件在、但 readJson 返回 null（JSON 坏了）→ 先留档，再当空库
      return emptyDb();
    }

    const migrated = migrateLegacy();
    if (migrated) {
      writeJson(DB_FILE, migrated);
      return migrated;
    }
    return emptyDb();
  } catch (error) {
    markBroken(error);
    return emptyDb();
  }
}

// ---------------------------------------------------------------- 衰减

function daysSince(iso, now) {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return 0;
  return (now - t) / DAY;
}

/**
 * 惰性衰减：把该降的降下去、该删的删掉。
 *
 * 规则来自需求文本：
 *   - 3 天没被提及 → 降一级（1→2→3→4）
 *   - 有 dueAt 的记忆降到三级就不再降（等时间到了再升二级）
 *   - 四级记忆 14 天没被升级 → 删除
 *   - 从三级临时提到一级的，3 天后降回二级（而不是三级）
 *   - 从四级临时提到一级的，3 天后降回三级
 */
// 测试钩子：评测脚本直接调用这几个函数，避免"复刻一份逻辑然后两边漂移"。
export { bigrams, itemBigrams, scoreOf, coverageWith, keysScore, matchScore, idfFnOf, shouldMerge, starOf, starWeight, pickAlways, recordRecent, recentOtherSessions, topicOf, inferTopic, undistilledRecent, markExposed, markDistilledByText, lastActivityAt, buildExport, exportMarkdown, mergeBundle, writeDb, loadDb, wrapUpText, decideReminder, lastRemindAt, recordMiss, takeMisses, loadMisses, recordStats, loadStats, digestOf, recordInjection, loadLastInjection, sanitizeItem, buildTopicNotes, topicKeyOf, commonPrefixLen, renderText, buildStatsReport, autoCaptureRules, autoCaptureOne, latestUserText };

export function tick(db, now, opts = {}) {
  const starModeOn = opts.starMode !== false;
  const changes = [];
  const survivors = [];
  // 降级候选先攒着，循环结束后统一限速处理（防批量跳变）
  const demoteCandidates = [];

  // 星级迁移（幂等）：缺 star 的按 level 推一个写进去，补完就不再动。
  let starred = 0;
  for (const it of db.items) {
    if (!(Number(it.star) >= STAR_MIN && Number(it.star) <= STAR_MAX)) {
      it.star = starOf(it);
      starred += 1;
    }
  }
  if (starred > 0) changes.push(`补星级 ${starred} 条`);

  for (const it of db.items) {
    // 固定（pinned）：不降级、不删除 —— "我是谁"这类记忆不该被时钟管
    if (it.pinned) {
      survivors.push(it);
      continue;
    }

    // 挂在人身上的记忆（subject）：永不自动删除，也不衰减。
    // "群友 A 喜欢 XX"这种印象两周就被清掉显然不对（2026-11-15 定的）。
    if (it.subject) {
      survivors.push(it);
      continue;
    }

    // 计时起点 =「上次被提及」和「上次等级变化」里更晚的那个。
    // 只用 lastMentionedAt 会出事：降级后它不更新，idle 仍然 ≥ 3，
    // 于是每发一条消息再降一级 —— 2026-11-14 实测，一条 5 天没提过的记忆，
    // 三条消息就掉到四级，再 14 天被自动删光。
    const lastTouch = Math.max(
      Date.parse(it.lastMentionedAt) || 0,
      Date.parse(it.lastUpgradedAt) || 0,
    );
    const idle = lastTouch === 0 ? 0 : (now - lastTouch) / DAY;

    // 时间记忆到期：升到二级
    // 注意：升完之后本轮的「3 天未提及就降级」必须跳过，
    // 否则刚升上来就被同一次 tick 又降回去（2026-11-04 实测踩到）。
    if (it.dueAt) {
      const due = Date.parse(it.dueAt);
      if (!Number.isNaN(due) && now >= due && it.level >= 3) {
        it.level = 2;
        it.lastMentionedAt = new Date(now).toISOString();
        it.lastUpgradedAt = new Date(now).toISOString();
        it.bounceFrom = null;
        changes.push(`「${it.text.slice(0, 12)}」到期 → 二级`);
        survivors.push(it);
        continue;
      }
    }

    // 已经在挂起/归档里的条目，不再参与降级（避免状态来回跳）
    if (stateOf(it) !== STATE_ACTIVE) {
      survivors.push(it);
      continue;
    }

    // 星级模式：不再按 level 逐级降，只按「新鲜度」决定何时归档。
    // 星级本身不随时间变 —— 重要就是重要，只是"多久没被用到"会让它自然掉出常驻层。
    if (starModeOn) {
      const w = starWeight(it, now);
      if (w.wF < ARCHIVE_WEIGHT) {
        moveToSea(it, now, `${Math.floor(w.days)} 天没被提到（新鲜度 ${w.wF.toFixed(2)}）`);
        changes.push(`「${it.text.slice(0, 12)}」${Math.floor(w.days)} 天没被提到 → 进遗忘海（新鲜度 ${w.wF.toFixed(2)}）`);
        continue; // 不再放回主库
      }
      survivors.push(it);
      continue;
    }

    // ttl 到期：转「待复核」，不降级也不删。
    // 以前是直接降级，等于"过期"和"变不重要"混在一起；现在分开：
    // 过期 = 这条事实需要人再看一眼，级别不动。
    if (Number(it.ttlDays) > 0 && idle >= Number(it.ttlDays)) {
      it.state = STATE_PENDING;
      it.pendingSince = new Date(now).toISOString();
      changes.push(`「${it.text.slice(0, 12)}」到期 → 待复核`);
      survivors.push(it);
      continue;
    }

    // 四级：两周没升级 → 归档（原文保留，不再物理删除）
    if (it.level === 4) {
      const sinceUpgrade = daysSince(it.lastUpgradedAt, now);
      if (sinceUpgrade >= ARCHIVE_DAYS) {
        moveToSea(it, now, `四级满 ${ARCHIVE_DAYS} 天`);
        changes.push(`「${it.text.slice(0, 12)}」四级满 ${ARCHIVE_DAYS} 天 → 进遗忘海`);
        continue;
      }
      survivors.push(it);
      continue;
    }

    // 一到三级：没被提到就降。
    // 一级给 14 天（常驻记忆本来就该稳），其余 3 天；
    // 但「被临时提到一级」的（bounceFrom 有值）仍然按 3 天算 —— 它本来就该回去。
    // ttlDays 是逐条自定义的阈值，写了就盖掉上面那套默认值。
    const baseLimit = it.level === 1 && !it.bounceFrom ? LEVEL1_IDLE_DAYS : DOWNGRADE_DAYS;
    const idleLimit = Number(it.ttlDays) > 0 ? Number(it.ttlDays) : baseLimit;
    if (idle >= idleLimit) {
      demoteCandidates.push({ it, idle, before: it.level });
      survivors.push(it);
      continue;
    }

    survivors.push(it);
  }

  // 限速：一次 tick 最多降 MAX_DEMOTE_PER_TICK 条，按"最久没被提到"优先。
  // 实测 2026-11-29：两天没开会话，一开 12 条一起从三级掉到四级 ——  cliffs 一样。
  if (demoteCandidates.length > 0) {
    demoteCandidates.sort((a, b) => b.idle - a.idle);
    const batch = demoteCandidates.slice(0, MAX_DEMOTE_PER_TICK);
    for (const { it, idle, before } of batch) {
      if (it.bounceFrom === 3) {
        it.level = 2; // 3 → 1 的临时提升，降回 2
      } else if (it.bounceFrom === 4) {
        it.level = 3; // 4 → 1 的临时提升，降回 3
      } else if (it.level === 3 && it.dueAt) {
        it.level = 3; // 时间记忆停在三级，不降到四级
      } else {
        it.level = Math.min(4, it.level + 1);
      }
      if (it.level !== before) {
        it.lastUpgradedAt = new Date(now).toISOString();
        it.bounceFrom = null;
        changes.push(`「${it.text.slice(0, 12)}」${before} → ${it.level} 级（${Math.floor(idle)} 天没被真正提到）`);
      }
    }
    const waiting = demoteCandidates.length - batch.length;
    if (waiting > 0) changes.push(`降级限速：本轮降 ${batch.length} 条，还有 ${waiting} 条排队`);
  }

  db.items = survivors;

  // 整理：把"同一件事说了两遍"的条目合掉。
  // 幂等 —— 合完再跑不会有新的可合并对；每次 tick 都跑，所以漏了的下一轮自动补上。
  const merged = consolidate(db, now);
  if (merged.length > 0) changes.push(...merged);

  if (changes.length > 0) diag(`tick: ${changes.join('；')}`);
  return changes.length > 0;
}

/**
 * 自动整理：同主语 + 相似度够 → 合成一条。
 * 不靠"用户说记住"来触发 —— 记忆库自己该保持干净。
 *
 * 合并策略（2026-12-05 定）：
 *   ① 活的条目 = 较新的正文 + keys 并集（旧词留下来，保证换说法还能命中）
 *   ② 被合掉的那条 → 归档，正文原样保留（不删除）。细节不再注入，但需要时能用 memory_search 翻出来
 *   ③ 只合并「同为 active、scope 相同、subject 相同」的条目
 * 一次最多合 MAX_MERGES_PER_TICK 对，剩下的下一轮继续（幂等，不急）。
 */
const MAX_MERGES_PER_TICK = 20;
const MERGED_KEYS_MAX = 8;

function consolidate(db, now) {
  const items = db.items;
  if (!Array.isArray(items) || items.length < 2) return [];

  const out = [];
  const mergedAway = new Set();

  for (let i = 0; i < items.length; i += 1) {
    if (out.length >= MAX_MERGES_PER_TICK) break;
    const a = items[i];
    if (!a || mergedAway.has(a.id) || stateOf(a) !== STATE_ACTIVE) continue;

    let hasMergedAway = false;
    for (let j = i + 1; j < items.length; j += 1) {
      if (out.length >= MAX_MERGES_PER_TICK) break;
      const b = items[j];
      if (!b || mergedAway.has(b.id) || stateOf(b) !== STATE_ACTIVE) continue;
      if ((a.subject || '') !== (b.subject || '')) continue;
      if ((a.scope || '') !== (b.scope || '')) continue;

      const r = shouldMerge(a.text, b.text);
      if (!r.merge) continue;

      // 「活下来的」= 被提到得更晚的那条（正文不动，细节不丢）
      // 「归档的」= 另一条，正文原样保留 —— 需要查细节时还能用 memory_search 翻出来
      const keep = (Date.parse(b.lastMentionedAt) || 0) > (Date.parse(a.lastMentionedAt) || 0) ? b : a;
      const drop = keep === a ? b : a;

      keep.level = Math.min(a.level, b.level);
      keep.pinned = a.pinned === true || b.pinned === true;
      keep.bounceFrom = keep.bounceFrom || (keep === a ? b.bounceFrom : a.bounceFrom) || null;
      keep.lastMentionedAt = [a.lastMentionedAt, b.lastMentionedAt]
        .filter(Boolean).sort().pop() || keep.lastMentionedAt;
      keep.lastUpgradedAt = new Date(now).toISOString();
      const starMax = Math.max(Number(a.star) || 0, Number(b.star) || 0);
      if (starMax > 0) keep.star = starMax;

      // keys 取并集：被归档那条的关键词留在活的条目上 —— 换说法时仍能命中。
      // 时间戳（keyAt）继承原来的：只有"在新正文里真的出现"的 key 才刷新到 now，
      // 否则并进来的旧词会被当成刚确认过，时效衰减就失效了。
      const union = [];
      const mergedKeyAt = { ...(a.keyAt || {}), ...(b.keyAt || {}) };
      const keepText = String(keep.text || '').replace(/\s+/g, '').toLowerCase();
      const nowIso2 = new Date(now).toISOString();
      for (const k of [...(a.keys || []), ...(b.keys || [])]) {
        const kk = String(k || '').trim();
        if (!kk || union.includes(kk)) continue;
        union.push(kk);
        const inText = keepText.includes(kk.replace(/\s+/g, '').toLowerCase());
        if (inText) mergedKeyAt[kk] = nowIso2;          // 正文自证 → 刷新
        else if (!mergedKeyAt[kk]) mergedKeyAt[kk] = a.createdAt || nowIso2; // 没记录 → 用创建时间（当老的算）
      }
      if (union.length > 0) {
        keep.keys = union.slice(0, MERGED_KEYS_MAX);
        keep.keyAt = mergedKeyAt;
      }

      const movedCopy = { ...drop, mergedInto: keep.id };
      moveToSea(movedCopy, now, `合并进「${keep.text.slice(0, 12)}」`);
      mergedAway.add(drop.id);

      out.push(`合并「${keep.text.slice(0, 12)}」（${r.why} ${r.sim.toFixed(2)}，旧条已归档，细节可搜索）`);
      if (drop === a) hasMergedAway = true;
      break; // 这条已经处理完，别再拿它和别人比
    }
    if (hasMergedAway) continue;
  }

  // ⚠️ 2026-12-10：被合掉的那条必须从主库摘掉。
  // 之前只写了 moveToSea + mergedAway，忘了这行 —— 结果它虽然进了遗忘海，
  // 主库里还留着（state 仍是 active），于是同一件事被注入两遍。
  // 这是 test/core.test.mjs「合并」用例抓出来的。
  if (mergedAway.size > 0) {
    db.items = db.items.filter((it) => !mergedAway.has(it.id));
  }

  return out;
}

// ---------------------------------------------------------------- 关键词匹配

/**
 * 把一段文字切成「可比对的片段集合」。
 *
 * 中文没有空格，正经分词要词库；bigram 是最省事的近似 ——「递归」→ {递归}。
 *
 * 但英文/数字**不能**跟着切两两：`numpy` 会被拆成 nu/um/mp/py，
 * 一个词就贡献 4 个"命中"，于是任何提到 numpy 的话都跟所有含 numpy 的条目高度相似。
 * 实测 2026-12-05：「numpy 还剩几课」对「numpy 广播：从右往左对齐」coverageWith = 0.500
 * （4 个命中全来自 numpy 自己），误命中。整词处理后降到 0.250。
 *
 * 规则：
 *   连续中文          → 两两切
 *   连续字母数字 ≥ 3   → 当一个整体 token（numpy / pandas / python）
 *   字母数字 < 3       → 两两切（"11"、"c" 没别的办法）
 *   中文与英文之间不切跨界 bigram（避免 "y还" 这种噪音）
 */
function bigrams(text) {
  const t = String(text || '').toLowerCase();
  const set = new Set();
  const re = /[\u4e00-\u9fff]+|[a-z0-9][a-z0-9_+#.\-]*/g;
  let m = re.exec(t);
  while (m !== null) {
    const seg = m[0];
    if (/^[a-z0-9]/.test(seg)) {
      const tok = seg.replace(/[.\-]+$/, ''); // 去掉句尾的句号/连字符
      if (tok.length >= 3) {
        set.add(tok);
      } else {
        for (let i = 0; i < tok.length - 1; i += 1) set.add(tok.slice(i, i + 2));
      }
    } else {
      for (let i = 0; i < seg.length - 1; i += 1) set.add(seg.slice(i, i + 2));
    }
    m = re.exec(t);
  }
  return set;
}

/** 这条记忆在不在这个会话的范围内。`sessions` 为空 = 全部会话；否则只对列出的生效。 */
function inScope(it, sessionId) {
  const list = Array.isArray(it.sessions) ? it.sessions : [];
  if (list.length === 0) return true;
  return !!sessionId && list.includes(sessionId);
}

/**
 * 由工作目录推断「作用域」。两种模式（settings.scopeMode）：
 *   'channel'（默认）—— 只把「桥接通道」隔开：QQ 群里记的东西不串进个人窗口；
 *                      个人的所有工作区共用一份记忆（换目录还是同一个人、同一份进度）。
 *   'workspace'      —— 更严格：每个工作目录各自一份。
 * 实测教训：默认用 workspace 会把「易错点 / 学习进度 / 优化想法」全锁在写它那个目录里，
 * 换个目录只剩 pinned —— 过度隔离比不隔离更糟，所以默认只隔离通道。
 */
function scopeOfCwd(cwd, mode) {
  if (!cwd) return 'global';
  const c = String(cwd).replace(/\\/g, '/').toLowerCase();
  if (/qq-bridge|qq_bridge|state\/agents|snowluma|slang-agent/.test(c)) return 'channel:qq';
  if (mode === 'workspace') return 'workspace:' + c;
  return 'global';
}

/**
 * 这条记忆属于哪个作用域。
 * 老条目没有 scope 字段 —— 用写入时的会话 id 反查当时的工作目录（settings.sessions 里存着 cwd）。
 * 查不到就当成 global：宁可多看见，也不要无故消失。
 */
function scopeOfItem(it, settings) {
  if (it && it.pinned) return 'global'; // 身份类事实跨工作区都要在
  if (it && typeof it.scope === 'string' && it.scope) return it.scope;
  const sid = (it && it.sourceSession) || '';
  if (!sid) return 'global';
  const rec = (settings && settings.sessions ? settings.sessions : {})[sid];
  const cwd = rec && rec.cwd;
  return cwd ? scopeOfCwd(cwd, settings && settings.scopeMode) : 'global';
}

/** 作用域相容：global 处处可见；channel:X 只在 X 通道里；workspace:Y 只在同一个工作区。 */
function scopeCompatible(itemScope, curScope) {
  if (!itemScope || itemScope === 'global') return true;
  if (itemScope.startsWith('channel:')) return itemScope === curScope;
  if (itemScope.startsWith('workspace:')) return itemScope === curScope;
  return true;
}

/**
 * 相关度 = 这条记忆的 bigram 有多少出现在本轮消息里。
 * 传了 idf(g) 就按 IDF 加权：常见词（"记忆""今天"）权重低，罕见词（"换元"）权重高。
 * 分母同样用权重总和，所以结果仍是 0~1 —— 阈值不必改。
 */
function scoreOf(item, msgBigrams, idf) {
  const b = itemBigrams(item);
  if (b.size === 0) return 0;
  let hit = 0;
  let total = 0;
  for (const g of b) {
    const w = idf ? idf(g) : 1;
    total += w;
    if (msgBigrams.has(g)) hit += w;
  }
  return total > 0 ? hit / total : 0;
}

/**
 * 全库的 idf 表：idf(g) = ln((N+1)/(df+1))。
 * 用 WeakMap 挂在 db 对象上 —— db 文件没变时 loadDb 返回同一个对象，这里就只算一次。
 * 平滑 +1 是为了 df=0 时不爆炸（库里的词 df 至少是 1，但查询词可能不在库里）。
 */
const idfCache = new WeakMap();
function idfTable(db) {
  let t = idfCache.get(db);
  if (t) return t;
  const df = new Map();
  for (const it of db.items) {
    for (const g of itemBigrams(it)) df.set(g, (df.get(g) || 0) + 1);
  }
  t = { N: db.items.length, df };
  idfCache.set(db, t);
  return t;
}

/** 取 idf 函数；库空了就返回 null（调用方退化成等权）。 */
function idfFnOf(db) {
  const t = idfTable(db);
  if (!t.N) return null;
  return (g) => Math.log((t.N + 1) / ((t.df.get(g) || 0) + 1));
}

// 每条记忆的 bigram 只算一次。用 id+text 当键 —— 正文改了就自然换新键，不用手动失效。
// 上限放到 6 万：太小会在库大时疯狂清表重建，比不缓存还慢（实测 2 万条时 31ms → 45ms）。
const bigramCache = new Map();
function itemBigrams(it) {
  const key = `${it.id}\u0000${it.text}`;
  let s = bigramCache.get(key);
  if (s === undefined) {
    s = bigrams(it.text);
    if (bigramCache.size > 60000) bigramCache.clear();
    bigramCache.set(key, s);
  }
  return s;
}

/** 查询的 bigram 有多少落进这条记忆（量"消息 → 记忆"的方向）。传了 idf 就按权重算。 */
function coverageWith(item, queryBigrams, idf) {
  const t = itemBigrams(item);
  if (queryBigrams.size === 0) return 0;
  if (!idf) {
    let inter = 0;
    for (const g of queryBigrams) if (t.has(g)) inter += 1;
    return inter / queryBigrams.size;
  }
  let inter = 0;
  let total = 0;
  for (const g of queryBigrams) {
    const w = idf(g);
    total += w;
    if (t.has(g)) inter += w;
  }
  return total > 0 ? inter / total : 0;
}

// 实测（2026-11-29，25 条真实库）：scoreOf 的分母是"记忆长度"，而记忆普遍 30~60 字，
// 消息只有 5~15 字 —— 同一次命中除以 35 只得 0.086，永远过不了 0.25。
// 所以短问句改用"消息覆盖率"（分母=消息长度，同一次命中得 0.30）。
// 消息很长（>30 个 bigram）时反过来，退回 scoreOf，免得被消息长度稀释。
const LONG_MSG_BIGRAMS = 30;

/**
 * keys 命中分：这条记忆声明的「别名 / 同义词」有几个出现在本轮消息里。
 * 解决的是字面对不上的问题 —— 记忆写「数学课（高等数学）」，用户说「高数」，
 * bigram 一个都不共享，但 keys 里有「高数」就能命中。
 *
 * 2026-12-05 加「时效」：别名也分新旧。
 *   - 这个 key 在正文里出现 → 有正文支撑，权重 1（永不过期）
 *   - 只在别名里、正文已经没有 → 按 keyAt 记的时间衰减：
 *       ≤30 天 1.0；60 天 ≈0.67；120 天降到下限 0.2
 *   否则合并并进来的旧词会永远有效，造成「命中得对、答案过期」。
 * 没有 keys 的条目返回 0，行为与加这个功能之前完全一致。
 */
const KEY_FRESH_DAYS = 30;
const KEY_DECAY_DAYS = 90;
const KEY_MIN_WEIGHT = 0.2;

function keyWeight(item, k, now) {
  const text = String(item && item.text ? item.text : '').replace(/\s+/g, '').toLowerCase();
  const kk = String(k || '').replace(/\s+/g, '').toLowerCase();
  if (kk && text.includes(kk)) return 1; // 正文里有它 → 自证，不老化
  const at = (item && item.keyAt && item.keyAt[k]) || (item && item.createdAt);
  const t = Date.parse(at) || 0;
  if (t === 0) return KEY_MIN_WEIGHT;
  const days = Math.max(0, (now - t) / DAY);
  if (days <= KEY_FRESH_DAYS) return 1;
  return Math.max(KEY_MIN_WEIGHT, 1 - (days - KEY_FRESH_DAYS) / KEY_DECAY_DAYS);
}

/**
 * 分数 = 命中的最强 key 的权重 × (0.5 + 0.5 × 命中占比)
 *
 * 为什么不是简单的 命中数/总数：
 *   8 个 key 命中 1 个 → 1/8 = 0.125，过不了阈值 0.15 ——
 *   但"合并把 keys 堆多"不该让命中变难，这是稀释。
 *
 * 为什么不是 "命中就给 0.5 基础分"：
 *   那样一个 100 天没正文支撑的旧词也能拿 0.5，把时效衰减冲垮了。
 *
 * 现在这样：基础分由"最强命中的那个词有多新"决定，占比只做加成。
 *   8 个新词命中 1 个 → 1.00 × 0.56 = 0.56  ✓ 命中
 *   只有 100 天旧词命中 → 0.22 × 0.55 = 0.12  ✗ 不命中（该过期）
 */
function keysScore(item, msgText, now = Date.now()) {
  const ks = Array.isArray(item.keys) ? item.keys : null;
  if (!ks || ks.length === 0) return 0;
  const msg = String(msgText || '').replace(/\s+/g, '').toLowerCase();
  if (msg === '') return 0;
  let hitW = 0;
  let totalW = 0;
  let maxHitW = 0;
  for (const k of ks) {
    const kk = String(k || '').replace(/\s+/g, '').toLowerCase();
    if (!kk) continue;
    const w = keyWeight(item, k, now);
    totalW += w;
    if (msg.includes(kk)) {
      hitW += w;
      if (w > maxHitW) maxHitW = w;
    }
  }
  if (hitW === 0 || totalW === 0) return 0;
  const ratio = hitW / totalW;
  // maxHitW 开 1.5 次方：低权重（旧词）压得更狠，1.0 不受影响。
  // 0.22^1.5 ≈ 0.10 → 旧词单独命中到不了阈值；新词 1^1.5 = 1 → 完全不受影响。
  return Math.pow(maxHitW, 1.5) * (0.5 + 0.5 * ratio);
}

/**
 * 主题键（topic）：多条记忆归在同一族里，比如「优化想法①~⑫」。
 *
 * keys 是"一条记忆的别名"（高数 ↔ 数学课），topic 是"多条记忆的归类"（想法1/2/3…同族）。
 * 两者语义不同：问"所有优化想法"时，相似度检索只能捞出一两条，
 * 而"整族"是数据库意义上的 WHERE topic = X —— 只能靠归类。
 *
 * 没显式写 topic 时，从正文前缀推：`优化想法12：…` → `优化想法`。
 */
function inferTopic(text) {
  const t = String(text || '').trim();
  const m = t.match(/^([\u4e00-\u9fffA-Za-z]{2,8}?)\d*\s*[：:（(]/);
  return m ? m[1] : '';
}

function topicOf(it) {
  if (it && typeof it.topic === 'string' && it.topic) return it.topic;
  return inferTopic(it && it.text);
}

/**
 * 命中分：短消息用「消息有多少落进这条记忆」，长消息用「这条记忆有多少被消息覆盖」。
 * 两条路径都支持 IDF 加权；keys 命中单独算一项，取三者最大。
 * matchText 传了才计算 keys（评测脚本可以只测文本分）。
 */
function matchScore(item, msgBigrams, idf, matchText) {
  const byMem = scoreOf(item, msgBigrams, idf);
  const byMsg = msgBigrams.size > LONG_MSG_BIGRAMS ? 0 : coverageWith(item, msgBigrams, idf);
  const byKeys = matchText === undefined ? 0 : keysScore(item, matchText); // 内部自带时效衰减
  return Math.max(byMem, byMsg, byKeys);
}

const HIT_THRESHOLD = 0.25; // 太低会把"今天"也算命中；太高则短句基本命不中
const MAX_PROMOTE = 5; // 一轮最多临时提升几条
const MAX_TOTAL_CHARS = 1500; // 注入正文的总字数上限

/** 从本轮消息里取用户说的话。payload 上有就用 payload 的，没有就退回 decision。 */
function latestUserText(payload, decision) {
  const pools = [
    payload && Array.isArray(payload.messages) ? payload.messages : null,
    decision && Array.isArray(decision.messages) ? decision.messages : null,
  ].filter(Boolean);

  const parts = [];
  for (const pool of pools) {
    for (const m of pool) {
      if (!m || m.role !== 'user') continue;
      const content = Array.isArray(m.content) ? m.content : [];
      for (const c of content) {
        if (c && c.type === 'text' && typeof c.text === 'string') parts.push(c.text);
      }
    }
    if (parts.length > 0) break; // 用第一处有内容的来源，不重复拼
  }
  // 2026-12-27：上下文压缩时，DSH 会把 AGENTS.md / skills 等指令作为
  // <system-reminder> 塞进 user 消息。那不是用户说的话，不能进 recent，
  // 更不能被 autoCaptureRules 当成"以后不要……"拆成记忆。
  return parts.join('\n')
    .replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, '')
    .trim();
}

// ---------------------------------------------------------------- 渲染

/**
 * 同主题分组键：优先用 topicOf；没有就用正文前 8 个字。
 * 只用来判断"这几条是不是在说同一件事"，不参与打分。
 */
function topicKeyOf(it) {
  const tp = topicOf(it);
  if (tp) return 't:' + tp;
  const t = String((it && it.text) || '').replace(/\s+/g, '').slice(0, 8);
  return t ? 'h:' + t : '';
}

/** 两条正文的最长公共前缀长度（去掉空白后）。 */
function commonPrefixLen(a, b) {
  const x = String(a || '').replace(/\s+/g, '');
  const y = String(b || '').replace(/\s+/g, '');
  const n = Math.min(x.length, y.length);
  let i = 0;
  while (i < n && x[i] === y[i]) i += 1;
  return i;
}

/**
 * 同主题聚合（2026-12-12）：把"同一件事的多条"收成一条 + 若干条摘要。
 *
 * 为什么放在注入层而不是写入层：
 *   ① 只在「已命中的 ≤9 条」里比 → 几十次比较，跟库多大无关；
 *   ② 不落库、不改状态 → 判断错了也不会静默失效，最多是这一轮没展开。
 *
 * 判定用并查集（n 很小，两两比）：
 *   - 同一 topicOf，或
 *   - 最长公共前缀 ≥ 4 个字（"numpy在学" / "numpy已经学" 共享 "numpy"），或
 *   - 相似度 ≥ 0.5
 *
 * primary = 最新提到的那条；但 pinned 或 ≥5★ 的永远是 primary，
 * 不让新闲聊把身份类记忆折叠掉。
 *
 * @returns Map<primaryId, string[]>  每条 primary 下面要挂的摘要行
 */
function topicGroups(related) {
  const out = new Map();
  const folded = new Set();
  const list = Array.isArray(related) ? related : [];
  if (list.length < 2) return { notes: out, folded };

  const n = list.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])));
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };

  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      const a = list[i];
      const b = list[j];
      const sameTopic = topicKeyOf(a) !== '' && topicKeyOf(a) === topicKeyOf(b);
      const pre = commonPrefixLen(a.text, b.text);
      // 光看相似度会把 "pandas 已经学完" 和 "numpy 已经学完了" 归到一起（短句 bigram 重合高），
      // 所以相似度这条路必须先"开头像"（至少 2 个字）。
      const sharedHead = pre >= 4;
      const similar = pre >= 2 && coverageWith(a, itemBigrams(b)) >= 0.5;
      if (sameTopic || sharedHead || similar) union(i, j);
    }
  }

  const groups = new Map();
  for (let i = 0; i < n; i += 1) {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(list[i]);
  }

  for (const grp of groups.values()) {
    if (grp.length < 2) continue;
    const byNew = (a, b) => (Date.parse(b.lastMentionedAt) || 0) - (Date.parse(a.lastMentionedAt) || 0);
    const pinnedFirst = grp.filter((it) => it.pinned || starOf(it) >= 5).sort(byNew);
    const primary = pinnedFirst.length > 0 ? pinnedFirst[0] : grp.slice().sort(byNew)[0];
    const others = grp.filter((it) => it.id !== primary.id).sort(byNew);
    if (others.length === 0) continue;
    const pTs = Date.parse(primary.lastMentionedAt) || 0;
    for (const o of others) folded.add(o.id);   // 这些不再单独占一行
    out.set(primary.id, others.map((it) => {
      const ts = Date.parse(it.lastMentionedAt) || 0;
      const d = new Date(ts || Date.now());
      const day = String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
      // 5★/pinned 当 primary 时，另一条可能反而更新 —— 文案要说实话
      const word = ts > pTs ? '较新的同类记录' : '较早的同类记录';
      return '   └ ' + word + '（' + day + '，' + starOf(it) + '★）：「' + String(it.text).slice(0, 40) + '」';
    }));
  }
  return { notes: out, folded };
}

/** 兼容旧用法：只要 notes。 */
function buildTopicNotes(related) {
  return topicGroups(related).notes;
}

function renderText(always, related, maxChars = MAX_TOTAL_CHARS, pending = [], hitInfo = null, starModeLabel = true, groupTopics = true) {
  // 同主题聚合：只在「相关」那批里算（常驻层不动）
  // 被折叠的那几条不再单独占一行 —— 否则既占位又重复
  const groupedRes = groupTopics ? topicGroups(related) : { notes: new Map(), folded: new Set() };
  const topicNotes = groupedRes.notes;
  const foldedIds = groupedRes.folded;
  const rows = [];
  for (const it of always) rows.push({ it, tag: '' });
  for (const it of related) {
    if (foldedIds.has(it.id)) continue;
    // 命中信息：让自己/别人看得出"为什么是它"，而不是只看到结果
    const h = hitInfo && hitInfo.get(it.id);
    const tag = h && h.why ? `·本轮相关｜${h.why}` : '·本轮相关';
    rows.push({ it, tag });
  }

  const lines = [];
  let chars = 0;
  let no = 0;
  for (const row of rows) {
    const label = starModeLabel ? `${starOf(row.it)}★` : `${row.it.level}级`;
    no += 1;
    const line = `${no}. [${label}${row.tag}] ${String(row.it.text).trim()}`;
    if (lines.length > 0 && chars + line.length > maxChars) break;
    lines.push(line);
    chars += line.length;
    const notes = topicNotes.get(row.it.id);
    if (notes && notes.length > 0) {
      for (const n of notes) {
        if (chars + n.length > maxChars) break;
        lines.push(n);
        chars += n.length;
      }
    }
  }

  if (lines.length === 0 && pending.length === 0) return '';

  // 待复核：只报数量 + 最早两条的摘要，几乎不占预算。
  // 目的是「悬挂可见」—— 过期条目不会默默躺在文件里没人管。
  const pendingLine = pending.length > 0
    ? `[待复核 ${pending.length} 条] 已到期但未确认（不注入）：${
      pending.slice(0, 2).map((it) => `「${String(it.text).slice(0, 18)}」`).join('、')
    }${pending.length > 2 ? ' 等' : ''} —— 说"这条还有效"或"归档这条"即可处理。`
    : '';

  return [
    '<system-reminder>',
    '以下是长期记忆。回答时优先参考；与当前话题无关时不要主动提起。',
    ...(related.length > 0 ? ['带「本轮相关」的条目是刚刚按关键词挑出来的。'] : []),
    ...(pendingLine ? ['', pendingLine] : []),
    '',
    ...lines,
    '</system-reminder>',
  ].join('\n');
}

/**
 * 开场块：会话第一次 pre-step 时插到**用户第一句之前**，当作"前提"而不是"补充"。
 * 只放 pinned 和一级，总量压在 200 字以内 —— 开局就塞满会把后面的话挤掉。
 */
function renderOpening(always, maxChars = 200) {
  if (!always.length) return '';
  const pinnedFirst = [...always].sort((a, b) => (b.pinned === true) - (a.pinned === true));
  const lines = [];
  let chars = 0;
  for (const it of pinnedFirst) {
    const line = String(it.text).trim();
    if (line === '') continue;
    if (lines.length > 0 && chars + line.length > maxChars) break;
    lines.push(`- ${line}`);
    chars += line.length + 2;
  }
  if (lines.length === 0) return '';
  return [
    '<system-reminder>',
    '背景记忆（开场只放一次，之后只补相关的）：',
    '',
    ...lines,
    '</system-reminder>',
  ].join('\n');
}

// ---------------------------------------------------------------- 模型工具

/**
 * 规整 keys：模型给的别名（同义词 / 简称）优先；没给就从正文里取「最稀有的 5 个 bigram」兜底。
 * 兜底的 keys 只是占位 —— 它解决不了"高数 ↔ 数学课"这种换说法，
 * 那种必须由模型（或手动）写进 keys。
 */
function normalizeKeys(input, text, db) {
  const fromModel = Array.isArray(input)
    ? input
        .map((s) => String(s || '').replace(/\s+/g, '').toLowerCase())
        .filter((s) => s !== '')
    : [];
  if (fromModel.length > 0) return [...new Set(fromModel)].slice(0, 8);

  const idf = idfFnOf(db);
  const bs = [...bigrams(text)];
  if (bs.length === 0) return [];
  if (!idf) return bs.slice(0, 5);
  return bs
    .map((g) => ({ g, w: idf(g) }))
    .sort((a, b) => b.w - a.w)
    .slice(0, 5)
    .map((x) => x.g);
}

/** 两条记忆有多像：bigram 的 Jaccard。remember 用它去重。 */
function similarity(a, b) {
  const A = bigrams(a);
  const B = bigrams(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter += 1;
  return inter / (A.size + B.size - inter);
}

// 合并阈值：纯 Jaccard 0.7 太严 —— "同一件事换种说法"会被并集拉低。
// 实测 2026-12-04：两条「数学课（高等数学）…」只差半句，相似度 0.400，
// 结果没合并，库里出现两条互相矛盾的记录（一条说换元、一条说定积分）。
const MERGE_SIM = 0.7;
const MERGE_SIM_SAME_SUBJECT = 0.4;
const SAME_SUBJECT_CHARS = 8;

/** 前 8 个字相同 → 视为同一主语（「数学课（高等数学）…」/「用户是人工智能…」）。 */
function sameSubject(a, b) {
  const A = String(a || '').replace(/\s+/g, '');
  const B = String(b || '').replace(/\s+/g, '');
  const n = Math.min(SAME_SUBJECT_CHARS, A.length, B.length);
  if (n < 4) return false;
  return A.slice(0, n) === B.slice(0, n);
}

/**
 * 该不该合并成一条。
 * 同主语时放宽到 0.4 —— 主语相同就意味着"说的是同一件事"，
 * 细节变化（换元 → 定积分）本来就该覆盖旧记录，而不是并排存两条。
 */
function shouldMerge(a, b) {
  if (String(a) === String(b)) return { merge: true, sim: 1, why: '完全相同' };
  const sim = similarity(a, b);
  if (sim >= MERGE_SIM) return { merge: true, sim, why: '相似' };
  if (sameSubject(a, b) && sim >= MERGE_SIM_SAME_SUBJECT) {
    return { merge: true, sim, why: '同主语' };
  }
  return { merge: false, sim, why: '' };
}

/**
 * 这段查询里有多少落进了那条记忆。forget 用它找目标 ——
 * 用户给的是"记忆辅助系统"这种片段，比目标短，用 Jaccard 会被长度差拖死
 * （实测 0.36，判成"没找到"），用它就是 1.0。
 */
function coverage(queryText, targetText) {
  const Q = bigrams(queryText);
  const T = bigrams(targetText);
  if (Q.size === 0) return 0;
  let inter = 0;
  for (const g of Q) if (T.has(g)) inter += 1;
  return inter / Q.size;
}

const ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'text', 'level'],
  properties: {
    id: { type: 'string' },
    text: { type: 'string' },
    level: { type: 'integer' },
    score: { type: 'number' },
  },
};

/**
 * 给搜索结果做显示前缀。
 * 为什么塞进 text 而不是另加 star/state 字段：
 * 2026-12-09 发现 memory_search 的 output schema 是 additionalProperties:false，
 * 我在 0.6.0 加了 star/state 两个字段，导致这个工具直接报
 * "not a declared property" → 整个搜索工具不可用。字段不能乱加，只能折进 text。
 */
function hitLabel(it) {
  const tag = stateOf(it) === STATE_ARCHIVED ? '已归档' : `${starOf(it)}★`;
  return `[${tag}] ${String(it.text)}`;
}

function buildTools() {
  return [
    {
      name: 'memory_remember',
      description:
        '把值得留下的东西写进记忆库。三档用法：'
        + '① 跨会话仍然成立的事实（身份、长期偏好、正在做的事、明确的承诺）→ level 1 或 2；'
        + '② 这次聊到、以后可能还用得上的上下文（做过的事、遇到的问题、临时决定）→ level 3；'
        + '③ 闲聊里提到、但说不准以后有没有用的（近况、情绪、随口说的小事）→ level 4（候选池）。'
        + '候选池不参与注入，只有以后被强烈提到才升到二级，所以拿不准的一律丢 4 级，不要犹豫。'
        + '纯寒暄（"在吗""好的"）不记。同一件事重复调用会合并，不会存成两条，每轮最多记一条。'
        + '\n\n⚠️ 一条只写一件事（2026-12-10 定）。判断标准：「如果其中一部分过期了，剩下的还单独成立吗？」'
        + '成立 → 拆成多条。典型该拆的：把「考试形式 + 考试日期 + 上次排名 + 复习套路」塞进一条，'
        + '会导致① 搜"期末"时把排名也注入（噪音）；② 日期过期了但套路还该留，同一条无法分别衰减；'
        + '③ keys 位置被摊薄，每件事只分到一两个词。'
        + '典型不该拆的：同一个人同一件事的连续补充（合并逻辑会处理）。拆太碎也不行 —— 每轮只注入 9 条，碎片化会挤占预算。',
        parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: {
          text: { type: 'string', description: '一句话说清，8~60 字，不要写"用户说"这种前缀；一条只写一件事' },
          level: {
            type: 'integer',
            enum: [1, 2, 3, 4],
            description: '1=每轮常驻；2=关键词命中才注入；3=更冷；4=候选池（不注入）。默认 2。',
          },
          pinned: {
            type: 'boolean',
            description: '身份类事实（我是谁、专业、长期不变的目标）设 true：永不降级、不删除、每轮注入。普通事实别开，开多了会挤爆注入预算。',
          },
          subject: {
            type: 'string',
            description: '这条是关于谁的。群友/私聊对象写 QQ 号，形如 qq:1234567890。'
              + '关于某个人的印象、偏好、约定一定要填 —— 填了之后换群、换私聊都能按这个人搜回来，而且永不自动删除。',
          },
          keys: {
            type: 'array',
            items: { type: 'string' },
            description: '这条记忆的别名 / 同义词 / 简称，2~5 个，用于以后被"换个说法"问到时还能命中。'
              + '例：记忆正文写「数学课（高等数学）已教到换元」，keys 就写 ["高数","数学","换元","积分"]。'
              + '不填会自动从正文取最稀有的 5 个词兜底 —— 但兜底解决不了换说法，建议填。',
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['ok', 'id', 'level', 'text', 'merged'],
          properties: {
            ok: { type: 'boolean' },
            id: { type: 'string' },
            level: { type: 'integer' },
            text: { type: 'string' },
            merged: { type: 'boolean' },
          },
        },
        render: (_args, v) => [{ type: 'text', text: `${v.merged ? '已更新' : '已记住'}（${v.level} 级，${v.id}）：${v.text}` }],
      },
      execute(args, exec) {
        const db = loadDb();
        const text = String(args.text || '').trim().slice(0, 300);
        if (text === '') throw new Error('text 不能为空');
        const level = [1, 2, 3, 4].includes(Number(args.level)) ? Number(args.level) : 2;
        const nowIso = new Date().toISOString();
        // 记下"从哪个窗口写进来的" —— 设置页会翻成会话名显示
        const from = (exec && exec.agent && exec.agent.id) || '';
        // 关于谁：qq:1234567890 这种。填了就等于"挂在人身上"，不衰减也不删。
        const subject = String(args.subject || '').trim().slice(0, 40).toLowerCase();

        // 作用域：pinned（身份类）跨工作区可见；其余按"写入时的工作目录"隔离。
        // 工作目录从 settings.sessions[会话 id] 里反查 —— pre-step 已经登记过。
        const stW = loadSettings();
        const recW = (stW.sessions || {})[from] || {};
        const scope = args.pinned === true ? 'global' : scopeOfCwd(recW.cwd, stW.scopeMode);
        // keys：别名/同义词。模型没给就本地取最稀有的 5 个 bigram 兜底。
        const keys = normalizeKeys(args.keys, text, db);

        // 去重：完全相同的直接算重复；其余用 shouldMerge（同主语时放宽阈值）
        let dup = null;
        let dupWhy = '';
        let dupSim = 0;
        for (const it of db.items) {
          const r = shouldMerge(it.text, text);
          if (r.merge) {
            dup = it;
            dupWhy = r.why;
            dupSim = r.sim;
            break;
          }
        }
        if (dup) {
          dup.text = text;
          dup.lastMentionedAt = nowIso;
          dup.lastUpgradedAt = nowIso;
          dup.level = Math.min(dup.level, level); // 只会升级，不会被这次调用降级
          if (args.pinned === true) dup.pinned = true;
          if (subject) dup.subject = subject;
          if (keys.length > 0) {
            const prevAt = { ...(dup.keyAt || {}) };
            const body = String(text || '').replace(/\s+/g, '').toLowerCase();
            const nextAt = {};
            for (const k of keys) {
              nextAt[k] = body.includes(String(k).replace(/\s+/g, '').toLowerCase())
                ? nowIso
                : (prevAt[k] || nowIso); // 正文没提到 → 保留原来的时间，不刷新
            }
            dup.keys = keys;
            dup.keyAt = nextAt;
          }
          dup.bounceFrom = null;
          // 被重新提到 → 从挂起/归档里复活（"零步纠错"：不用手动确认）
          if (stateOf(dup) !== STATE_ACTIVE) {
            dup.state = STATE_ACTIVE;
            delete dup.pendingSince;
            delete dup.archivedAt;
          }
          writeDb(db);
          markDistilledByText(text);
          diag(`工具 remember 合并（${dupWhy} ${dupSim.toFixed(2)}）→ ${dup.level} 级：${text.slice(0, 20)}`);
          return Promise.resolve({ ok: true, id: dup.id, level: dup.level, text: dup.text, merged: true });
        }

        const item = {
          id: newId(),
          text,
          level,
          pinned: args.pinned === true,
          ttlDays: null,
          subject,
          scope,
          keys,
          keyAt: Object.fromEntries(keys.map((k) => [k, nowIso])),
          sourceSession: from,
          // 溯源（2026-12-11）：记下"这条是从哪句话来的"。工具调用没有 payload，
          // 就用 recent.json 里最近一条原话 —— 实际触发记住的几乎总是它。
          sourceQuote: (() => { const r = lastRecentItem(); return r ? r.text.slice(0, 120) : ''; })(),
          sourceQuoteAt: (() => { const r = lastRecentItem(); return r ? r.ts : null; })(),
          createdAt: nowIso,
          lastMentionedAt: nowIso,
          lastUpgradedAt: nowIso,
          bounceFrom: null,
          dueAt: null,
        };
        db.items.push(item);
        writeDb(db);
        markDistilledByText(text);
        diag(`工具 remember 新增（${level} 级${subject ? '，关于 ' + subject : ''}）：${text.slice(0, 20)}`);
        return Promise.resolve({ ok: true, id: item.id, level, text, merged: false });
      },
    },

    {
      name: 'memory_search',
      description: '在记忆库里搜。按字面相似度排序，返回 id / 内容 / 级别 / 相似度。不知道之前记过什么时先搜一下，别凭印象回答。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string', description: '要找什么，几个关键词就够；留空则按最近顺序列出' },
          subject: { type: 'string', description: '按人查：传 qq号（如 qq:1234567890），只返回挂在这个人身上的记忆。换群/换私聊认人时用这个。' },
          limit: { type: 'integer', description: '最多返回几条，默认 5，上限 20' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['count', 'hits'],
          properties: {
            count: { type: 'integer' },
            hits: { type: 'array', items: ITEM_SCHEMA },
          },
        },
        render: (_args, v) =>
          v.count === 0
            ? [{ type: 'text', text: '记忆库里没有相关的条目。' }]
            : [{ type: 'text', text: `找到 ${v.count} 条：\n` + v.hits.map((h) => `· ${h.text}（${h.id}）`).join('\n') }],
      },
      execute(args) {
        const db = loadDb();
        const limit = Math.min(20, Math.max(1, Math.floor(Number(args.limit) || 5)));
        const q = String(args.query || '').trim();
        const subject = String(args.subject || '').trim().toLowerCase();

        // 按人过滤：传了 subject 就只看挂在这个人身上的条目
        // 主库 + 遗忘海：归档的细节也要能查到，只是不给它打分加成
        const sea = loadSea();
        const all = db.items.concat(sea.items.map((it) => ({ ...it, state: STATE_ARCHIVED })));
        const pool = subject ? all.filter((it) => String(it.subject || '').toLowerCase() === subject) : all;

        let hits;
        if (q === '') {
          hits = pool.slice(0, limit).map((it) => ({ id: it.id, text: hitLabel(it), level: it.level, score: 0 }));
        } else {
          const qb = bigrams(q);
          hits = pool
            // 用 matchScore（文本/覆盖率/keys 三者取最大），不用 scoreOf。
            // 实测 2026-12-05：搜「优化想法」时 scoreOf 只有 0.043（长条目把分母撑大），
            // 但 coverageWith / keys 都是 1.000 —— 用 scoreOf 会把该找到的全漏掉。
            .map((it) => ({ id: it.id, text: hitLabel(it), level: it.level, score: Math.round(matchScore(it, qb, idfFnOf(db), q) * 100) / 100 }))
            .filter((h) => h.score >= 0.15)
            .sort((a, b) => b.score - a.score)
            .slice(0, limit);
        }
        return Promise.resolve({ count: hits.length, hits });
      },
    },

    {
      name: 'memory_forget',
      description: '删掉一条记忆。用户说"这条记错了""别记这个"时用。优先用 id（先 memory_search 拿到），也可以给一段原文让它自己找最像的那条。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', description: '要删的记忆 id' },
          text: { type: 'string', description: '或者给一段原文，按相似度找最像的一条' },
          hard: {
            type: 'boolean',
            description: 'true = 物理删除（不可恢复）。默认 false：只归档进「遗忘海」，原文保留、不再注入。',
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['ok', 'reason', 'id', 'text'],
          properties: {
            ok: { type: 'boolean' },
            reason: { type: 'string' },
            id: { type: 'string' },
            text: { type: 'string' },
          },
        },
        render: (_args, v) =>
          (v.ok
            ? [{ type: 'text', text: v.reason === 'hard' ? `已物理删除 ${v.id}：${v.text}` : `已归档（遗忘海，原文保留）${v.id}：${v.text}` }]
            : [{ type: 'text', text: `没删：${v.reason}` }]),
      },
      execute(args) {
        const db = loadDb();
        const id = String(args.id || '').trim();
        const text = String(args.text || '').trim();

        let target = id ? db.items.find((it) => it.id === id) : null;
        if (!target && text) {
          const scored = db.items.map((it) => ({ it, s: coverageWith(it, bigrams(text)) })).sort((a, b) => b.s - a.s);
          if (scored.length > 0 && scored[0].s >= 0.6) target = scored[0].it;
        }
        if (!target) {
          return Promise.resolve({ ok: false, reason: '没找到匹配的记忆，先用 memory_search 查一下', id: '', text: '' });
        }

        if (args.hard === true) {
          db.items = db.items.filter((it) => it.id !== target.id);
          writeDb(db);
          diag(`工具 forget 物理删除 ${target.id}：${target.text.slice(0, 20)}`);
          return Promise.resolve({ ok: true, reason: 'hard', id: target.id, text: target.text });
        }

        // 默认归档：原文留着，只是不再注入（遗忘海）
        moveToSea(target, Date.now(), '手动忘记');
        db.items = db.items.filter((it) => it.id !== target.id);
        writeDb(db);
        diag(`工具 forget 归档 ${target.id} → 遗忘海：${target.text.slice(0, 20)}`);
        return Promise.resolve({ ok: true, reason: 'archived', id: target.id, text: target.text });
      },
    },

    {
      name: 'memory_digest',
      description:
        '回顾最近这些天记了什么。用户问"这周记了啥 / 最近有什么新记忆 / 昨天记住了什么"时用。'
        + '按日期分组返回新增条目（正文 + 星级），外加这段时间归档了几条。只读，不改库。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          days: { type: 'integer', description: '往前看几天，默认 7，最多 90' },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['ok', 'days', 'addedCount', 'days_'],
          properties: {
            ok: { type: 'boolean' },
            days: { type: 'integer' },
            addedCount: { type: 'integer' },
            archivedCount: { type: 'integer' },
            days_: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['date', 'items'], properties: { date: { type: 'string' }, items: { type: 'array', items: { type: 'string' } } } } },
          },
        },
        render: (_a, v) => {
          const lines = [];
          lines.push(`最近 ${v.days} 天新增 ${v.addedCount} 条${v.archivedCount ? `，归档 ${v.archivedCount} 条` : ''}`);
          for (const d of v.days_) {
            lines.push('');
            lines.push(`**${d.date}**`);
            for (const t of d.items) lines.push(`- ${t}`);
          }
          return [{ type: 'text', text: lines.join('\n') }];
        },
      },
      execute(args) {
        const r = digestOf(loadDb(), loadSea(), args.days, Date.now());
        diag(`工具 digest：最近 ${r.days} 天新增 ${r.addedCount} 条，归档 ${r.archivedCount} 条`);
        return Promise.resolve({ ok: true, ...r });
      },
    },
  ];
}

function registerMemoryTools(ctx) {
  let ok = 0;
  for (const def of buildTools()) {
    try {
      ctx.tools.register(def);
      ok += 1;
    } catch (error) {
      diag(`注册工具 ${def.name} 失败: ${error && error.message ? error.message : String(error)}`);
    }
  }
  diag(`已注册 ${ok} 个记忆工具`);
}

// ---------------------------------------------------------------- 装配

export async function apply(ctx) {
  diag('apply called (v2: 四级 + 降级)');

  // 上一次注入的时刻（毫秒）。只在"拿不到 step"时作为节流兜底。
  let lastInjectedAt = 0;
  // 首轮注入去重：按 agentId 记，不用"上一个是谁"的全局变量 ——
  // dsh-evolve 就栽在这里：全局 last-key 会把后面会话的首轮静默吞掉。
  const startupDone = new Set();

  ctx.on(
    'agent/pre-step',
    async (payload, next) => {
      const decision = await next();
      if (!decision || decision.kind === 'reject') return decision;
      if (payload && payload.signal && payload.signal.aborted) return decision;

      // 兜底：插件自己出任何错，都不该把整轮对话打崩。
      // 2026-12-06 就因为一个 TDZ（openingBlock 先用后声明）让整轮直接"处理失败"。
      try {
      const now = Date.now();
      const settings = loadSettings();

      // 会话身份：payload.agent.id 实测就是 session-xxxx（跟 ~/.dsh/sessions 下的目录名一致）。
      const sessionId =
        (payload && payload.agent && (payload.agent.id || (payload.agent.session && payload.agent.session.id))) || '';

      // 登记这个窗口，好让设置页能列出来。只在首次见到 / 隔了 30 分钟才写盘。
      if (sessionId) {
        const cwd = (payload.agent && payload.agent.session && payload.agent.session.header && payload.agent.session.header.cwd) || '';
        if (rememberSession(settings, sessionId, new Date(now).toISOString(), cwd)) {
          try {
            writeSettings(settings);
          } catch (error) {
            diag(`写 settings.json 失败: ${error && error.message ? error.message : String(error)}`);
          }
        }
      }

      // 一轮只注入一次：只在 step 1 注入，后面的 step 直接跳过。
      // 拿不到 step 时用 5 分钟节流兜底，别每步都塞一条。
      const step = payload && typeof payload.step === 'number' ? payload.step : undefined;
      if (step !== undefined && step > 1) return decision;
      if (step === undefined && now - lastInjectedAt < 5 * 60 * 1000) return decision;

      const db = loadDb();
      if (!settings.enabled) return decision;

      // 会话级开关：这个窗口被静音就整轮不注入
      if (sessionId && settings.mutedSessions.includes(sessionId)) {
        diag(`会话 ${sessionId.slice(0, 16)} 已静音，跳过注入`);
        return decision;
      }

      // 作用域两层：
      //   ① 会话层：这条记忆如果只绑定了某些会话，别的窗口看不见它；
      //   ② 工作区/通道层：QQ 桥接窗口里记的东西，不串进个人的学习窗口。
      //      global（pinned / 查不到来源的老条目）处处可见。
      const curCwd = String(
        (payload && payload.agent && payload.agent.session && payload.agent.session.header
          && payload.agent.session.header.cwd) || '',
      );
      const curScope = scopeOfCwd(curCwd, settings.scopeMode);
      const scopeOn = settings.scopeFilter !== false;
      const pool = db.items.filter(
        (it) => stateOf(it) === STATE_ACTIVE
          && inScope(it, sessionId)
          && (!scopeOn || scopeCompatible(scopeOfItem(it, settings), curScope))
          // 临时静音（2026-12-11）：到期自动恢复，不用手动记得
          && !(Date.parse(it.mutedUntil) > now),
      );

      // 先把「这一轮该注入的」挑出来，并立刻标记为「被提及」。
      // 顺序很关键，两个坑都是实测踩出来的：
      //   ① 先衰减再挑 → 老的记忆先被降级，就没得注入了；
      //   ② 先注入后刷新 → 同一轮的 tick 仍按旧时间算，刚用到的记忆当场被降。
      // 常驻层：星级模式下按「星级 × 新鲜度」排序取前 ALWAYS_CAP 条；
      // 老模式还是「level===1 或 pinned」。
      let always = settings.starMode === false
        ? pool.filter((it) => it.level === 1 || it.pinned)
        : pickAlways(pool, now);
      const pinnedCount = always.filter((it) => it.pinned).length;

      // 一级上限：常驻条目一多，每轮注入会被自己撑爆。
      // 超了就把「最久没被真正提到」的降回二级 —— 它还能靠关键词回来。
      // 固定（pinned）的不算在里面，也不会被踢。
      const mutable = always.filter((it) => !it.pinned);
      let demoted = 0;
      if (mutable.length > MAX_LEVEL1) {
        const overflow = mutable
          .slice()
          .sort((a, b) => (Date.parse(a.lastMentionedAt) || 0) - (Date.parse(b.lastMentionedAt) || 0))
          .slice(0, mutable.length - MAX_LEVEL1);
        for (const it of overflow) {
          it.level = 2;
          it.lastUpgradedAt = new Date(now).toISOString();
          demoted += 1;
          diag(`一级超过 ${MAX_LEVEL1} 条，降回二级：${it.text.slice(0, 12)}`);
        }
        always = pool.filter((it) => it.level === 1 || it.pinned);
      }

      // 二三级：本轮消息里命中关键词的，临时提到一级一起注入。
      // bounceFrom 记住原来几级，3 天后由 tick() 降回去。
      // 四级是「候选池」：**不参与注入**，只有被强烈命中才升到二级 ——
      // 这样闲聊类条目进来不会污染上下文，等它自己证明重要。
      const userText = latestUserText(payload, decision);
      const msgBigrams = bigrams(userText);
      const related = [];
      const hitInfo = new Map(); // id → { why }，只在内存里，供注入块显示"凭什么命中"

      // 提醒的时机（2026-12-11 重构）：
      //   之前有两段互斥逻辑（2 小时提炼 + 30 分钟收尾），结果 30 分钟那段永远不生效
      //   （被 `!distillBlock` 挡掉），而且同一断档里会连发 3 次（因为每轮都重算）。
      //   现在统一成 decideReminder()：
      //     < 30 分钟        → 不提醒（靠 DSH 自己的上下文硬抗就够了）
      //     30 分钟 ~ 2 小时 → 收尾文案（"上次会话还有 N 条没提炼"）
      //     ≥ 2 小时         → 提炼文案（"这期间你说过…"）
      //     冷却 30 分钟      → 同一断档内不再重复提醒
      const gapHours = settings.distillGapHours === undefined ? 2 : Number(settings.distillGapHours);
      const gapMinutes = settings.sessionGapMinutes === undefined ? 30 : Number(settings.sessionGapMinutes);
      const prevActivity = lastActivityAt();
      const idleMinutes = prevActivity > 0 ? Math.round((now - prevActivity) / 60000) : 0;
      let reminder = null;
      if (settings.recentLog !== false) {
        reminder = decideReminder(idleMinutes, undistilledRecent(8), lastRemindAt(), now, {
          gapMinutes,
          distillMinutes: Math.round(gapHours * 60),
        });
        if (reminder) {
          markExposed(reminder.pending);
          // 记下这次提醒的时间 —— 冷却靠它，不然同一断档里每轮都会提一次
          setLastRemindAt(now);
          diag(`提醒（${reminder.kind}）：隔了 ${idleMinutes} 分钟，${reminder.pending.length} 条未提炼原话`);
        }
      }
      let distillBlock = reminder ? `\n\n${reminder.text}` : '';
      const wrapUpBlock = '';   // 已并入 reminder，保留变量名以免漏改引用

      // 「差点命中」的查询：只在真要提醒时带出去，并顺手清空。
      // 目的：让真实查询暴露 keys 缺口，而不是靠我闭着眼想同义词。
      if (distillBlock !== '') {
        const misses = takeMisses();
        if (misses.length > 0) {
          const lines = misses.slice(-5).map((m) => `- "${m.q}"（${m.score}）`);
          distillBlock += `\n\n另外，这几句最近差点命中、但没过阈值：\n${lines.join('\n')}\n如果它们其实该指向某条记忆，找出那条，用 memory_remember 重发正文并把这个词加进 keys。`;
          diag(`附带差点命中：${misses.length} 条查询`);
        }
      }


      // 记下这句话 —— 新会话开场时能带上"你在别的窗口刚说过什么"。
      // 只存原话，不参与打分；提炼记忆仍然靠 remember。
      if (settings.recentLog !== false) recordRecent(sessionId, userText, now);

      // 明确说"以后都…/每次都要…/别再…"→ 直接入库，不等模型想起来调用 remember
      let autoAdded = false;
      if (settings.autoRemember !== false) {
        const autos = autoCaptureRules(userText, db, now, curScope);
        if (autos.length > 0) autoAdded = true;
      }
      const promoted = []; // 四级 → 二级 的
      // IDF：让"记忆""今天"这类满库都是的词少加分，让"换元"这类罕见词多加分。
      const idfFn = idfFnOf(db);
      let bestAll = 0; // 全库最高分：用来判断"差点命中"（不注入，但值得补 keys）
      if (msgBigrams.size > 0) {
        for (const it of pool) {
          const s = matchScore(it, msgBigrams, idfFn, userText);
          if (s > bestAll) bestAll = s;
        }
        if (settings.maxPromote > 0) {
          const hits = pool
            .filter((it) => it.level === 2 || it.level === 3)
            .map((it) => ({ it, score: matchScore(it, msgBigrams, idfFn, userText) }))
            .filter((x) => x.score >= settings.hitThreshold)
            .sort((a, b) => b.score - a.score)
            .slice(0, settings.maxPromote);

          for (const { it, score } of hits) {
            if (!it.bounceFrom) it.bounceFrom = it.level;
            it.level = 1;
            related.push(it);
            // 命中计数（2026-12-11）：让"这条到底有没有用"变得可见
            it.hitCount = (Number(it.hitCount) || 0) + 1;
            it.lastHitAt = new Date(now).toISOString();
            // 记下"凭什么命中"：命中词最多 3 个 + 分数。只放内存，不写进 memories.json。
            const ib = itemBigrams(it);
            const words = [];
            for (const g of msgBigrams) if (ib.has(g)) words.push(g);
            const keyHit = Array.isArray(it.keys)
              ? it.keys.filter((k) => String(k) && String(userText).replace(/\s+/g, '').toLowerCase().includes(String(k).replace(/\s+/g, '').toLowerCase()))
              : [];
            const whyParts = [];
            if (keyHit.length > 0) whyParts.push(`keys:${keyHit.slice(0, 2).join('/')}`);
            if (words.length > 0) whyParts.push(words.slice(0, 3).join(' '));
            whyParts.push(score.toFixed(2));
            hitInfo.set(it.id, { why: whyParts.join(' ') });
            it.lastHitWhy = whyParts.join(' ');   // 留档：让设置页能说"它上次靠什么被想起来"
            diag(`关键词命中「${it.text.slice(0, 12)}」相关度 ${score.toFixed(2)} → 临时提到一级（${whyParts.join(' | ')}）`);
          }

          // 主题族召回：问的是"那一类"而不是"那一条"时，相似度只能捞出一两条。
          // 比如「目前想法完成几个了」——"想法"这个词满库都是（idf 0.81），
          // 单独命中拿不到分，但这一族（优化想法①~⑫）该整族出现。
          const topicGroups = new Map();
          for (const it of pool) {
            const tp = topicOf(it);
            if (!tp) continue;
            if (!topicGroups.has(tp)) topicGroups.set(tp, []);
            topicGroups.get(tp).push(it);
          }
          const normMsg = String(userText).replace(/\s+/g, '').toLowerCase();
          const topicNeedles = [];
          for (const [tp, group] of topicGroups) {
            if (group.length < 2) continue; // 只有一条不叫"族"
            const needles = [tp, tp.slice(-2), tp.slice(-3)].filter((s) => s && s.length >= 2);
            const hit = needles.find((n) => normMsg.includes(n.toLowerCase()));
            if (!hit) continue;
            // 整族按权重取前 3，跳过已经在"相关"里的
            const ordered = group
              .filter((it) => !related.some((r) => r.id === it.id))
              .map((it) => ({ it, w: starWeight(it, now).w }))
              .sort((a, b) => b.w - a.w)
              .slice(0, 3);
            for (const { it } of ordered) {
              if (!it.bounceFrom) it.bounceFrom = it.level;
              it.level = 1;
              related.push(it);
              hitInfo.set(it.id, { why: `topic:${tp}（${group.length} 条同族）` });
            }
            if (ordered.length > 0) {
              diag(`主题族命中「${tp}」共 ${group.length} 条 → 取前 ${ordered.length} 条`);
            }
            topicNeedles.push(tp);
          }
        }

        // 候选池：这次聊的话里有 60% 落在它身上，才升二级。
        // 注意这里量的是"消息有多少落进记忆"，不是"记忆有多少被消息命中" ——
        // 后者会被记忆长度稀释（实测一条 14 个字的候选，消息命中 4 段只有 0.29）。
        for (const it of pool.filter((x) => x.level === 4)) {
          if (msgBigrams.size < 3) break; // 太短的问句容易全命中，不升级
          const score = coverageWith(it, msgBigrams);
          if (score >= 0.6) {
            it.level = 2;
            promoted.push(it);
            diag(`候选池「${it.text.slice(0, 12)}」被强烈命中 ${score.toFixed(2)} → 升到二级`);
          }
        }
      }

      // 待复核：到期未确认的条目。不注入内容，但要在注入块里报一句 ——
      // 否则它们会静静躺在 memories.json 里，永远没人处理。
      const pendingItems = db.items.filter((it) => stateOf(it) === STATE_PENDING);
      const text = renderText(always, related, settings.maxChars, pendingItems, hitInfo, settings.starMode !== false, settings.topicGrouping !== false);
      const nowIso = new Date(now).toISOString();

      // 一级不再"注入即续命"。
      // 以前这里是 `for (const it of always) it.lastMentionedAt = nowIso;` ——
      // 一级每轮都注入，于是每轮都被判成"刚被提到"，永远不降级，只进不出。
      // 改成：只有这条的**内容**真的被这一轮说到（覆盖率 ≥ 0.5）才续命。
      const refreshed = [];
      for (const it of always) {
        const c = msgBigrams.size > 0 ? coverageWith(it, msgBigrams) : 0;
        if (c >= 0.5) {
          it.lastMentionedAt = nowIso;
          refreshed.push(`${it.text.slice(0, 10)}(${c.toFixed(2)})`);
        }
      }
      if (refreshed.length > 0) diag(`一级被真正提到 ${refreshed.length} 条：${refreshed.join('、')}`);

      for (const it of related) it.lastMentionedAt = nowIso;
      for (const it of promoted) {
        // 刚升到二级：把计时起点也刷新，否则它带着"很旧"的时间戳，下一轮立刻被降回去
        it.lastMentionedAt = nowIso;
        it.lastUpgradedAt = nowIso;
      }

      // 惰性衰减（此时刚被刷新过的条目 idle 为 0，不会被误降）
      const changed = tick(db, now, { starMode: settings.starMode !== false });

      // 只有真的改动了才写盘。
      // 以前是 `always.length > 0` 就写 —— 只要有一级记忆，每一步都写一次整个文件，
      // 实测 6 条也要 ~9 ms/步，20000 条要 60 ms。绝大多数 step 其实什么都没变。
      const dirty = autoAdded || changed || refreshed.length > 0 || related.length > 0 || promoted.length > 0 || demoted > 0;
      if (dirty) {
        try {
          writeDb(db);
        } catch (error) {
          diag(`写 memories.json 失败: ${error && error.message ? error.message : String(error)}`);
        }
      }

      if (text === '') {
        // 空库也要留痕：否则外面看不出是"跳过"还是"没触发"
        diag(`跳过：库共 ${db.items.length} 条，一级 0 条（memories.json 存在=${fs.existsSync(DB_FILE)}）`);
        return decision;
      }

      // 统计（2026-12-11）：只记计数 —— 多少轮、多少轮命中、命中几条、靠 keys 还是靠字面
      if (settings.statsLog !== false) {
        let keyHitCount = 0;
        let literalHitCount = 0;
        for (const info of hitInfo.values()) {
          if (String(info.why || '').includes('keys:')) keyHitCount += 1;
          else literalHitCount += 1;
        }
        try {
          recordStats({
            hits: related.length,
            keyHits: keyHitCount,
            literalHits: literalHitCount,
            alwaysSum: always.length,
            items: db.items.length,
            round: Number(payload && payload.turn) || 0,
          }, now);
        } catch (err) {
          diag(`!! 统计写入失败：${err && err.message ? err.message : err}`);
        }
      }
      // 首轮注入：这个会话第一次跑 pre-step 时，把开场块插到【用户第一句之前】。
      const isStartup = sessionId !== '' && !startupDone.has(sessionId);
      if (isStartup) {
        startupDone.add(sessionId);
        const opening = renderOpening(always);
        if (opening !== '') {
          // 别的会话最近说过的话（只放原话，最多 3 条，每条 60 字）。
          // ⚠️ 必须在 startupMsg 之前算好：2026-12-06 把它写在 startupMsg 后面，
          // openingBlock 落在 TDZ 里 → "Cannot access before initialization"，
          // 整个 pre-step 抛错，那一轮直接失败。
          let openingBlock = opening;
          if (settings.recentLog !== false) {
            const others = recentOtherSessions(sessionId, RECENT_SHOW);
            if (others.length > 0) {
              const lines = others.map((o) => `- [${o.stamp}] ${o.text}`);
              openingBlock = opening.replace(
                '</system-reminder>',
                `${`\n\n近期别的会话说过的话（原话，仅供参考）：\n${lines.join('\n')}`}</system-reminder>`,
              );
              diag(`首轮注入：附上别的会话最近 ${others.length} 条原话`);
            }
          }
          if (distillBlock) openingBlock = openingBlock.replace('</system-reminder>', `${distillBlock}</system-reminder>`);
          if (wrapUpBlock) openingBlock = openingBlock.replace('</system-reminder>', `${wrapUpBlock}</system-reminder>`);
          const startupMsg = {
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: openingBlock }],
            source: { kind: name, form: 'startup', sections: [{ name, text: openingBlock }] },
          };
          const msgs = [...decision.messages];
          let at = -1;
          for (let i = msgs.length - 1; i >= 0; i -= 1) {
            if (msgs[i] && msgs[i].role === 'user') { at = i; break; }
          }
          if (at < 0) at = msgs.length;
          msgs.splice(at, 0, startupMsg);
          diag(`首轮注入（startup）${always.length} 条 / ${opening.length} 字，插在第 ${at} 位（用户第一句之前）`);
          lastInjectedAt = now;
          recordInjection(always, related, hitInfo, (openingBlock || '').length, now);
          return { ...decision, messages: msgs };
        }
        diag('首轮注入（startup）：没有可放的条目，退回常规注入');
      }

      // 差点命中 → 记下来，等下次提醒时带出去（这才是补 keys 的真实依据）
      if (related.length === 0 && bestAll >= MISS_LOW && bestAll < settings.hitThreshold) {
        if (recordMiss(userText, bestAll, now)) {
          diag(`差点命中（${bestAll.toFixed(2)}）已记下："${String(userText).slice(0, 20)}"`);
        }
      }


      const pendingNote = pendingItems.length > 0 ? `，待复核 ${pendingItems.length}` : '';
      diag(`注入 常驻${always.length} + 相关${related.length}（共 ${db.items.length} 条${pendingNote}，turn=${payload && payload.turn} step=${step}）`);
      lastInjectedAt = now;

      const textWithDistill = distillBlock ? `${text}${distillBlock}` : text;
      const message = {
        // DSH 要求每条 user/message 都有 id，否则恢复会话时会抛
        // "lacks an identified message"。DSH 自己的 time-context 用
        // createUserMessage() 生成，内部第一件事就是给 id 赋 UUID。
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: textWithDistill }],
        source: { kind: name, form: 'snapshot', sections: [{ name, text: textWithDistill }] },
      };

      recordInjection(always, related, hitInfo, (textWithDistill || '').length, now);
      return { ...decision, messages: [...decision.messages, message] };
      } catch (err) {
        // 出错就不注入，但把错误写进日志，方便事后查
        diag(`!! pre-step 出错，本轮跳过注入：${err && err.message ? err.message : err}`);
        if (err && err.stack) diag(String(err.stack).split('\n').slice(0, 4).join(' | '));
        return decision;
      }
    },
    { prepend: true },
  );

  diag('pre-step 监听已注册');

  // 设置页那几条接口。注册失败只影响 UI，不影响注入。
  try {
    const routes = createRoutes();
    for (const route of routes) {
      ctx.connection.fetch.register({
        path: route.path,
        methods: route.methods,
        requestBody: 'buffered',
        fetch: route.fetch,
      });
    }
    diag(`已注册 ${routes.length} 条设置页接口`);
  } catch (error) {
    diag(`注册设置页接口失败: ${error && error.message ? error.message : String(error)}`);
  }

  // 模型工具：remember / search / forget
  try {
    registerMemoryTools(ctx);
  } catch (error) {
    diag(`注册记忆工具失败: ${error && error.message ? error.message : String(error)}`);
  }
}

// ---------------------------------------------------------------- 设置页接口

function jsonReply(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function levelStats(items) {
  const byLevel = { 1: 0, 2: 0, 3: 0, 4: 0 };
  for (const it of items) {
    const lv = Math.min(4, Math.max(1, Number(it.level) || 1));
    byLevel[lv] += 1;
  }
  const byState = { active: 0, pending: 0, archived: 0 };
  const byStar = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const it of items) {
    byState[stateOf(it)] += 1;
    byStar[starOf(it)] += 1;
  }
  return { total: items.length, byLevel, byState, byStar };
}

function tailOf(file, lines, maxLines) {
  try {
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-lines).slice(-maxLines);
  } catch {
    return [];
  }
}

/** 把一条记忆整理成前端好渲染的形状（只读派生字段，不写盘）。 */
function viewOf(it) {
  const idle = (Date.now() - Math.max(Date.parse(it.lastMentionedAt) || 0, Date.parse(it.lastUpgradedAt) || 0)) / DAY;
  return {
    id: it.id,
    text: it.text,
    level: it.level,
    bounceFrom: it.bounceFrom || null,
    dueAt: it.dueAt || null,
    pinned: it.pinned === true,
    star: starOf(it),
    state: stateOf(it),
    pendingSince: it.pendingSince || null,
    archivedAt: it.archivedAt || null,
    ttlDays: Number(it.ttlDays) > 0 ? Number(it.ttlDays) : null,
    source: it.sourceSession || '',
    sourceQuote: it.sourceQuote || '',      // 这条记忆出自哪句原话
    mergedInto: it.mergedInto || '',        // 被合并进哪条（时间线要用）
    archiveReason: it.archiveReason || '',
    sourceQuoteAt: it.sourceQuoteAt || null,
    subject: it.subject || '',
    sessions: Array.isArray(it.sessions) ? it.sessions : [],
    createdAt: it.createdAt || null,
    keys: Array.isArray(it.keys) ? it.keys : [],   // 设置页搜索要用（2026-12-11）
    mutedUntil: it.mutedUntil || null,             // 临时静音到什么时候
    hitCount: Number(it.hitCount) || 0,
    lastHitAt: it.lastHitAt || null,
    lastHitWhy: it.lastHitWhy || '' ,
    lastMentionedAt: it.lastMentionedAt,
    idleDays: Math.max(0, Math.round(idle * 10) / 10),
  };
}

// ---------------------------------------------------------------- 导出 / 导入
// 设计要点（2026-12-09 定）：
//   ① 带 version，以后改结构还能辨认旧文件
//   ② 导入先备份，再按 id + 文本双去重（幂等：同一份导入两次结果一样）
//   ③ 默认不导出 recent.json（那是原话，涉及隐私），需要时另开参数

const EXPORT_VERSION = 1;

function buildExport(db, sea, now) {
  return {
    version: EXPORT_VERSION,
    kind: 'memory-assist-export',
    exportedAt: new Date(now).toISOString(),
    counts: { active: Array.isArray(db.items) ? db.items.length : 0, archived: Array.isArray(sea.items) ? sea.items.length : 0 },
    items: (db.items || []).map((it) => ({ ...it })),
    forgetfulSea: (sea.items || []).map((it) => ({ ...it })),
  };
}

/**
 * 只含统计、不含任何记忆正文的报告（2026-12-12）。
 *
 * 为什么单独做一份：让志愿者把"用得怎么样"发回来，又不暴露他记住了什么。
 * 里面有：轮次、命中率、命中来源、库规模、星级分布；一个字的内容都没有。
 */
function buildStatsReport(stats, libStats, now) {
  const t = (stats && stats.totals) || {};
  const l = libStats || { total: 0, byStar: {}, byLevel: {}, byState: {} };
  const rate = t.rounds ? Math.round(((t.hitRounds || 0) / t.rounds) * 1000) / 10 : 0;
  const perHit = t.hitRounds ? Math.round(((t.hitItems || 0) / t.hitRounds) * 10) / 10 : 0;
  const keyTotal = (t.keyHits || 0) + (t.literalHits || 0);
  const keyRatio = keyTotal ? Math.round(((t.keyHits || 0) / keyTotal) * 1000) / 10 : 0;

  const lines = [];
  lines.push('# 记忆插件 · 使用统计');
  lines.push('');
  lines.push(`导出时间：${new Date(now).toLocaleString('zh-CN')}`);
  lines.push('');
  lines.push('## 命中情况');
  lines.push('');
  lines.push(`- 注入轮次：${t.rounds || 0}`);
  lines.push(`- 命中轮次：${t.hitRounds || 0}（轮次命中率 ${rate}%）`);
  lines.push(`- 命中条目：${t.hitItems || 0} 条（平均每次命中 ${perHit} 条）`);
  lines.push(`- 命中来源：keys ${t.keyHits || 0} 次 / 字面 ${t.literalHits || 0} 次（keys 占 ${keyRatio}%）`);
  if (t.firstHitRound !== undefined) lines.push(`- 首次命中：DSH 第 ${t.firstHitRound} 轮（这是 DSH 的全局轮次编号，不是本插件数出来的轮数）`);
  lines.push('');
  lines.push('> **命中率的定义**：有「本轮相关」条目的轮次 ÷ 总轮次。');
  lines.push('> **常驻层不算命中** —— 它每轮都固定注入（默认最多 9 条），一直都在起作用。');
  lines.push('> 所以命中率低不等于没用：常驻层是"底薪"，命中是"奖金"。');
  lines.push('> 库小于 10 条时的轮次不计入命中率（冷启动保护），所以早期数字不会拖低它。');
  lines.push('');
  lines.push('## 库规模');
  lines.push('');
  lines.push(`- 共 ${l.total} 条`);
  const st = l.byStar || {};
  lines.push(`- 星级：5★${st[5] || 0} / 4★${st[4] || 0} / 3★${st[3] || 0} / 2★${st[2] || 0} / 1★${st[1] || 0}`);
  const bs = l.byState || {};
  lines.push(`- 状态：正常 ${bs.active || 0} / 待复核 ${bs.pending || 0} / 已归档 ${bs.archived || 0}`);
  lines.push('');
  lines.push('## 按天明细');
  lines.push('');
  const days = Object.keys((stats && stats.days) || {}).sort();
  if (days.length === 0) {
    lines.push('（还没有记录）');
  } else {
    lines.push('| 日期 | 轮次 | 命中轮次 | 命中条目 | 靠 keys | 靠字面 | 当天库大小 |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|');
    for (const d of days) {
      const x = stats.days[d];
      lines.push(`| ${d} | ${x.rounds || 0} | ${x.hitRounds || 0} | ${x.hitItems || 0} | ${x.keyHits || 0} | ${x.literalHits || 0} | ${x.items || 0} |`);
    }
  }
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('**这份文件里没有任何记忆内容 —— 只有计数。**');
  return lines.join('\n');
}

function exportMarkdown(bundle) {
  const lines = [];
  lines.push(`# 记忆导出（${bundle.exportedAt}）`);
  lines.push('');
  lines.push(`主库 ${(bundle.items || []).length} 条，遗忘海 ${(bundle.forgetfulSea || []).length} 条。`);
  lines.push('');
  lines.push('## 主库');
  for (const it of bundle.items || []) lines.push(`- [${starOf(it)}★] ${String(it.text).trim()}`);
  if ((bundle.forgetfulSea || []).length > 0) {
    lines.push('');
    lines.push('## 遗忘海');
    for (const it of bundle.forgetfulSea) lines.push(`- ${String(it.text).trim()}`);
  }
  return lines.join('\n');
}

/**
 * 导入时的字段清洗（2026-12-12）。
 *
 * 为什么必须做：以前只挡空 text，star:"abc" / level:99 / keys:"字符串"
 * 会原样进库 → starOf 走到奇怪分支、keys.map 直接抛异常，把库搞脏。
 *
 * 规则：白名单 + 类型钳制。认得的字段才留，认不得的直接丢掉（不报错）。
 * 返回 null 表示这条不可用（调用方计入 skipped）。
 */
function sanitizeItem(raw, nowIso) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = typeof raw.text === 'string' ? raw.text.trim() : '';
  if (text === '') return null;

  const out = { text: text.slice(0, 500) };
  if (typeof raw.id === 'string' && raw.id.trim() !== '') out.id = raw.id.trim().slice(0, 80);

  const lv = Math.floor(Number(raw.level));
  out.level = Number.isFinite(lv) ? Math.min(4, Math.max(1, lv)) : 2;

  if (raw.star !== undefined) {
    const st = Math.floor(Number(raw.star));
    if (Number.isFinite(st)) out.star = Math.min(5, Math.max(1, st));
  }
  if (raw.pinned !== undefined) out.pinned = raw.pinned === true;

  if (raw.ttlDays !== undefined && raw.ttlDays !== null) {
    const d = Math.floor(Number(raw.ttlDays));
    if (Number.isFinite(d) && d > 0) out.ttlDays = Math.min(3650, d);
  }
  if (typeof raw.subject === 'string' && raw.subject.trim() !== '') out.subject = raw.subject.trim().slice(0, 60);
  if (typeof raw.scope === 'string' && raw.scope.trim() !== '') out.scope = raw.scope.trim().slice(0, 40);

  if (Array.isArray(raw.keys)) {
    out.keys = raw.keys
      .filter((k) => typeof k === 'string' && k.trim() !== '')
      .map((k) => k.trim().slice(0, 20))
      .slice(0, 12);
  }
  if (raw.keyAt && typeof raw.keyAt === 'object' && !Array.isArray(raw.keyAt)) {
    const at = {};
    for (const [k, v] of Object.entries(raw.keyAt)) {
      if (typeof k !== 'string' || !k.trim()) continue;
      if (typeof v !== 'string' || Number.isNaN(Date.parse(v))) continue;
      at[k.trim().slice(0, 20)] = v;
    }
    if (Object.keys(at).length > 0) out.keyAt = at;
  }

  const stampFields = ['createdAt', 'lastMentionedAt', 'lastUpgradedAt', 'sourceQuoteAt', 'lastHitAt', 'mutedUntil', 'dueAt', 'archivedAt', 'pendingSince'];
  for (const k of stampFields) {
    if (typeof raw[k] === 'string' && !Number.isNaN(Date.parse(raw[k]))) out[k] = raw[k];
  }
  if (!out.createdAt) out.createdAt = nowIso;
  if (!out.lastMentionedAt) out.lastMentionedAt = out.createdAt;

  if (typeof raw.sourceSession === 'string') out.sourceSession = raw.sourceSession.slice(0, 80);
  if (typeof raw.sourceQuote === 'string') out.sourceQuote = raw.sourceQuote.slice(0, 120);
  if (typeof raw.lastHitWhy === 'string') out.lastHitWhy = raw.lastHitWhy.slice(0, 120);
  if (raw.hitCount !== undefined) {
    const hc = Math.floor(Number(raw.hitCount));
    if (Number.isFinite(hc) && hc >= 0) out.hitCount = Math.min(10000000, hc);
  }
  if (typeof raw.mergedInto === 'string') out.mergedInto = raw.mergedInto.slice(0, 80);
  if (typeof raw.archiveReason === 'string') out.archiveReason = raw.archiveReason.slice(0, 80);
  if (raw.state === 'pending' || raw.state === 'active' || raw.state === 'archived') out.state = raw.state;

  return out;
}

/**
 * 合并一份导出包进当前库。
 * 幂等：同一份包导入两次，第二次 added=0、updated 不变。
 */
function mergeBundle(db, sea, bundle, now) {
  const result = { added: 0, updated: 0, skipped: 0, seaAdded: 0 };
  const nowIso = new Date(now).toISOString();

  for (const rawItem of Array.isArray(bundle.items) ? bundle.items : []) {
    const raw = sanitizeItem(rawItem, nowIso);
    if (!raw) {
      result.skipped += 1;
      continue;
    }
    const id = String(raw.id || '');
    const byId = id ? db.items.find((x) => x.id === id) : null;
    if (byId) {
      // 同 id：正文取“更晚被提到”的那份，星级取较高，keys 补空缺
      if ((Date.parse(raw.lastMentionedAt) || 0) > (Date.parse(byId.lastMentionedAt) || 0)) {
        byId.text = raw.text;
        byId.lastMentionedAt = raw.lastMentionedAt || byId.lastMentionedAt;
      }
      byId.star = Math.max(Number(byId.star) || 1, Number(raw.star) || 1);
      if ((!byId.keys || byId.keys.length === 0) && Array.isArray(raw.keys) && raw.keys.length > 0) byId.keys = raw.keys;
      result.updated += 1;
      continue;
    }
    // 不同 id 但正文一样 → 当重复，跳过
    if (db.items.some((x) => x.text === raw.text)) {
      result.skipped += 1;
      continue;
    }
    db.items.push({ ...raw, id: id || newId(), lastMentionedAt: raw.lastMentionedAt || nowIso });
    result.added += 1;
  }

  for (const rawItem of Array.isArray(bundle.forgetfulSea) ? bundle.forgetfulSea : []) {
    const raw = sanitizeItem(rawItem, nowIso);
    if (!raw) continue;
    if (sea.items.some((x) => x.text === raw.text || (raw.id && x.id === raw.id))) continue;
    sea.items.push({ ...raw, state: STATE_ARCHIVED, archivedAt: raw.archivedAt || nowIso });
    result.seaAdded += 1;
  }

  return result;
}

async function bodyOf(request) {
  try {
    const body = await request.json();
    return body && typeof body === 'object' ? body : {};
  } catch {
    return {};
  }
}

function createRoutes() {
  return [
    {
      path: '/api/memory-assist/export',
      methods: ['GET'],
      fetch: async (request) => {
        const db = loadDb();
        const sea = loadSea();
        const bundle = buildExport(db, sea, Date.now());
        let format = '';
        try {
          format = new URL(request.url).searchParams.get('format') || '';
        } catch {
          format = '';
        }
        if (format === 'md') {
          return new Response(exportMarkdown(bundle), {
            headers: { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store' },
          });
        }
        // 只导统计，不含任何正文 —— 给志愿者回传「用得怎么样」用
        if (format === 'stats') {
          const report = buildStatsReport(loadStats(), levelStats(db.items), Date.now());
          diag('导出使用统计（不含内容）');
          return new Response(report, {
            headers: { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store' },
          });
        }
        diag(`导出：主库 ${bundle.items.length} 条 + 遗忘海 ${bundle.forgetfulSea.length} 条`);
        return jsonReply({ ok: true, bundle });
      },
    },
    {
      path: '/api/memory-assist/import',
      methods: ['POST'],
      fetch: async (request) => {
        const body = await bodyOf(request);
        const bundle = body && body.bundle ? body.bundle : body;
        if (!bundle || !Array.isArray(bundle.items)) {
          return jsonReply({ ok: false, error: '导入内容里没有 items（是不是选错了文件？）' }, 400);
        }
        // 导入前先备份 —— 这是硬规矩：能一键还原，才敢动别人的库
        let backup = '';
        try {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          backup = `${DB_FILE}.bak-${stamp}`;
          if (fs.existsSync(DB_FILE)) fs.copyFileSync(DB_FILE, backup);
        } catch (error) {
          return jsonReply({ ok: false, error: `备份失败，已中止导入：${error.message}` }, 500);
        }
        const db = loadDb();
        const sea = loadSea();
        const result = mergeBundle(db, sea, bundle, Date.now());
        try {
          writeDb(db);
          writeSea(sea);
        } catch (error) {
          return jsonReply({ ok: false, error: error.message, backup }, 409);
        }
        diag(`导入：新增 ${result.added} / 更新 ${result.updated} / 跳过 ${result.skipped} / 遗忘海 +${result.seaAdded}（备份 ${backup ? backup.split('\\').pop() : '无'}）`);
        return jsonReply({ ok: true, result, backup, stats: levelStats(db.items) });
      },
    },
    {
      path: '/api/memory-assist/state',
      methods: ['GET'],
      fetch: async () => {
        const db = loadDb();
        const settings = loadSettings();
        const sessions = Object.entries(settings.sessions || {})
          .map(([id, v]) => ({
            id,
            lastSeen: (v && v.lastSeen) || null,
            cwd: (v && v.cwd) || '',
            name: (v && v.name) || '',
            muted: settings.mutedSessions.includes(id),
          }))
          .sort((a, b) => (Date.parse(b.lastSeen) || 0) - (Date.parse(a.lastSeen) || 0));
        return jsonReply({
          ok: true,
          settings,
          stats: levelStats(db.items),
          usage: loadStats(),
          lastInjection: loadLastInjection(),
          items: db.items.concat(loadSea().items.map((it) => ({ ...it, state: STATE_ARCHIVED })))
            .map(viewOf)
            .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)),
          sessions,
          broken: dbBroken,
          brokenCopy: dbBrokenCopy,
          diag: tailOf(DIAG_FILE, 40, 40),
          defaults: DEFAULT_SETTINGS,
        });
      },
    },
    {
      path: '/api/memory-assist/item',
      methods: ['POST'],
      fetch: async (request) => {
        const body = await bodyOf(request);
        const db = loadDb();
        const nowIso = new Date().toISOString();
        const action = String(body.action || '');

        if (action === 'add') {
          const text = String(body.text || '').trim();
          if (text === '') return jsonReply({ ok: false, error: '内容不能为空' }, 400);
          const level = Math.min(4, Math.max(1, Math.floor(Number(body.level) || 1)));
          const starIn = Number(body.star);
          const star = Number.isFinite(starIn) ? Math.min(STAR_MAX, Math.max(STAR_MIN, Math.floor(starIn))) : 5 - level;
          db.items.push({
            id: newId(),
            text: text.slice(0, 500),
            level,
            star,
            // 从设置页手动加的不算溯源（没有原话）
            createdAt: nowIso,
            lastMentionedAt: nowIso,
            lastUpgradedAt: nowIso,
            bounceFrom: null,
            dueAt: null,
          });
          diag(`UI 新增记忆（${level} 级）：${text.slice(0, 20)}`);
        } else if (action === 'update') {
          const it = db.items.find((x) => x.id === body.id);
          if (!it) return jsonReply({ ok: false, error: '找不到这条记忆' }, 404);
          if (body.text !== undefined) it.text = String(body.text).trim().slice(0, 500);
          if (body.star !== undefined) {
            const st = Math.floor(Number(body.star));
            if (Number.isFinite(st)) it.star = Math.min(STAR_MAX, Math.max(STAR_MIN, st));
          }
          if (body.level !== undefined) {
            it.level = Math.min(4, Math.max(1, Math.floor(Number(body.level) || it.level)));
            it.lastUpgradedAt = nowIso;
            it.bounceFrom = null;
          }
          if (body.pinned !== undefined) {
            it.pinned = body.pinned === true;
            if (it.pinned) it.ttlDays = null; // 固定之后就不谈天数了
          }
          if (body.ttlDays !== undefined) {
            const d = Number(body.ttlDays);
            it.ttlDays = Number.isFinite(d) && d > 0 ? Math.min(3650, Math.floor(d)) : null;
            if (it.ttlDays) it.pinned = false;
          }
          if (body.sessions !== undefined) {
            // 空数组 = 全部会话；否则只对列出的会话生效
            const list = Array.isArray(body.sessions) ? body.sessions.filter((x) => typeof x === 'string') : [];
            it.sessions = [...new Set(list)].slice(0, 10);
            diag(`UI 改作用范围 ${it.id} → ${it.sessions.length === 0 ? '全部会话' : it.sessions.map((s) => s.slice(0, 12)).join(',')}`);
          }
          // 临时静音（2026-12-11）：0 = 取消；N = 静音 N 天，到期自动恢复
          if (body.mutedDays !== undefined) {
            const d = Number(body.mutedDays);
            if (!Number.isFinite(d) || d <= 0) {
              delete it.mutedUntil;
              diag(`UI 取消静音 ${it.id}`);
            } else {
              it.mutedUntil = new Date(now + d * DAY).toISOString();
              diag(`UI 静音 ${it.id} ${d} 天（到 ${it.mutedUntil.slice(0, 10)}）`);
            }
          }
          // 改「关于谁」（2026-12-11）：以前只能在写入时定，错了没法修
          if (body.subject !== undefined) {
            const s = String(body.subject || '').trim().slice(0, 60);
            if (s === '') delete it.subject;
            else it.subject = s;
            diag(`UI 改关于谁 ${it.id} → ${s === '' ? '(空)' : s}`);
          }
          diag(`UI 修改记忆 ${it.id} → ${it.level} 级${it.pinned ? '（固定）' : it.ttlDays ? `（${it.ttlDays} 天）` : ''}`);
        } else if (action === 'state') {
          const want = String(body.state || '');
          if (want === 'active') {
            const back = moveBackFromSea(String(body.id || ''));
            if (back) {
              diag(`UI 从遗忘海捞回 ${back.id}：${back.text.slice(0, 20)}`);
              return jsonReply({ ok: true, stats: levelStats(loadDb().items), items: loadDb().items.concat(loadSea().items.map((x) => ({ ...x, state: STATE_ARCHIVED }))).map(viewOf) });
            }
          }
          const it = db.items.find((x) => x.id === body.id);
          if (!it) return jsonReply({ ok: false, error: '找不到这条记忆' }, 404);
          if (want === 'active') {
            it.state = 'active';
            delete it.pendingSince;
            delete it.archivedAt;
            // 确认还有效 → 顺手把计时重置，不然下一轮 tick 又判它过期
            it.lastMentionedAt = nowIso;
            it.lastUpgradedAt = nowIso;
          } else if (want === 'archived') {
            moveToSea(it, Date.now(), '手动归档');
            db.items = db.items.filter((x) => x.id !== it.id);
            writeDb(db);
            diag(`UI 归档 ${it.id} → 遗忘海：${it.text.slice(0, 20)}`);
            return jsonReply({ ok: true, stats: levelStats(db.items), items: db.items.concat(loadSea().items.map((x) => ({ ...x, state: STATE_ARCHIVED }))).map(viewOf) });
          } else if (want === 'pending') {
            it.state = 'pending';
            it.pendingSince = nowIso;
          } else {
            return jsonReply({ ok: false, error: 'state 只能是 active / pending / archived' }, 400);
          }
          diag(`UI 改状态 ${it.id} → ${want}：${it.text.slice(0, 20)}`);
        } else if (action === 'delete') {
          const before = db.items.length;
          db.items = db.items.filter((x) => x.id !== body.id);
          if (db.items.length === before) return jsonReply({ ok: false, error: '找不到这条记忆' }, 404);
          diag(`UI 删除记忆 ${body.id}`);
        } else {
          return jsonReply({ ok: false, error: '未知的 action' }, 400);
        }

        try {
          writeDb(db);
        } catch (error) {
          return jsonReply({ ok: false, error: error.message }, 409);
        }
        return jsonReply({ ok: true, stats: levelStats(db.items), items: db.items.map(viewOf) });
      },
    },
    {
      path: '/api/memory-assist/settings',
      methods: ['POST'],
      fetch: async (request) => {
        const body = await bodyOf(request);
        const next = loadSettings();
        if (body.enabled !== undefined) next.enabled = body.enabled !== false;
        if (body.hitThreshold !== undefined) next.hitThreshold = Number(body.hitThreshold);
        if (body.maxPromote !== undefined) next.maxPromote = Number(body.maxPromote);
        if (body.maxChars !== undefined) next.maxChars = Number(body.maxChars);

        // 会话级开关：{ sessionId, muted }
        if (body.sessionId) {
          const id = String(body.sessionId);
          if (body.name !== undefined) {
            // 自己起的名字，存在我们这边（DSH 那边拿不到标题）
            if (!next.sessions[id]) next.sessions[id] = { lastSeen: new Date().toISOString() };
            next.sessions[id].name = String(body.name).trim().slice(0, 40);
            diag(`UI 给会话 ${id.slice(0, 16)} 命名：${next.sessions[id].name}`);
          }
          if (body.muted !== undefined) {
            const muted = body.muted !== false;
            const set = new Set(next.mutedSessions);
            if (muted) set.add(id);
            else set.delete(id);
            next.mutedSessions = [...set];
            diag(`UI ${muted ? '静音' : '恢复'} 会话 ${id.slice(0, 16)}`);
          }
        }

        writeSettings(next);
        const saved = loadSettings(); // 读一遍拿到规范化后的值
        if (!body.sessionId) diag(`UI 改设置：阈值 ${saved.hitThreshold} 启用 ${saved.enabled}`);
        return jsonReply({ ok: true, settings: saved });
      },
    },
  ];
}
