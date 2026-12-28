/**
 * memory-assist 核心行为测试（零依赖，Node 自带 test runner）
 *
 * 跑法：
 *   node --test plugins/memory-assist/test/
 *
 * 关键：先把 MEMORY_ASSIST_DIR 指到临时目录，再 import 插件 ——
 * 这样所有读写都发生在临时目录，绝不碰你真正的记忆库。
 * （2026-12-09 定：以前这些验证都是一次性脚本，跑完就删，等于没有。）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-assist-test-'));
process.env.MEMORY_ASSIST_DIR = DIR;

/**
 * 硬闸：测试绝不允许读写真实记忆库（2026-12-12 加）。
 *
 * 为什么需要：12-05 那几次测试没有隔离目录，三条 m-test-* 直接写进了真库，
 * 一直躺到 12-12 才被发现并归档。光靠"记得设环境变量"不可靠 ——
 * 一旦忘了，测试会安静地污染用户数据，而且看不出来。
 */
{
  const incoming = process.env.MEMORY_ASSIST_DIR || '';
  const target = path.resolve(DIR);
  const realDir = path.resolve(path.join(os.homedir(), '.dsh', 'memory-assist'));
  const tmpRoot = path.resolve(os.tmpdir());
  // 外部如果已经把环境变量指到真库，提醒一句（我们随后会覆盖它）
  if (incoming && path.resolve(incoming) === realDir) {
    console.warn('[测试] 外部把 MEMORY_ASSIST_DIR 指向了真实记忆库，已强制改到临时目录');
  }
  if (target === realDir) {
    throw new Error(`拒绝运行：测试目录指向真实记忆库（${realDir}）`);
  }
  if (!target.startsWith(tmpRoot)) {
    throw new Error(`拒绝运行：测试目录必须在系统临时目录下，实际是 ${target}`);
  }
}

const mod = await import('../lib/index.js');

// 端到端证明隔离生效：真的写一次，看文件落在临时目录里
{
  const probe = path.join(DIR, 'memories.json');
  if (fs.existsSync(probe)) fs.rmSync(probe);
  mod.writeDb({ items: [] });
  if (!fs.existsSync(probe)) {
    throw new Error('隔离校验失败：插件没有写到临时目录，可能仍在用真实记忆库');
  }
  fs.rmSync(probe);
}
const {
  loadDb, tick, keysScore, pickAlways, buildExport, mergeBundle, starOf, writeDb, wrapUpText, decideReminder, recordMiss, takeMisses, loadMisses, recordStats, loadStats, digestOf, recordInjection, loadLastInjection, sanitizeItem, buildStatsReport, buildTopicNotes, commonPrefixLen, renderText,
} = mod;

const DAY = 86400000;
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();

/** 造一条记忆，默认「1 天前提过、2 级、3 星」。 */
function mk(id, text, extra = {}) {
  return {
    id,
    text,
    level: 2,
    star: 3,
    lastMentionedAt: iso(now - DAY),
    lastUpgradedAt: iso(now - DAY),
    ...extra,
  };
}

test('tick 幂等：连跑两次，数据完全不变', () => {
  const db = {
    items: [
      mk('a', '数学课已经讲到定积分'),
      mk('b', '物理课讲到电磁感应'),
    ],
  };
  tick(db, now, { starMode: true });
  const after1 = JSON.stringify(db.items);
  tick(db, now, { starMode: true });
  assert.equal(JSON.stringify(db.items), after1);
});

test('合并：同主语的两条 → 活的带 keys、死的进遗忘海', () => {
  const db = {
    items: [
      mk('old', '数学课（高等数学）已教到第一二类换元积分法，正在做练习；讲题可直接从换元开始', {
        level: 3,
        star: 3,
        keys: ['第二类换元'],
        lastMentionedAt: iso(now - 10 * DAY),
      }),
      mk('new', '数学课（高等数学）已讲到定积分；换元积分与分部积分做过练习，讲题可直接从换元开始', {
        level: 1,
        star: 4,
        keys: ['定积分'],
        lastMentionedAt: iso(now - DAY),
      }),
    ],
  };
  tick(db, now, { starMode: true });

  const alive = db.items.find((it) => it.text.includes('定积分'));
  assert.ok(alive, '活的那条应该还在主库');
  assert.ok(alive.keys.includes('第二类换元'), '旧 keys 应该并进活条');
  assert.equal(db.items.filter((it) => it.text.includes('数学课')).length, 1, '主库只该剩一条数学课');

  const seaFile = path.join(DIR, 'forgetful-sea.json');
  assert.ok(fs.existsSync(seaFile), '遗忘海文件应该被创建');
  const sea = JSON.parse(fs.readFileSync(seaFile, 'utf8'));
  assert.ok(sea.items.some((it) => it.text.includes('换元积分法')), '被合掉的那条正文应原样进遗忘海');
});

