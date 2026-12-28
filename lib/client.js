/**
 * memory-assist · Client 半边 —— 设置页里的「记忆」一节。
 *
 * 三条约束（抄 dsh-memory-board 的作业，都是它踩过的）：
 *   ① 只依赖 react，不 import 任何 Harness Client 包；
 *   ② 渲染一律软失败：拿不到数据就显示错误行，绝不让整块白掉；
 *   ③ 写操作只把用户的原话送过去，不替谁生成内容。
 */

window.__ModuleLoader__.load({
  id: 'memory-assist',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useState } = React;

    const API = '/api/memory-assist';
    const ACCENT = '#1F4E79';
    const LEVEL_HINT = ['', '常驻：每轮都注入', '命中关键词才注入', '更冷：命中才注入', '最低：14 天没升级就删'];
    // 星级提示：星级 = 有多重要（不随时间变），新鲜度另外算
    const STAR_HINT = ['', '可丢：几乎用不上', '次要：偶尔参考', '普通：有用', '重要：经常用', '核心：永远先看'];

    const S = {
      wrap: { padding: '4px 2px 24px', fontSize: '13px', lineHeight: 1.7 },
      bar: { display: 'flex', alignItems: 'center', gap: '14px', flexWrap: 'wrap', marginBottom: '14px' },
      stat: { display: 'inline-flex', alignItems: 'center', gap: '6px' },
      num: { fontWeight: 700, fontVariantNumeric: 'tabular-nums' },
      dot: (color) => ({ width: '8px', height: '8px', borderRadius: '50%', background: color, display: 'inline-block' }),
      btn: { cursor: 'pointer', padding: '3px 10px', borderRadius: '6px', border: '1px solid rgba(127,127,127,.35)', background: 'transparent', color: 'inherit', fontSize: '12px' },
      btnOn: { cursor: 'pointer', padding: '3px 10px', borderRadius: '6px', border: '1px solid ' + ACCENT, background: 'transparent', color: ACCENT, fontSize: '12px' },
      // 用 flex + 允许换行：控件一多，grid 的 1fr 会被压到 min-content（中文被挤成一列字）
      row: { display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'center', padding: '9px 0', borderBottom: '1px solid rgba(127,127,127,.18)' },
      badge: (lv) => ({
        display: 'inline-block', minWidth: '18px', textAlign: 'center', padding: '0 6px', borderRadius: '8px',
        fontSize: '11px', fontWeight: 600, lineHeight: '17px', marginRight: '8px',
        color: lv === 1 ? '#fff' : 'inherit',
        background: lv === 1 ? ACCENT : 'rgba(127,127,127,.18)',
      }),
      muted: { opacity: 0.6 },
      err: { color: '#c0392b' },
      input: { width: '100%', boxSizing: 'border-box', padding: '6px 8px', borderRadius: '6px', border: '1px solid rgba(127,127,127,.35)', background: 'transparent', color: 'inherit', font: 'inherit' },
      card: { border: '1px solid rgba(127,127,127,.25)', borderRadius: '10px', padding: '14px 16px', marginBottom: '14px' },
      h: { fontSize: '13px', fontWeight: 700, margin: '0 0 8px' },
    };

    function post(path, body) {
      return fetch(API + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }).then((r) => r.json());
    }

    /** 导出并触发浏览器下载。format = 'json' | 'md'。 */
    function downloadExport(format) {
      const isMd = format === 'md' || format === 'stats';
      const url = API + '/export' + (format === 'json' ? '' : `?format=${format}`);
      return fetch(url)
        .then((r) => (isMd ? r.text() : r.json()))
        .then((data) => {
          const text = isMd ? String(data) : JSON.stringify(data.bundle || data, null, 2);
          const blob = new Blob([text], { type: isMd ? 'text/markdown;charset=utf-8' : 'application/json;charset=utf-8' });
          const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = (format === 'stats' ? 'usage-' : 'memory-assist-') + stamp + (isMd ? '.md' : '.json');
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          setTimeout(() => URL.revokeObjectURL(a.href), 2000);
          return { ok: true };
        });
    }

    /** 把 ISO 时间说成"几分钟前"。拿不到就显示 ——。 */
    function ago(iso) {
      const t = Date.parse(iso);
      if (!t) return '—';
      const mins = Math.round((Date.now() - t) / 60000);
      if (mins < 1) return '刚刚';
      if (mins < 60) return mins + ' 分钟前';
      const hours = Math.round(mins / 60);
      if (hours < 24) return hours + ' 小时前';
      return Math.round(hours / 24) + ' 天前';
    }

    function Panel() {
      const [data, setData] = useState(null);
      const [error, setError] = useState('');
      const [busy, setBusy] = useState(false);
      const [draft, setDraft] = useState('');
      const [importMsg, setImportMsg] = useState('');
      const [draftStar, setDraftStar] = useState(3);
      const [sort, setSort] = useState('desc'); // 按添加时间：desc = 最新在前
      const [search, setSearch] = useState(''); // 搜索：内容 / keys / 关于谁
      const [showWeek, setShowWeek] = useState(false); // 本周回顾默认折叠
      const [traceId, setTraceId] = useState(''); // 展开「来源」的条目
      const [showTimeline, setShowTimeline] = useState(false); // 时间线默认折叠
      const [editSubjectId, setEditSubjectId] = useState(''); // 正在改「关于谁」的条目
      const [editSubject, setEditSubject] = useState('');
      const [showArchived, setShowArchived] = useState(false); // 已归档区默认折叠
      const [editId, setEditId] = useState('');
      const [editName, setEditName] = useState('');
      const [editTextId, setEditTextId] = useState('');
      const [editText, setEditText] = useState('');
      const [showId, setShowId] = useState(() => {
        try { return globalThis.localStorage.getItem('memory-assist.showId') === '1'; } catch { return false; }
      });

      const load = useCallback(() => {
        fetch(API + '/state')
          .then((r) => r.json())
          .then((d) => {
            if (!d || !d.ok) throw new Error((d && d.error) || '取不到数据');
            setData(d);
            setError('');
          })
          .catch((e) => setError(String(e && e.message ? e.message : e)));
      }, []);

      useEffect(() => {
        load();
        // 面板开着的时候每 10 秒拉一次：别的窗口聊完，这里能自己看到
        const timer = setInterval(load, 10000);
        return () => clearInterval(timer);
      }, [load]);

      const act = (fn) => {
        setBusy(true);
        return fn()
          .then((d) => {
            if (d && d.ok === false) throw new Error(d.error || '操作失败');
            load();
          })
          .catch((e) => setError(String(e && e.message ? e.message : e)))
          .finally(() => setBusy(false));
      };

      const displayName = (s) => s.name || (s.cwd ? s.cwd.split(/[\\/]/).filter(Boolean).pop() : '') || '未命名窗口';
      const saveName = (id) => act(() => post('/settings', { sessionId: id, name: editName })).then(() => setEditId(null));
      const saveText = (id) => act(() => post('/item', { action: 'update', id, text: editText })).then(() => setEditTextId(''));

      if (error && !data) return h('div', { style: S.wrap }, h('div', { style: S.err }, '读不到记忆库：' + error));

      if (!data) return h('div', { style: S.wrap }, h('span', { style: S.muted }, '读取中…'));

      const { stats, settings, items, diag, usage, lastInjection } = data;
      const sessions = Array.isArray(data.sessions) ? data.sessions : [];
      const byLevel = stats.byLevel || {};

      const archivedItems = items.filter((it) => it.state === 'archived');
      const activeItems = items.filter((it) => it.state !== 'archived');
      const sortedItems = [...activeItems].sort((a, b) => {
        if (sort === 'star') return (b.star || 1) - (a.star || 1) || (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0);
        const d = (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0);
        return sort === 'asc' ? d : -d;
      });

      const sourceName = (sid) => {
        if (!sid) return '';
        const s = sessions.find((x) => x.id === sid);
        return s ? displayName(s) : '';
      };

      // 时间线（2026-12-12）：按加入时间排，并把"合并进它的旧条"挂在下面。
      // 数据全在 /state 里：active 条有 createdAt，遗忘海条有 mergedInto + archivedAt。
      const mergedChildren = new Map();
      for (const it of items) {
        if (it.state !== 'archived' || !it.mergedInto) continue;
        if (!mergedChildren.has(it.mergedInto)) mergedChildren.set(it.mergedInto, []);
        mergedChildren.get(it.mergedInto).push(it);
      }
      for (const list of mergedChildren.values()) {
        list.sort((a, b) => (Date.parse(b.archivedAt) || 0) - (Date.parse(a.archivedAt) || 0));
      }
      const timeline = items
        .filter((it) => it.state !== 'archived')
        .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)); // 最新在前

      // 本周回顾（2026-12-11）：按 createdAt 分组，纯前端算，不额外请求
      const weekSince = Date.now() - 7 * 86400000;
      const weekItems = items
        .filter((it) => (Date.parse(it.createdAt) || 0) >= weekSince)
        .sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0));
      const weekByDay = [];
      {
        const map = new Map();
        for (const it of weekItems) {
          const d = new Date(Date.parse(it.createdAt) || Date.now());
          const key = `${d.getMonth() + 1}月${d.getDate()}日`;
          if (!map.has(key)) map.set(key, []);
          map.get(key).push(it);
        }
        for (const [date, list] of map) weekByDay.push({ date, list });
      }

      // 搜索（2026-12-11）：在内容 / keys / 关于谁 里找子串，忽略大小写与空格
      const q = String(search || '').replace(/\s+/g, '').toLowerCase();
      const matchedItems = q === ''
        ? sortedItems
        : sortedItems.filter((it) => {
          const hay = [
            it.text || '',
            Array.isArray(it.keys) ? it.keys.join(' ') : '',
            it.subject || '',
          ].join(' ').replace(/\s+/g, '').toLowerCase();
          return hay.includes(q);
        });

      return h(
        'div',
        { style: S.wrap },

        // ── 顶部统计
        h(
          'div',
          { style: S.bar },
          h('span', null, h('span', { style: S.num }, stats.total), ' 条记忆'),
          // 星级分布（星级模式下的主视图）；没有 star 数据时退回显示 level
          (stats.byStar && (stats.byStar[1] + stats.byStar[2] + stats.byStar[3] + stats.byStar[4] + stats.byStar[5]) > 0)
            ? [5, 4, 3, 2, 1].map((s) => h('span', { key: 'st' + s, style: S.stat },
              h('span', { style: { ...S.dot('#d8dee6'), opacity: 0.35 + s * 0.13 } }),
              s + '★ ', h('span', { style: S.num }, (stats.byStar && stats.byStar[s]) || 0)))
            : [
              h('span', { key: 'l1', style: S.stat }, h('span', { style: S.dot(ACCENT) }), '一级 ', h('span', { style: S.num }, byLevel[1] || 0)),
              h('span', { key: 'l2', style: S.stat }, h('span', { style: S.dot('#7BA7CC') }), '二级 ', h('span', { style: S.num }, byLevel[2] || 0)),
              h('span', { key: 'l3', style: S.stat }, h('span', { style: S.dot('#b9c6d4') }), '三级 ', h('span', { style: S.num }, byLevel[3] || 0)),
              h('span', { key: 'l4', style: S.stat }, h('span', { style: S.dot('#d8dee6') }), '四级 ', h('span', { style: S.num }, byLevel[4] || 0)),
            ],
          // 生命周期状态：待复核/已归档 平时是 0，不要占地方；有才显示
          (stats.byState && stats.byState.pending > 0)
            ? h('span', { style: { ...S.stat, color: '#b8860b', fontWeight: '600' } }, '待复核 ', h('span', { style: S.num }, stats.byState.pending))
            : null,
          (stats.byState && stats.byState.archived > 0)
            ? h('span', { style: S.stat }, '已归档 ', h('span', { style: S.num }, stats.byState.archived))
            : null,
          // 使用统计（2026-12-11）：只显示计数，不显示任何内容
          (() => {
            const u = usage;
            const t = u && u.totals;
            if (!t || !t.rounds) return null;
            const rate = t.hitRounds ? Math.round((t.hitRounds / t.rounds) * 100) : 0;
            const keyRatio = (t.keyHits || 0) + (t.literalHits || 0) > 0
              ? Math.round(((t.keyHits || 0) / ((t.keyHits || 0) + (t.literalHits || 0))) * 100)
              : 0;
            return h('span', {
              style: S.stat,
              title: `注入 ${t.rounds} 轮，命中 ${t.hitRounds || 0} 轮；keys 命中占 ${keyRatio}%（库 <${(u.coldStartItems || 10)} 条的轮次不计）`,
            }, '命中率 ', h('span', { style: S.num }, rate + '%'),
            h('span', { style: { ...S.muted, fontSize: '10px' } }, `（${t.hitRounds || 0}/${t.rounds}）`));
          })(),
          h('span', { style: { flex: 1 } }),
          h('button', { style: S.btn, onClick: load, disabled: busy }, '刷新'),
        ),

        error ? h('div', { style: S.err, 'margin-bottom': '10px' }, error) : null,

        data.broken
          ? h(
              'div',
              { style: { ...S.card, borderColor: '#c0392b' } },
              h('div', { style: { color: '#c0392b', fontWeight: 700, marginBottom: '4px' } }, '记忆库文件读不了，已停止写入'),
              h('div', { style: { fontSize: '12px' } }, '原文件已另存为：', h('code', null, data.brokenCopy || '(复制失败)')),
              h('div', { style: { ...S.muted, fontSize: '12px', marginTop: '4px' } },
                '修好（或删掉）memories.json 之后重启 DSH 才会恢复写入；在那之前任何新增 / 删除都会被拒绝。'),
            )
          : null,

        // ── 设置
        h(
          'div',
          { style: S.card },
          h('div', { style: S.h }, '注入设置'),
          h(
            'div',
            { style: { display: 'flex', gap: '22px', flexWrap: 'wrap', alignItems: 'center' } },
            h(
              'label',
              { style: { display: 'inline-flex', gap: '8px', alignItems: 'center', cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: settings.enabled !== false,
                onChange: (e) => act(() => post('/settings', { enabled: e.target.checked })),
              }),
              '启用注入',
            ),
            h(
              'label',
              { style: { display: 'inline-flex', gap: '8px', alignItems: 'center' } },
              '命中阈值',
              h('input', {
                type: 'range', min: 0.05, max: 0.9, step: 0.05,
                value: settings.hitThreshold,
                style: { width: '130px' },
                onChange: (e) => {
                  const v = Number(e.target.value);
                  setData({ ...data, settings: { ...settings, hitThreshold: v } });
                },
                onMouseUp: (e) => act(() => post('/settings', { hitThreshold: Number(e.target.value) })),
                onTouchEnd: (e) => act(() => post('/settings', { hitThreshold: Number(e.target.value) })),
              }),
              h('span', { style: S.num }, Number(settings.hitThreshold).toFixed(2)),
            ),
            h('span', { style: S.muted }, '越低越容易命中，也越容易误伤'),
          ),
        ),

        // ── 会话开关
        h(
          'div',
          { style: S.card },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '10px' } },
            h('div', { style: S.h }, '会话开关'),
            h('span', { style: { flex: 1 } }),
            h(
              'label',
              { style: { display: 'inline-flex', gap: '6px', alignItems: 'center', cursor: 'pointer', fontSize: '11px', opacity: 0.75 } },
              h('input', {
                type: 'checkbox',
                checked: showId,
                onChange: (e) => {
                  const v = e.target.checked;
                  setShowId(v);
                  try { globalThis.localStorage.setItem('memory-assist.showId', v ? '1' : ''); } catch { /* 存不了就只影响这一次 */ }
                },
              }),
              '显示 id',
            ),
          ),
          h('div', { style: { ...S.muted, fontSize: '12px', marginBottom: '6px' } },
            '关掉某个窗口，那个窗口就不再读记忆；别的窗口不受影响。最近活跃的排在最上面。'),
          sessions.length === 0
            ? h('div', { style: S.muted }, '还没记录到会话 —— 在任意窗口发一条消息就会出现。')
            : sessions.slice(0, 8).map((s) =>
                h(
                  'div',
                  { key: s.id, style: S.row },
                  h(
                    'div',
                    { style: { minWidth: 0, flex: '1 1 340px' } },
                    editId === s.id
                      ? h(
                          'span',
                          { style: { display: 'inline-flex', gap: '6px', alignItems: 'center' } },
                          h('input', {
                            value: editName,
                            autoFocus: true,
                            onChange: (e) => setEditName(e.target.value),
                            onKeyDown: (e) => {
                              if (e.key === 'Enter') saveName(s.id);
                              if (e.key === 'Escape') setEditId('');
                            },
                            style: { ...S.input, width: '140px', fontSize: '12px' },
                          }),
                          h('button', { style: S.btnOn, disabled: busy, onClick: () => saveName(s.id) }, '存'),
                          h('button', { style: S.btn, onClick: () => setEditId('') }, '取消'),
                        )
                      : h(
                          'span',
                          {
                            style: { fontSize: '12px', cursor: 'pointer', borderBottom: '1px dashed rgba(127,127,127,.45)' },
                            title: '点击改名',
                            onClick: () => {
                              setEditId(s.id);
                              setEditName(displayName(s));
                            },
                          },
                          displayName(s),
                        ),
                    // 自己起了名字就不再显示 id 尾号（那是拿来区分同名窗口的）；
                    // 除非上面勾了「显示 id」，那就一直显示
                    showId || !s.name
                      ? h('span', { style: { ...S.muted, marginLeft: '8px', fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '11px' } },
                          s.id.replace(/^session-/, '').slice(0, 8))
                      : null,
                    s.muted ? h('span', { style: { ...S.muted, marginLeft: '8px', fontSize: '11px' } }, '已静音') : null,
                    h('div', { style: { ...S.muted, fontSize: '11px' } }, '最后活跃 ' + ago(s.lastSeen)),
                  ),
                  h(
                    'label',
                    { style: { display: 'inline-flex', gap: '6px', alignItems: 'center', cursor: 'pointer', fontSize: '12px' } },
                    h('input', {
                      type: 'checkbox',
                      checked: !s.muted,
                      disabled: busy,
                      onChange: (e) => act(() => post('/settings', { sessionId: s.id, muted: !e.target.checked })),
                    }),
                    '注入',
                  ),
                ),
              ),
        ),

        // ── 导出 / 导入（2026-12-09）
        h(
          'div',
          { style: S.card },
          h('div', { style: S.h }, '导出 / 导入'),
          h('div', { style: { ...S.muted, fontSize: '11px', marginBottom: '8px' } },
            '导出会打包主库 + 遗忘海（不含"最近说过的话"）；导入前会自动备份，同一份文件导两次不会重复。'),
          h(
            'div',
            { style: { display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' } },
            h('button', {
              style: S.btnOn,
              disabled: busy,
              onClick: () => act(() => downloadExport('json')),
            }, '导出 JSON'),
            h('button', {
              style: S.btn,
              disabled: busy,
              onClick: () => act(() => downloadExport('md')),
            }, '导出 Markdown'),
            h('button', {
              style: S.btn,
              title: '只导出计数（不含任何记忆内容），方便回传使用情况',
              disabled: busy,
              onClick: () => act(() => downloadExport('stats')),
            }, '导出统计'),
            h('label', {
              style: { ...S.btn, display: 'inline-block', cursor: busy ? 'default' : 'pointer' },
            },
            '选择文件导入',
            h('input', {
              type: 'file',
              accept: '.json,application/json',
              style: { display: 'none' },
              disabled: busy,
              onChange: (e) => {
                const file = e.target.files && e.target.files[0];
                e.target.value = '';
                if (!file) return;
                const reader = new FileReader();
                reader.onload = async () => {
                  let bundle = null;
                  try {
                    bundle = JSON.parse(String(reader.result || '{}'));
                  } catch (err) {
                    setImportMsg('这个文件不是合法 JSON：' + err.message);
                    return;
                  }
                  // 不走 act()：它会把返回值吞掉，这里要拿 result 显示统计
                  setBusy(true);
                  setImportMsg('导入中…');
                  try {
                    const res = await post('/import', { bundle });
                    if (res && res.ok) {
                      const r = res.result || {};
                      setImportMsg(`导入完成：新增 ${r.added} / 更新 ${r.updated} / 跳过 ${r.skipped} / 遗忘海 +${r.seaAdded}`);
                      load();
                    } else {
                      setImportMsg('导入失败：' + ((res && res.error) || '未知错误'));
                    }
                  } catch (err) {
                    setImportMsg('导入失败：' + (err && err.message ? err.message : err));
                  } finally {
                    setBusy(false);
                  }
                };
                reader.readAsText(file, 'utf-8');
              },
            })),
          ),
          importMsg ? h('div', { style: { ...S.muted, fontSize: '11px', marginTop: '8px' } }, importMsg) : null,
        ),

        // ── 新增
        h(
          'div',
          { style: S.card },
          h('div', { style: S.h }, '新增一条'),
          h('textarea', {
            value: draft,
            onChange: (e) => setDraft(e.target.value),
            placeholder: '写一句想让它记住的话，越短越容易被关键词命中',
            rows: 2,
            style: { ...S.input, resize: 'vertical' },
          }),
          h(
            'div',
            { style: { display: 'flex', gap: '10px', alignItems: 'center', marginTop: '8px' } },
            h(
              'select',
              {
                value: draftStar,
                onChange: (e) => setDraftStar(Number(e.target.value)),
                style: { ...S.input, width: 'auto' },
              },
              [5, 4, 3, 2, 1].map((s) => h('option', { key: s, value: s }, '★'.repeat(s) + '☆'.repeat(5 - s) + ' · ' + STAR_HINT[s])),
            ),
            h(
              'button',
              {
                style: S.btnOn,
                disabled: busy || draft.trim() === '',
                onClick: () =>
                  act(() => post('/item', { action: 'add', text: draft, star: draftStar })).then(() => setDraft('')),
              },
              '添加',
            ),
          ),
        ),

        // ── 时间线（默认折叠）
        h(
          'div',
          { style: S.card },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '10px' } },
            h('div', { style: { ...S.h, margin: 0 } }, '时间线'),
            h('span', { style: { ...S.muted, fontSize: '11px' } },
              `${timeline.length} 条 · 含 ${[...mergedChildren.values()].reduce((n, a) => n + a.length, 0)} 条被合并的旧记录`),
            h('span', { style: { flex: 1 } }),
            h('button', { style: S.btn, onClick: () => setShowTimeline(!showTimeline) }, showTimeline ? '收起' : '展开'),
          ),
          !showTimeline
            ? null
            : h(
              'div',
              { style: { maxHeight: '45vh', overflowY: 'auto', marginTop: '8px', paddingRight: '4px' } },
              timeline.map((it) => {
                const kids = mergedChildren.get(it.id) || [];
                const d = it.createdAt ? new Date(it.createdAt) : null;
                const day = d ? `${d.getMonth() + 1}月${d.getDate()}日` : '（无日期）';
                const hm = d ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : '';
                return h(
                  'div',
                  { key: 'tl' + it.id, style: { marginBottom: '10px' } },
                  h(
                    'div',
                    { style: { display: 'flex', gap: '8px', alignItems: 'flex-start' } },
                    h('span', { style: { ...S.muted, fontSize: '11px', width: '84px', flex: '0 0 auto' } }, `${day} ${hm}`),
                    h('span', { style: S.badge(6 - (it.star || 1)), flex: '0 0 auto' }, (it.star || 1) + '★'),
                    h('span', { style: { fontSize: '12px', minWidth: 0 } }, it.text),
                  ),
                  kids.map((k) => {
                    const kd = k.archivedAt ? new Date(k.archivedAt) : null;
                    const kday = kd ? `${kd.getMonth() + 1}月${kd.getDate()}日` : '';
                    return h(
                      'div',
                      { key: 'tlk' + k.id, style: { ...S.muted, fontSize: '11px', margin: '2px 0 0 92px' } },
                      `└ ${kday} 合并进来：「${String(k.text).slice(0, 40)}」`,
                    );
                  }),
                );
              }),
            ),
        ),

        // ── 上一次注入（现场回放）
        lastInjection && lastInjection.at
          ? h(
            'div',
            { style: S.card },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
              h('div', { style: { ...S.h, margin: 0 } }, '上一次注入'),
              h('span', { style: { ...S.muted, fontSize: '11px' } }, ago(lastInjection.at)),
              h('span', { style: { ...S.muted, fontSize: '11px' } },
                `常驻 ${lastInjection.alwaysCount} 条 · 相关 ${(lastInjection.related || []).length} 条 · ${lastInjection.chars} 字`),
            ),
            (lastInjection.related || []).length === 0
              ? h('div', { style: { ...S.muted, fontSize: '11px', marginTop: '6px' } }, '那一轮没有关键词命中（只注入了常驻层）。')
              : h(
                'div',
                { style: { marginTop: '6px' } },
                lastInjection.related.map((r) => h(
                  'div',
                  { key: 'li' + r.id, style: { fontSize: '11px', margin: '2px 0' } },
                  h('span', { style: S.badge(6 - (r.star || 1)) }, (r.star || 1) + '★'),
                  ' ',
                  r.text,
                  h('span', { style: { ...S.muted, marginLeft: '8px' } }, r.why || ''),
                )),
              ),
          )
          : null,

        // ── 本周回顾（默认折叠）
        h(
          'div',
          { style: S.card },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '10px' } },
            h('div', { style: { ...S.h, margin: 0 } }, '本周回顾'),
            h('span', { style: { ...S.muted, fontSize: '11px' } }, `最近 7 天新增 ${weekItems.length} 条`),
            h('span', { style: { flex: 1 } }),
            h('button', { style: S.btn, onClick: () => setShowWeek(!showWeek) }, showWeek ? '收起' : '展开'),
          ),
          !showWeek
            ? null
            : (weekByDay.length === 0
              ? h('div', { style: { ...S.muted, marginTop: '8px' } }, '这周还没记新东西。')
              : h(
                'div',
                { style: { maxHeight: '30vh', overflowY: 'auto', marginTop: '8px', paddingRight: '4px' } },
                weekByDay.map((d) => h(
                  'div',
                  { key: 'wk' + d.date, style: { marginBottom: '8px' } },
                  h('div', { style: { fontSize: '11px', fontWeight: 700, opacity: 0.7 } }, d.date),
                  d.list.map((it) => h(
                    'div',
                    { key: 'wk' + it.id, style: { fontSize: '12px', margin: '2px 0 2px 10px' } },
                    h('span', { style: S.badge(6 - (it.star || 1)) }, (it.star || 1) + '★'),
                    ' ',
                    it.text,
                  )),
                )),
              )),
        ),

        // ── 列表
        h(
          'div',
          { style: S.card },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '4px' } },
            h('div', { style: { ...S.h, margin: 0 } }, '全部记忆'),
            h('span', { style: { flex: 1 } }),
            h('span', { style: { ...S.muted, fontSize: '11px' } }, '排序'),
            h('button', {
              style: sort === 'star' ? S.btnOn : S.btn,
              onClick: () => setSort('star'),
            }, '按星级'),
            h('button', {
              style: sort === 'desc' ? S.btnOn : S.btn,
              onClick: () => setSort('desc'),
            }, '最新在前'),
            h('button', {
              style: sort === 'asc' ? S.btnOn : S.btn,
              onClick: () => setSort('asc'),
            }, '最早在前'),
          ),
          // 搜索框（2026-12-11）：搜内容也能搜 keys
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '6px' } },
            h('input', {
              value: search,
              onChange: (e) => setSearch(e.target.value),
              placeholder: '搜内容 / keys / 关于谁…',
              style: { ...S.input, flex: 1 },
            }),
            search !== ''
              ? h('span', { style: { ...S.muted, fontSize: '11px', whiteSpace: 'nowrap' } },
                `${matchedItems.length} / ${sortedItems.length} 条`)
              : null,
            search !== ''
              ? h('button', { style: S.btn, onClick: () => setSearch('') }, '清空')
              : null,
          ),
          // 固定高度 + 内部滚动（2026-12-11）：列表长了会把整页顶得很长，
          // 改成自己滚，页面只滚一次。
          h(
            'div',
            {
              style: {
                maxHeight: '55vh',
                overflowY: 'auto',
                marginTop: '6px',
                paddingRight: '4px',
              },
            },
            activeItems.length === 0
              ? h('div', { style: S.muted }, search !== '' ? `没有匹配「${search}」的记忆。` : '还是空的。上面加一条试试。')
              : matchedItems.map((it) =>
                h(
                  'div',
                  { key: it.id, style: S.row },
                  h(
                    'div',
                    { style: { minWidth: 0, flex: '1 1 340px' } },
                    h('span', { style: S.badge(6 - (it.star || 1)) }, (it.star || 1) + '★'),
                    editTextId === it.id
                      ? h(
                          'div',
                          { style: { display: 'flex', gap: '6px', alignItems: 'flex-start', margin: '4px 0' } },
                          h('textarea', {
                            value: editText,
                            rows: 2,
                            autoFocus: true,
                            onChange: (e) => setEditText(e.target.value),
                            onKeyDown: (e) => {
                              if (e.key === 'Escape') setEditTextId('');
                              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) saveText(it.id);
                            },
                            style: { ...S.input, fontSize: '12px', resize: 'vertical', flex: 1 },
                          }),
                          h(
                            'div',
                            { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                            h('button', { style: S.btnOn, disabled: busy, onClick: () => saveText(it.id) }, '存'),
                            h('button', { style: S.btn, onClick: () => setEditTextId('') }, '取消'),
                          ),
                        )
                      : h(
                          'span',
                          {
                            style: { cursor: 'text' },
                            title: '点击改这条的内容',
                            onClick: () => {
                              setEditTextId(it.id);
                              setEditText(it.text);
                            },
                          },
                          it.text,
                        ),
                    h(
                      'div',
                      { style: { ...S.muted, fontSize: '11px', marginTop: '2px' } },
                      '添加于 ' + ago(it.createdAt),
                      ' · ',
                      h('span', {
                        style: { cursor: 'pointer', textDecoration: 'underline dotted' },
                        title: '点击修改「关于谁」',
                        onClick: () => {
                          setEditSubjectId(it.id);
                          setEditSubject(it.subject || '');
                        },
                      }, it.subject ? '关于 ' + it.subject : '关于谁（未设）'),
                      sourceName(it.source) ? ' · 记于 ' + sourceName(it.source) : '',
                      it.sessions && it.sessions.length
                        ? ' · 仅 ' + it.sessions.map((sid) => sourceName(sid) || sid.slice(0, 8)).join('、')
                        : '',
                      ' · ' + '★'.repeat(it.star || 1) + '☆'.repeat(5 - (it.star || 1)),
                      // 命中情况：让"这条到底有没有用"看得见
                      it.hitCount > 0
                        ? ' · 命中 ' + it.hitCount + ' 次' + (it.lastHitAt ? '（上次 ' + ago(it.lastHitAt) + '）' : '') + (it.lastHitWhy ? '：' + it.lastHitWhy : '')
                        : ' · 还没被命中过',
                      it.pinned ? ' · 永久保留' : ' · ' + it.idleDays + ' 天没提到',
                      !it.pinned && it.ttlDays ? ' · 每 ' + it.ttlDays + ' 天降一级' : '',
                      (it.star || 1) <= 1 ? ' · 1★（几乎不参与注入）' : '',
                      it.bounceFrom ? ' · 从 ' + it.bounceFrom + ' 级临时提上来' : '',
                      it.state === 'pending' ? ' · 待复核（已到期，不注入）' : '',
                      it.state === 'archived' ? ' · 已归档（遗忘海，原文保留）' : '',
                      it.mutedUntil && Date.parse(it.mutedUntil) > Date.now()
                        ? ' · 静音到 ' + new Date(it.mutedUntil).toLocaleDateString('zh-CN')
                        : '',
                    ),
                    // 来源（2026-12-11）：精确时间 + 会话 + 原句
                    traceId === it.id
                      ? h(
                        'div',
                        { style: { fontSize: '11px', opacity: 0.75, margin: '4px 0 6px', lineHeight: 1.6 } },
                        h('div', null, '记录于 ' + (it.createdAt ? new Date(it.createdAt).toLocaleString('zh-CN') : '（未知）')),
                        h('div', null, '会话 ' + (sourceName(it.source) || (it.source ? it.source.slice(0, 8) : '（未记录）'))),
                        it.sourceQuote
                          ? h('div', null, '原句「' + it.sourceQuote + '」' + (it.sourceQuoteAt ? '（' + ago(it.sourceQuoteAt) + '说的）' : ''))
                          : h('div', { style: { opacity: 0.7 } }, '原句（旧条目没记录，或这条是手动加的）'),
                      )
                      : null,
                    // 「关于谁」编辑器：放在正文下面独占一行，别挤到右边去
                    editSubjectId === it.id
                      ? h(
                        'div',
                        { style: { display: 'flex', gap: '6px', alignItems: 'center', margin: '4px 0 6px' } },
                        h('input', {
                          value: editSubject,
                          onChange: (e) => setEditSubject(e.target.value),
                          placeholder: '如 qq:1234567890，留空 = 不指定',
                          style: { ...S.input, flex: 1, fontSize: '11px' },
                          autoFocus: true,
                          onKeyDown: (e) => {
                            if (e.key === 'Enter') {
                              act(() => post('/item', { action: 'update', id: it.id, subject: editSubject }))
                                .then(() => setEditSubjectId(''));
                            }
                          },
                        }),
                        h('button', {
                          style: S.btnOn,
                          disabled: busy,
                          onClick: () => act(() => post('/item', { action: 'update', id: it.id, subject: editSubject }))
                            .then(() => setEditSubjectId('')),
                        }, '保存'),
                        h('button', { style: S.btn, onClick: () => setEditSubjectId('') }, '取消'),
                      )
                      : null,
                  ),
                  h(
                    'div',
                    { style: { display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center', justifyContent: 'flex-end' } },
                    h(
                      'select',
                      {
                        title: '这条多久没被提到就降一级',
                        value: it.pinned ? 'pin' : it.ttlDays ? String(it.ttlDays) : 'default',
                        disabled: busy,
                        onChange: (e) => {
                          const v = e.target.value;
                          if (v === 'pin') act(() => post('/item', { action: 'update', id: it.id, pinned: true }));
                          else if (v === 'default') act(() => post('/item', { action: 'update', id: it.id, ttlDays: 0, pinned: false }));
                          else act(() => post('/item', { action: 'update', id: it.id, ttlDays: Number(v), pinned: false }));
                        },
                        style: { ...S.btn, padding: '3px 4px', fontSize: '11px' },
                      },
                      [
                        { v: 'default', t: '默认' },
                        { v: '3', t: '3 天' },
                        { v: '7', t: '7 天' },
                        { v: '14', t: '14 天' },
                        { v: '30', t: '30 天' },
                        { v: 'pin', t: '永久📌' },
                      ].map((o) => h('option', { key: o.v, value: o.v }, o.t)),
                    ),
                    sessions.length > 0
                      ? h(
                          'select',
                          {
                            title: '这条在哪些窗口可见',
                            value: it.sessions && it.sessions.length ? it.sessions[0] : '',
                            disabled: busy,
                            onChange: (e) => {
                              const v = e.target.value;
                              act(() => post('/item', { action: 'update', id: it.id, sessions: v ? [v] : [] }));
                            },
                            style: { ...S.btn, padding: '3px 4px', fontSize: '11px' },
                          },
                          [h('option', { key: '', value: '' }, '全部会话')].concat(
                            sessions.map((s) => h('option', { key: s.id, value: s.id }, displayName(s))),
                          ),
                        )
                      : null,
                    h('button', {
                      style: traceId === it.id ? S.btnOn : S.btn,
                      title: '看这条是何时、在哪个会话、从哪句话来的',
                      onClick: () => setTraceId(traceId === it.id ? '' : it.id),
                    }, '来源'),
                    h(
                      'select',
                      {
                        title: '临时静音：这段时间不注入，到期自动恢复',
                        value: (it.mutedUntil && Date.parse(it.mutedUntil) > Date.now()) ? 'muted' : 'on',
                        disabled: busy,
                        onChange: (e) => {
                          const v = e.target.value;
                          if (v === 'off') act(() => post('/item', { action: 'update', id: it.id, mutedDays: 1 }));
                          else if (v === 'off7') act(() => post('/item', { action: 'update', id: it.id, mutedDays: 7 }));
                          else if (v === 'off30') act(() => post('/item', { action: 'update', id: it.id, mutedDays: 30 }));
                          else act(() => post('/item', { action: 'update', id: it.id, mutedDays: 0 }));
                        },
                        style: { ...S.btn, padding: '3px 4px', fontSize: '11px' },
                      },
                      [
                        { v: 'on', t: '注入中' },
                        { v: 'muted', t: '已静音' },
                        { v: 'off', t: '静音 1 天' },
                        { v: 'off7', t: '静音 7 天' },
                        { v: 'off30', t: '静音 30 天' },
                        { v: 'resume', t: '恢复注入' },
                      ].map((o) => h('option', { key: o.v, value: o.v }, o.t)),
                    ),
                    h('button', {
                      style: S.btn, title: '升一星（更重要）',
                      disabled: busy || (it.star || 1) >= 5,
                      onClick: () => act(() => post('/item', { action: 'update', id: it.id, star: (it.star || 1) + 1 })),
                    }, '↑'),
                    h('button', {
                      style: S.btn, title: '降一星（更不重要）',
                      disabled: busy || (it.star || 1) <= 1,
                      onClick: () => act(() => post('/item', { action: 'update', id: it.id, star: (it.star || 1) - 1 })),
                    }, '↓'),
                    h('button', {
                      style: { ...S.btn, color: '#c0392b' }, title: '删除',
                      disabled: busy,
                      onClick: () => act(() => post('/item', { action: 'delete', id: it.id })),
                    }, '删'),
                    // 待复核的条目：两个一键按钮（确认还有效 / 归档进遗忘海）
                    it.state === 'pending'
                      ? h('button', {
                        style: { ...S.btn, color: '#1f7a3a' }, title: '确认还有效 → 恢复注入并重置计时',
                        disabled: busy,
                        onClick: () => act(() => post('/item', { action: 'state', id: it.id, state: 'active' })),
                      }, '确认')
                      : null,
                    it.state === 'pending' || it.state === 'archived'
                      ? h('button', {
                        style: S.btn, title: '归档进遗忘海（原文保留，不再注入）',
                        disabled: busy,
                        onClick: () => act(() => post('/item', { action: 'state', id: it.id, state: 'archived' })),
                      }, '归档')
                      : null,
                    it.state === 'archived'
                      ? h('button', {
                        style: S.btn, title: '从遗忘海捞回来',
                        disabled: busy,
                        onClick: () => act(() => post('/item', { action: 'state', id: it.id, state: 'active' })),
                      }, '捞回')
                      : null,
                  ),
                ),
              ),
          ),
        ),

        // ── 已归档（默认折叠）
        archivedItems.length > 0
          ? h(
            'div',
            { style: S.card },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: '10px' } },
              h('div', { style: { ...S.h, margin: 0 } }, `已归档 ${archivedItems.length} 条`),
              h('span', { style: { ...S.muted, fontSize: '11px' } }, '不注入、不参与召回，但 memory_search 仍能查到'),
              h('span', { style: { flex: 1 } }),
              h('button', {
                style: S.btn,
                onClick: () => setShowArchived(!showArchived),
              }, showArchived ? '收起' : '展开'),
            ),
            showArchived
              ? h('div', { style: { maxHeight: '35vh', overflowY: 'auto', marginTop: '6px', paddingRight: '4px' } },
                archivedItems.map((it) => h('div', { key: it.id, style: { ...S.row, opacity: 0.75 } },
                h('span', { style: S.badge(6 - (it.star || 1)) }, (it.star || 1) + '★'),
                h('div', { style: { flex: 1 } },
                  h('div', { style: { fontSize: '13px' } }, it.text),
                  h('div', { style: { ...S.muted, fontSize: '11px', marginTop: '2px' } },
                    '归档于 ' + ago(it.archivedAt || it.createdAt)
                    + (it.mergedInto ? ' · 合并自他条（详情可搜索）' : ' · 因长期未提及归档'))),
                h('button', {
                  style: S.btn,
                  disabled: busy,
                  onClick: () => act(() => post('/item', { action: 'state', id: it.id, state: 'active' })),
                }, '捞回'))))
              : null,
          )
          : null,

        // ── 最近日志
        h(
          'div',
          { style: S.card },
          h('div', { style: S.h }, '最近 10 条日志'),
          diag && diag.length
            ? h('div', { style: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '11px', opacity: 0.75, whiteSpace: 'pre-wrap' } },
                diag.slice(-10).join('\n'))
            : h('div', { style: S.muted }, '（还没有日志）'),
        ),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        try {
          console.info('[memory-assist] client 已加载，准备注册设置页');
        } catch {
          /* 没有控制台也要活 */
        }
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register({ name: 'settings.section', id: 'memory-assist', order: 130, label: '记忆' }, Panel),
        );
        try {
          console.info('[memory-assist] 已注册设置页「记忆」（order=130）');
        } catch {
          /* ignore */
        }
      },
    };
  },
});