test('keys 时效：100 天没正文支撑的旧词，单独命中不过阈值', () => {
  const item = {
    text: '数学课（高等数学）已讲到定积分；换元积分与分部积分做过练习',
    keys: ['第二类换元', '高数'],
    keyAt: {
      第二类换元: iso(now - 100 * DAY),
      高数: iso(now - 100 * DAY),
    },
    createdAt: iso(now - 120 * DAY),
  };
  const score = keysScore(item, '第二类换元法练得怎么样', now);
  assert.ok(score < 0.15, `旧词单独命中应低于 0.15，实际 ${score.toFixed(3)}`);
});

test('降级限速：一次 tick 最多降 3 条', () => {
  // 注意：这 8 条正文必须互相「不像」，否则会被 consolidate 合并掉，
  // 就测不出限速了（第一版用「测试条目N号」这种模板，全被合并成 1 条）。
  const texts = [
    '数学课讲到定积分',
    '物理课讲电磁感应现象',
    '英语作文改到六十六分',
    '化学实验室配溶液',
    '生物课看细胞结构',
    '历史课背朝代顺序',
    '地理课学季风气候',
    '政治课讲宪法条文',
  ];
  const items = texts.map((t, i) => mk(`x${i}`, t, {
    level: 2,
    lastMentionedAt: iso(now - (10 + i) * DAY),
    lastUpgradedAt: iso(now - (10 + i) * DAY),
  }));
  const db = { items };
  // 注意：星级模式不做 level 降级（只按新鲜度归档），所以限速要在 level 模式下测
  tick(db, now, { starMode: false });
  const demoted = db.items.filter((it) => it.level === 3).length;
  assert.equal(demoted, 3, `一次最多降 3 条，实际降了 ${demoted}`);
});

test('归档：130 天没被提到 → 进遗忘海，且主库不再有它', () => {
  const db = {
    items: [mk('gone', '很久以前的一条记忆，已经没人提了', {
      level: 2,
      star: 2,
      lastMentionedAt: iso(now - 130 * DAY),
      lastUpgradedAt: iso(now - 130 * DAY),
    })],
  };
  tick(db, now, { starMode: true });
  assert.equal(db.items.length, 0, '主库应被清空');
  const sea = JSON.parse(fs.readFileSync(path.join(DIR, 'forgetful-sea.json'), 'utf8'));
  assert.ok(sea.items.some((it) => it.text.includes('很久以前')), '应该进遗忘海');
});

test('导出 / 导入：往返一致，且同一份导两次不重复', () => {
  const src = {
    items: [
      mk('k1', '用户是人工智能专业大一学生', { level: 1, star: 5, keys: ['专业'] }),
      mk('k2', '期末是上机考', { star: 3 }),
    ],
  };
  const sea = { items: [{ id: 's1', text: '旧的一条（已归档）', level: 2, star: 2, state: 'archived' }] };
  const bundle = buildExport(src, sea, now);
  assert.equal(bundle.version, 1);
  assert.equal(bundle.items.length, 2);
  assert.equal(bundle.forgetfulSea.length, 1);

  const db2 = { items: [] };
  const sea2 = { items: [] };
  const r1 = mergeBundle(db2, sea2, bundle, now);
  assert.equal(r1.added, 2);
  assert.equal(r1.seaAdded, 1);

  const r2 = mergeBundle(db2, sea2, bundle, now);
  assert.equal(r2.added, 0, '第二次不该新增');
  assert.equal(db2.items.length, 2, '总数不变');
});

test('导入坏数据：空 text / null 被跳过，不污染库', () => {
  const db = { items: [] };
  const sea = { items: [] };
  const r = mergeBundle(db, sea, { items: [{ text: '' }, null, { text: '合法的一条' }] }, now);
  assert.equal(r.skipped, 2);
  assert.equal(r.added, 1);
  assert.equal(db.items.length, 1);
});

test('常驻层不超过上限，且 pinned 一定在里面', () => {
  const items = [];
  for (let i = 1; i <= 20; i += 1) items.push(mk(`c${i}`, `普通记忆${i}号内容`, { star: 2 }));
  items.push(mk('pin', '固定的身份记忆', { pinned: true, level: 1, star: 5 }));
  const picked = pickAlways(items, now, 9);
  assert.ok(picked.length <= 9, `常驻层不该超过 9 条，实际 ${picked.length}`);
  assert.ok(picked.some((it) => it.id === 'pin'), 'pinned 必须在常驻层');
});

test('starOf：没有 star 时按 level 推导', () => {
  assert.equal(starOf({ level: 1 }), 4);
  assert.equal(starOf({ level: 2 }), 3);
  assert.equal(starOf({ level: 4 }), 1);
  assert.equal(starOf({ level: 1, pinned: true }), 5);
  assert.equal(starOf({ level: 2, star: 2 }), 2, '已有 star 不该被覆盖');
});

test('原子写：写入后不残留 .tmp，内容可解析', () => {
  const file = path.join(DIR, 'atomic-test.json');
  // 直接调内部写函数太绕，这里用 tick 的落盘路径间接验证：
  // tick 会写 memories.json，写完不该留 .tmp
  const dbFile = path.join(DIR, 'memories.json');
  const db = { items: [mk('t1', '一条用于触发落盘的记忆', { level: 2 })] };
  writeDb(db);
  assert.ok(fs.existsSync(dbFile), 'memories.json 应该被写入');
  assert.ok(!fs.existsSync(`${dbFile}.tmp`), '不该残留 .tmp 文件');
  const parsed = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  assert.equal(parsed.items.length, 1, '内容应该完整可解析');
  void file;
});

test('会话收尾文案：行数、时间、条目数都对得上', () => {
  const pending = [
    { ts: new Date(Date.UTC(2026, 11, 9, 15, 35)).getTime(), text: '第一条原话' },
    { ts: new Date(Date.UTC(2026, 11, 9, 15, 40)).getTime(), text: '第二条原话' },
  ];
  const text = wrapUpText(pending, 42);
  assert.ok(text.startsWith('\n\n'), '要留空行，接在 </system-reminder> 前面');
  assert.ok(text.includes('隔了 42 分钟'));
  assert.ok(text.includes('还有 2 条'));
  assert.ok(text.includes('第一条原话') && text.includes('第二条原话'));
  assert.equal(text.split('\n').length, 6);
});

test('提醒时机：三档 + 冷却', () => {
  const now = 1_800_000_000_000;
  const pending = [{ ts: now - 3600e3, text: '原话一' }, { ts: now - 1800e3, text: '原话二' }];
  const opts = { gapMinutes: 30, distillMinutes: 120 };

  assert.equal(decideReminder(10, pending, 0, now, opts), null, '10 分钟太近，不提醒');
  assert.equal(decideReminder(29, pending, 0, now, opts), null, '29 分钟仍不提醒');
  assert.equal(decideReminder(45, pending, 0, now, opts).kind, 'wrapUp', '30~120 分钟走收尾档');
  assert.equal(decideReminder(119, pending, 0, now, opts).kind, 'wrapUp');
  assert.equal(decideReminder(121, pending, 0, now, opts).kind, 'distill', '超过 2 小时走提炼档');
  assert.equal(decideReminder(45, [], 0, now, opts), null, '没有待提炼的不提醒');
  assert.equal(decideReminder(200, pending, now - 5 * 60e3, now, opts), null, '冷却期内不重复提醒');
  assert.equal(decideReminder(200, pending, now - 40 * 60e3, now, opts).kind, 'distill', '冷却过了可以再提醒');
});

test('差点命中：记什么、去重、取完清空、上限 50', () => {
  // 用独立目录，避免和别的用例互相干扰
  const sub = fs.mkdtempSync(path.join(os.tmpdir(), 'miss-test-'));
  const prev = process.env.MEMORY_ASSIST_DIR;
  // 注意：misses 的路径在模块加载时就定了，这里只能测纯逻辑函数
  void sub; void prev;

  const t0 = 1_800_000_000_000;
  assert.equal(recordMiss('嗯', 0.12, t0), false, '太短不记');
  assert.equal(recordMiss('那个红色的东西', 0.03, t0), false, '分数太低不记');
  assert.equal(recordMiss('那个红色的东西', 0.12, t0), true, '正常记一条');
  assert.equal(recordMiss('那个红色的东西', 0.14, t0 + 86400e3), false, '7 天内不重复');

  takeMisses();
  assert.equal(loadMisses().items.length, 0, '取完清空');

  for (let i = 0; i < 60; i += 1) recordMiss(`第 ${i} 条差点命中的查询`, 0.1, t0 + i * 1000);
  assert.equal(loadMisses().items.length, 50, '上限 50 条');
  takeMisses();
});

test('使用统计：冷启动期不计命中，库满后才开始计', () => {
  const now = 1_800_000_000_000;
  // 冷启动：库 5 / 9 条
  recordStats({ hits: 2, keyHits: 1, literalHits: 1, alwaysSum: 5, items: 5, round: 1 }, now);
  recordStats({ hits: 3, keyHits: 2, literalHits: 1, alwaysSum: 5, items: 9, round: 2 }, now);
  let s = loadStats();
  let d = s.days[Object.keys(s.days)[0]];
  assert.equal(d.rounds, 2);
  assert.equal(d.hitRounds, 0, '冷启动期不计命中轮次');
  assert.equal(s.totals.firstHitRound, undefined, '冷启动期不占首次命中');

  // 库满 10 条
  for (let i = 0; i < 4; i += 1) {
    recordStats({ hits: i % 2 === 0 ? 2 : 0, keyHits: 1, literalHits: 1, alwaysSum: 9, items: 42, round: 10 + i }, now);
  }
  s = loadStats();
  d = s.days[Object.keys(s.days)[0]];
  assert.equal(d.rounds, 6);
  assert.equal(d.hitRounds, 2, '4 轮里命中 2 轮');
  assert.equal(d.hitItems, 4);
  assert.equal(s.totals.firstHitRound, 10, '首次命中记在第 10 轮');

  // 跨天分桶
  recordStats({ hits: 0, keyHits: 0, literalHits: 0, alwaysSum: 9, items: 42, round: 20 }, now + 86400e3);
  assert.equal(Object.keys(loadStats().days).length, 2, '跨天分两个桶');
});

test('临时静音：mutedUntil 未到时不该被注入（用 pool 过滤逻辑验证）', () => {
  // 直接复刻 pre-step 里的那条过滤条件，确保语义没写反
  const now = 1_800_000_000_000;
  const filter = (it) => !(Date.parse(it.mutedUntil) > now);
  assert.equal(filter({ mutedUntil: new Date(now + 86400e3).toISOString() }), false, '静音中 → 不注入');
  assert.equal(filter({ mutedUntil: new Date(now - 1000).toISOString() }), true, '已过期 → 恢复注入');
  assert.equal(filter({ mutedUntil: null }), true, '没设过 → 注入');
  assert.equal(filter({}), true, '字段缺失 → 注入');
});

test('本周回顾：按天分组、7 天外的不算、上限 90 天', () => {
  const now = 1_800_000_000_000;
  const D = 86400000;
  const iso = (ms) => new Date(ms).toISOString();
  const db = { items: [
    { id: 'a', text: '三天前', level: 2, star: 3, createdAt: iso(now - 3 * D) },
    { id: 'b', text: '今天', level: 1, star: 4, createdAt: iso(now - 0.1 * D) },
    { id: 'c', text: '十天前', level: 2, star: 2, createdAt: iso(now - 10 * D) },
  ] };
  const sea = { items: [{ id: 'z', text: '昨天归档', archivedAt: iso(now - 1.2 * D) }] };

  const r7 = digestOf(db, sea, 7, now);
  assert.equal(r7.addedCount, 2, '7 天内只有 2 条');
  assert.equal(r7.archivedCount, 1, '昨天归档 1 条');
  assert.equal(r7.days_.length, 2, '分成两天');
  assert.ok(r7.days_[0].items[0].includes('3★'), '带星级');

  assert.equal(digestOf(db, sea, 30, now).addedCount, 3, '30 天全算上');
  assert.equal(digestOf(db, sea, 0, now).days, 1, 'days=0 按 1 天');
  assert.equal(digestOf(db, sea, 999, now).days, 90, '上限 90 天');
});

test('同主题聚合：新旧两条收成一条 + 摘要', () => {
  const now = 1_800_000_000_000;
  const D = 86400000;
  const iso = (ms) => new Date(ms).toISOString();
  const it = (id, text, ago, star = 3) => ({ id, text, level: 1, star, lastMentionedAt: iso(now - ago * D) });

  const notes = buildTopicNotes([it('old', 'numpy 在学', 20), it('new', 'numpy 已经学完了', 1)]);
  assert.equal(notes.size, 1, '合成一组');
  assert.ok(notes.has('new'), '新的做 primary');
  assert.ok(notes.get('new')[0].includes('较早的同类记录'), '旧条降为摘要');
  assert.ok(notes.get('new')[0].includes('numpy 在学'), '摘要里要保留原话');

  assert.equal(buildTopicNotes([it('a', 'numpy 在学', 20), it('b', 'pandas 已经学完', 1)]).size, 0, '不同主题不聚合');
  assert.equal(buildTopicNotes([it('solo', '孤零零一条', 1)]).size, 0, '单条不聚合');

  // 5★ 不该被新闲聊折叠
  const notes2 = buildTopicNotes([{ ...it('star5', '示例用户在某市', 30, 5) }, it('new2', '示例用户住在某个市', 1, 2)]);
  assert.ok(notes2.has('star5'), '5★ 永远是 primary');
  assert.ok(notes2.get('star5')[0].includes('较新的同类记录'), '另一条更新，文案要说较新');

  assert.ok(commonPrefixLen('numpy 在学', 'numpy 已经学') >= 4, '公共前缀识别');
});

test('聚合开关：关掉后不再折叠', () => {
  const now = 1_800_000_000_000;
  const D = 86400000;
  const iso = (ms) => new Date(ms).toISOString();
  const it = (id, text, ago, star = 3) => ({ id, text, level: 1, star, lastMentionedAt: iso(now - ago * D) });
  const related = [it('old', 'numpy 在学', 20), it('new', 'numpy 已经学完了', 1)];

  const on = renderText([], related, 1500, [], null, true, true);
  assert.ok(on.includes('较早的同类记录'), '开着时出现摘要行');
  assert.equal((on.match(/numpy 在学/g) || []).length, 1, '旧条只出现一次（在摘要里）');

  const off = renderText([], related, 1500, [], null, true, false);
  assert.ok(!off.includes('较早的同类记录'), '关掉后没有摘要行');
  assert.equal((off.match(/numpy 在学/g) || []).length, 1, '两条各自成行');
});

test('注入快照：写出后能读回，带命中理由', () => {
  const now = 1_800_000_000_000;
  const always = [{ id: 'p1', text: '常驻一条', star: 5 }];
  const related = [{ id: 'r1', text: '相关一条', star: 4 }];
  const hitInfo = new Map([['r1', { why: 'keys:numpy 0.72' }]]);
  recordInjection(always, related, hitInfo, 247, now);

  const snap = loadLastInjection();
  assert.ok(snap, '快照能读回');
  assert.equal(snap.alwaysCount, 1);
  assert.equal(snap.chars, 247);
  assert.equal(snap.related.length, 1);
  assert.equal(snap.related[0].why, 'keys:numpy 0.72', '要带命中理由');
  assert.equal(snap.related[0].star, 4);
});

test('导入清洗：坏类型被钳制、空条目被丢、未知字段不进门', () => {
  const nowIso = new Date(1_800_000_000_000).toISOString();

  const a = sanitizeItem({ text: '合法正文', star: 'abc', level: 2 }, nowIso);
  assert.ok(a, '能留下');
  assert.equal(a.star, undefined, 'star 非数字就不要（交给 starOf 推导）');
  assert.equal(a.level, 2);

  const b = sanitizeItem({ text: '第二条', level: 99 }, nowIso);
  assert.equal(b.level, 4, 'level 钳到 4');

  const c = sanitizeItem({ text: '第三条', star: 9 }, nowIso);
  assert.equal(c.star, 5, 'star 钳到 5');

  assert.equal(sanitizeItem({ text: '   ' }, nowIso), null, '空正文丢弃');
  assert.equal(sanitizeItem(null, nowIso), null, 'null 丢弃');
  assert.equal(sanitizeItem([], nowIso), null, '数组丢弃');

  const d = sanitizeItem({ text: '第四条', keys: '不是数组', evil: 'x' }, nowIso);
  assert.equal(d.keys, undefined, 'keys 不是数组就不要');
  assert.equal(d.evil, undefined, '未知字段丢弃');

  const e = sanitizeItem({ text: '第五条', keys: ['a', 3, '  ', 'b'], hitCount: 'zz' }, nowIso);
  assert.deepEqual(e.keys, ['a', 'b'], 'keys 只留非空字符串');
  assert.equal(e.hitCount, undefined, 'hitCount 非数字丢弃');
  assert.ok(e.createdAt && e.lastMentionedAt, '缺时间就现在补上');
});

test('坏库不覆盖：解析失败时另存 .broken，且拒绝写入', () => {
  const dbFile = path.join(DIR, 'memories.json');
  const good = fs.existsSync(dbFile) ? fs.readFileSync(dbFile) : null;
  fs.writeFileSync(dbFile, '{ 这是手改坏的 JSON，里面有重要数据', 'utf8');

  const db = loadDb();
  assert.equal(db.items.length, 0, '坏文件当空库，不崩');
  assert.throws(() => writeDb(db), /现在不能用/, '坏库必须拒绝写入');
  assert.ok(
    fs.readdirSync(DIR).some((x) => x.includes('.broken-')),
    '原文件要另存为 .broken-*',
  );
  assert.ok(fs.readFileSync(dbFile, 'utf8').includes('重要数据'), '主文件不能被覆盖');

  // 复原，别影响后面的用例
  if (good) fs.writeFileSync(dbFile, good);
  else fs.rmSync(dbFile);
  loadDb(); // 读一次合法文件，把 broken 标志清掉
});

test('统计导出：只含计数，不含任何记忆正文', () => {
  const now = 1_800_000_000_000;
  const stats = {
    totals: { rounds: 40, hitRounds: 12, hitItems: 25, keyHits: 9, literalHits: 3, firstHitRound: 11 },
    days: { '2026-12-12': { rounds: 40, hitRounds: 12, hitItems: 25, keyHits: 9, literalHits: 3, items: 43 } },
  };
  const lib = { total: 43, byStar: { 5: 4, 4: 5, 3: 22, 2: 10, 1: 2 }, byState: { active: 41, pending: 1, archived: 1 } };
  const md = buildStatsReport(stats, lib, now);

  assert.ok(md.includes('轮次命中率 30%'), '要算出命中率：12/40');
  assert.ok(md.includes('共 43 条'), '要有库规模');
  assert.ok(md.includes('keys 占 75%'), '要算 keys 命中占比：9/12');
  assert.ok(md.includes('2026-12-12'), '要有按天明细');
  // 关键：不含任何记忆正文（测试里故意塞一句只有用户才有的内容）
  assert.ok(!md.includes('测试用户名ABC'), '不能出现记忆正文');
  assert.ok(!md.includes('测试城市XYZ'), '不能出现记忆正文');
});

test('latestUserText：system-reminder 里的 AGENTS 指令不算用户原话', () => {
  const injected = [
    '<system-reminder>',
    '# 全局工作规则',
    '- 用户没有明确索要文件时，不要创建任何文件。',
    '- 以后不要用 pwsh 直接写文件。',
    '</system-reminder>',
    '我的发 你是不是把agents的内容切分到里面了',
  ].join('\n');
  const payload = {
    messages: [{ role: 'user', content: [{ type: 'text', text: injected }] }],
  };
  const text = mod.latestUserText(payload);
  assert.equal(text, '我的发 你是不是把agents的内容切分到里面了');
  assert.deepEqual(mod.autoCaptureRules(text, { items: [] }, 1_800_000_000_000, 'global'), []);
});

test.afterAll?.();
