'use strict';

/* =========================================================
 *  Where is my crypto — Plus  画面
 * ========================================================= */

(() => {
  const E = window.PlusEngine;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const short = E.short;
  const tiny = (h) => (h && h.length > 12 ? `${h.slice(0, 6)}…${h.slice(-4)}` : h || '');

  const COLORS = {
    bg: '#0b0f18', panel: '#161b26', line: '#2a3448', text: '#e6ebf4', muted: '#8d99b3', accent: '#f7b733',
    exchange: '#4cd4a0', mixer: '#ff6b8b', bridge: '#6aa8ff', contract: '#6aa8ff', service: '#6aa8ff', hub: '#c49bff',
    rest: '#5d6a85', dust: '#5d6a85', limit: '#5d6a85', merged: '#5d6a85', addr: '#3b4a66', chain: '#3b4a66', start: '#f7b733', source: '#6aa8ff',
  };
  const FONT = '"Hiragino Sans","Noto Sans JP","Yu Gothic UI",system-ui,sans-serif';
  const MONO = 'ui-monospace,Menlo,Consolas,monospace';

  let current = null;     // { r, input, elapsed }
  let fetcher = null;

  /* ---------- 金額の表示 ---------- */
  function fmtValue(r, v) {
    if (r.unit === 'usd') return `$${Math.round(v).toLocaleString('en-US')}`;
    const btc = v / 1e8;
    const s = `${btc.toLocaleString('en-US', { maximumFractionDigits: btc >= 1 ? 4 : 6 })} BTC`;
    return r.usdPerBtc ? `${s}（≈$${Math.round(btc * r.usdPerBtc).toLocaleString('en-US')}）` : s;
  }
  function fmtValueShort(r, v) {
    if (r.unit === 'usd') return `$${Math.round(v).toLocaleString('en-US')}`;
    const btc = v / 1e8;
    return `${btc.toLocaleString('en-US', { maximumFractionDigits: btc >= 1 ? 3 : 5 })} BTC`;
  }
  const pct = (r, v) => (v / r.total) * 100;
  const fmtPct = (p) => `${p >= 10 ? p.toFixed(0) : p.toFixed(1)}%`;

  function explorer(asset, addr) {
    return asset === 'eth' ? `https://eth.blockscout.com/address/${addr}` : `https://mempool.space/address/${addr}`;
  }
  function oklink(asset, addr) {
    return `https://www.oklink.com/${asset === 'eth' ? 'eth' : 'btc'}/address/${addr}`;
  }

  /* ---------- 進捗 ---------- */
  let t0 = 0;
  let timer = null;
  let stepNow = 0;
  function elapsed() {
    const s = Math.floor((Date.now() - t0) / 1000);
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }
  function updateMeta(max) {
    $('prog-meta').textContent = `STEP ${stepNow}/${max} ・ API ${fetcher ? fetcher.calls : 0}回 ・ ${elapsed()}`;
    $('prog-bar').style.width = `${Math.min(100, (stepNow / max) * 100)}%`;
  }
  function addLog(kind, msg) {
    const li = document.createElement('li');
    li.className = kind;
    const t = document.createElement('time');
    t.textContent = elapsed();
    li.append(t, document.createTextNode(msg));
    const box = $('log');
    const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 30;
    box.appendChild(li);
    if (atBottom) box.scrollTop = box.scrollHeight;
  }

  /* ---------- グラフ：中継の連続をまとめる ---------- */
  function buildView(r) {
    const nodes = new Map(r.nodes.map((n) => [n.id, { ...n }]));
    let edges = r.edges.filter((e) => e.from !== e.to).map((e) => ({ ...e }));
    const main = new Set(r.mainPath);
    const inE = (id) => edges.filter((e) => e.to === id);
    const outE = (id) => edges.filter((e) => e.from === id);
    const passable = (id) => {
      const n = nodes.get(id);
      if (!n || n.kind !== 'addr' || n.merged) return false;
      const i = inE(id), o = outE(id);
      return i.length === 1 && o.length === 1 && o[0].value >= i[0].value * 0.8;
    };
    const done = new Set();
    for (const id of [...nodes.keys()]) {
      if (done.has(id) || !passable(id)) continue;
      const prev = inE(id)[0].from;
      if (passable(prev)) continue;            // 連続の先頭からだけ始める
      const chain = [id];
      let cur = id;
      while (true) {
        const nxt = outE(cur)[0].to;
        if (!passable(nxt) || chain.includes(nxt)) break;
        chain.push(nxt);
        cur = nxt;
      }
      chain.forEach((c) => done.add(c));
      if (chain.length < 2) continue;
      const first = nodes.get(chain[0]);
      const last = nodes.get(chain[chain.length - 1]);
      const cid = `chain:${chain[0]}`;
      const inEdge = inE(chain[0])[0];
      const outEdge = outE(chain[chain.length - 1])[0];
      nodes.set(cid, {
        id: cid, kind: 'chain', label: `中継 ×${chain.length}`, addr: first.addr, lastAddr: last.addr,
        inValue: inEdge.value, members: chain.map((c) => nodes.get(c)), depth: first.depth,
      });
      if (chain.some((c) => main.has(c))) main.add(cid);
      edges = edges.filter((e) => !(chain.includes(e.from) && chain.includes(e.to)));
      inEdge.to = cid;
      outEdge.from = cid;
      chain.forEach((c) => nodes.delete(c));
    }
    return { nodes, edges, main };
  }

  /* ---------- グラフ：配置 ---------- */
  const NW = 230, NH = 64, GX = 92, GY = 16, PAD = 24, HEAD = 96;

  function layout(view, rootId) {
    const { nodes, edges } = view;
    const depth = new Map([[rootId, 0]]);
    const q = [rootId];
    while (q.length) {
      const u = q.shift();
      for (const e of edges) {
        if (e.from === u && !depth.has(e.to)) { depth.set(e.to, depth.get(u) + 1); q.push(e.to); }
      }
    }
    for (const n of nodes.values()) if (!depth.has(n.id)) depth.set(n.id, n.depth || 0);
    const cols = [];
    for (const [id, d] of depth) { if (!nodes.has(id)) continue; (cols[d] ||= []).push(id); }
    const order = new Map();
    cols.forEach((col, d) => {
      if (!col) return;
      col.sort((a, b) => {
        const bary = (id) => {
          const ps = edges.filter((e) => e.to === id && order.has(e.from)).map((e) => order.get(e.from));
          return ps.length ? ps.reduce((s, x) => s + x, 0) / ps.length : 0;
        };
        return bary(a) - bary(b) || (nodes.get(b).inValue - nodes.get(a).inValue);
      });
      col.forEach((id, i) => order.set(id, i));
    });
    const maxRows = Math.max(1, ...cols.filter(Boolean).map((c) => c.length));
    const height = HEAD + PAD * 2 + maxRows * NH + (maxRows - 1) * GY;
    const pos = new Map();
    cols.forEach((col, d) => {
      if (!col) return;
      const colH = col.length * NH + (col.length - 1) * GY;
      const top = HEAD + PAD + (maxRows * NH + (maxRows - 1) * GY - colH) / 2;
      col.forEach((id, i) => pos.set(id, { x: PAD + d * (NW + GX), y: top + i * (NH + GY) }));
    });
    const width = Math.max(760, PAD * 2 + cols.length * NW + (cols.length - 1) * GX);
    return { pos, width, height };
  }

  function nodeTitle(n) {
    if (n.kind === 'source') return n.label ? `送金元：${n.label}` : '送金元';
    if (n.kind === 'start') return n.label ? `入力アドレス：${n.label}` : '入力アドレス（送金先）';
    if (n.kind === 'chain') return n.label;
    if (n.kind === 'addr') return n.label || 'アドレス';
    const base = E.kindName(n.kind);
    if (['exchange', 'mixer', 'bridge', 'service', 'contract', 'hub'].includes(n.kind) && n.label && n.label !== base) return `${base}：${n.label}`;
    return n.label || base;
  }

  function clip(s, n) { return s.length > n ? `${s.slice(0, n - 1)}…` : s; }

  function renderSvg(r, input) {
    const view = buildView(r);
    const { pos, width, height } = layout(view, r.sourceId);
    const mainEdges = new Set();
    const mp = r.mainPath.map((id) => (view.nodes.has(id) ? id : [...view.nodes.values()].find((n) => n.members?.some((m) => m.id === id))?.id)).filter(Boolean);
    for (let i = 0; i < mp.length - 1; i++) if (mp[i] !== mp[i + 1]) mainEdges.add(`${mp[i]}>${mp[i + 1]}`);

    const parts = [];
    parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family='${FONT}'>`);
    parts.push(`<rect width="${width}" height="${height}" fill="${COLORS.bg}"/>`);
    // 見出し
    const goal = r.goal;
    parts.push(`<text x="${PAD}" y="34" font-size="20" font-weight="700" fill="${COLORS.text}">Where is my crypto <tspan fill="${COLORS.accent}">Plus</tspan></text>`);
    parts.push(`<text x="${PAD}" y="58" font-size="12" fill="${COLORS.muted}" font-family='${MONO}'>${esc(input.asset.toUpperCase())}  addr ${esc(input.addr)}  tx ${esc(short(input.txid))}  ${esc(new Date(input.time || Date.now()).toLocaleString('ja-JP'))}  STEP ${r.steps}</text>`);
    parts.push(`<text x="${PAD}" y="82" font-size="14" font-weight="700" fill="${goal ? COLORS.exchange : COLORS.accent}">${esc(goal ? `主な行き先：${goal.name}（${fmtPct(goal.pct)}）` : '主な行き先は特定できませんでした')}</text>`);

    // 辺
    for (const e of view.edges) {
      const a = pos.get(e.from), b = pos.get(e.to);
      if (!a || !b) continue;
      const to = view.nodes.get(e.to);
      const isMain = mainEdges.has(`${e.from}>${e.to}`);
      const color = isMain ? COLORS.accent : (COLORS[to.kind] || COLORS.addr);
      const w = (1.5 + 12 * Math.sqrt(Math.min(1, e.value / r.total))).toFixed(1);
      const x1 = a.x + NW, y1 = a.y + NH / 2, x2 = b.x, y2 = b.y + NH / 2;
      let d;
      if (x2 > x1) { const cx = (x2 - x1) / 2; d = `M${x1},${y1} C${x1 + cx},${y1} ${x2 - cx},${y2} ${x2},${y2}`; }
      else { const dy = Math.max(y1, y2) + NH; d = `M${x1},${y1} C${x1 + 60},${dy} ${x2 - 60},${dy} ${x2},${y2}`; }
      parts.push(`<path d="${d}" fill="none" stroke="${color}" stroke-width="${w}" stroke-opacity="${isMain ? 0.95 : 0.6}"/>`);
      const lbl = fmtPct(pct(r, e.value)) + (e.swapped ? ' ⇄' : '');
      const mx = (x1 + x2) / 2, my = (y1 + y2) / 2 + (x2 > x1 ? 0 : NH / 2);
      const lw = lbl.length * 7 + 10;
      parts.push(`<rect x="${mx - lw / 2}" y="${my - 9}" width="${lw}" height="17" rx="4" fill="${COLORS.bg}" opacity="0.9"/>`);
      parts.push(`<text x="${mx}" y="${my + 4}" font-size="11" text-anchor="middle" fill="${isMain ? COLORS.accent : COLORS.muted}">${esc(lbl)}</text>`);
    }

    // ノード
    for (const n of view.nodes.values()) {
      const p = pos.get(n.id);
      if (!p) continue;
      const isMain = mp.includes(n.id);
      const stroke = isMain && !['exchange', 'mixer', 'bridge', 'hub', 'service', 'contract'].includes(n.kind) ? COLORS.accent : (COLORS[n.kind] || COLORS.addr);
      const title = clip(nodeTitle(n), 24);
      const addrLine = n.kind === 'chain' ? `${tiny(n.addr)} → ${tiny(n.lastAddr)}` : (n.addr ? short(n.addr) : (n.txid ? `tx ${short(n.txid)}` : ''));
      const shown = n.kind === 'source' ? r.total : n.inValue;   // 送金元は「送った額」を表示
      const val = `${n.kind === 'source' ? '送金 ' : ''}${fmtValueShort(r, shown)}  ${fmtPct(pct(r, shown))}`;
      const link = n.addr && n.kind !== 'chain' ? explorer(input.asset, n.addr) : null;
      if (link) parts.push(`<a href="${esc(link)}" target="_blank">`);
      parts.push(`<rect x="${p.x}" y="${p.y}" width="${NW}" height="${NH}" rx="8" fill="${COLORS.panel}" stroke="${stroke}" stroke-width="${isMain ? 2.5 : 1.5}"/>`);
      parts.push(`<text x="${p.x + 12}" y="${p.y + 20}" font-size="12.5" font-weight="700" fill="${COLORS[n.kind] && !['addr', 'chain'].includes(n.kind) ? COLORS[n.kind] : COLORS.text}">${esc(title)}</text>`);
      if (addrLine) parts.push(`<text x="${p.x + 12}" y="${p.y + 37}" font-size="11" fill="${COLORS.muted}" font-family='${MONO}'>${esc(addrLine)}</text>`);
      parts.push(`<text x="${p.x + 12}" y="${p.y + 54}" font-size="11.5" fill="${COLORS.text}">${esc(val)}</text>`);
      if (link) parts.push('</a>');
    }
    parts.push('</svg>');
    return parts.join('');
  }

  /* ---------- 結果の表示 ---------- */
  function showResult(r, input) {
    const goal = r.goal;
    const replayNote = current.replayed ? `保存データから再現（${new Date(input.time).toLocaleString('ja-JP')} の調査・APIは呼んでいません）・` : '';
    const stopNote = r.stopReason === 'steps' ? '・ステップ上限に達したため、一部は未追跡です'
      : r.stopReason === 'user' ? '・中止したため、一部は未追跡です'
      : r.stopReason === 'quota' ? '・無料APIの上限に達したため、途中結果です' : '';
    $('verdict').className = goal ? '' : 'none';
    $('verdict').innerHTML = goal
      ? `<div class="v-main">主な行き先：${esc(goal.name)}（${fmtPct(goal.pct)}・${esc(fmtValue(r, goal.value))}）</div>`
        + `<div class="v-cats">${r.categories.map((c) => `<span><i style="background:${COLORS[c.kind] || '#5d6a85'}"></i>${esc(c.name)} ${fmtPct(c.pct)}</span>`).join('')}</div>`
        + `<div class="v-sub">${esc(replayNote)}STEP ${r.steps} ・ API ${r.calls}回 ・ ${esc(current.elapsed)}${esc(stopNote)}</div>`
      : `<div class="v-main">主な行き先は特定できませんでした</div><div class="v-sub">STEP ${r.steps} ・ API ${r.calls}回 ・ ${esc(current.elapsed)}${esc(stopNote)}</div>`;

    const rows = [...r.summary];
    const covered = rows.reduce((s, x) => s + x.pct, 0);
    if (covered < 99.5) rows.push({ kind: 'other', name: 'しきい値未満の端数（未計上）', value: r.total * (100 - covered) / 100, pct: 100 - covered });
    $('summary').querySelector('tbody').innerHTML = rows.map((s) => {
      const c = COLORS[s.kind] || '#5d6a85';
      return `<tr><td><span class="dot" style="background:${c}"></span>${esc(s.name)}</td>`
        + `<td class="num">${esc(fmtValue(r, s.value))}</td><td class="num">${fmtPct(s.pct)}</td>`
        + `<td class="barcol"><div class="sbar" style="width:${Math.max(0.5, Math.min(100, s.pct))}%;background:${c}"></div></td></tr>`;
    }).join('');

    current.svg = renderSvg(r, input);
    applyZoom();

    const list = r.nodes.filter((n) => n.addr).sort((a, b) => b.inValue - a.inValue);
    $('node-count').textContent = list.length;
    $('nodes').querySelector('tbody').innerHTML = list.map((n) => `<tr><td>${esc(nodeTitle(n))}</td>`
      + `<td class="addr">${esc(n.addr)}${n.note ? `<br><small>${esc(n.note)}</small>` : ''}</td>`
      + `<td class="num">${esc(fmtValueShort(r, n.inValue))}<br><small>${fmtPct(pct(r, n.inValue))}</small></td>`
      + `<td><a href="${esc(explorer(input.asset, n.addr))}" target="_blank" rel="noopener">${input.asset === 'eth' ? 'Blockscout' : 'mempool'}</a>`
      + `<a href="${esc(oklink(input.asset, n.addr))}" target="_blank" rel="noopener">OKLink</a></td></tr>`).join('');
    $('result').hidden = false;
  }

  function applyZoom() {
    if (!current?.svg) return;
    const z = Number($('zoom').value);
    $('graph').innerHTML = current.svg;
    const svg = $('graph').querySelector('svg');
    svg.setAttribute('width', Math.round(Number(svg.getAttribute('width')) * z));
    svg.setAttribute('height', Math.round(Number(svg.getAttribute('height')) * z));
  }

  /* ---------- 書き出し ---------- */
  function download(name, blob) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  function exportPng() {
    if (!current?.svg) return;
    const doc = new DOMParser().parseFromString(current.svg, 'image/svg+xml').documentElement;
    const w = Number(doc.getAttribute('width')), h = Number(doc.getAttribute('height'));
    const scale = Math.min(2, 16000 / Math.max(w, h));       // ブラウザのキャンバス上限に収める
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = Math.round(w * scale);
      c.height = Math.round(h * scale);
      const ctx = c.getContext('2d');
      ctx.scale(scale, scale);
      ctx.drawImage(img, 0, 0, w, h);
      c.toBlob((b) => download(`where-is-my-crypto-plus-${current.input.txid.slice(0, 10)}.png`, b), 'image/png');
    };
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(current.svg)}`;
  }

  function exportCsv() {
    if (!current) return;
    const { r, input } = current;
    const byId = new Map(r.nodes.map((n) => [n.id, n]));
    const cell = (v) => {
      let s = String(v ?? '');
      if (/^[=+\-@]/.test(s)) s = `'${s}`;
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const unit = r.unit === 'usd' ? 'USD' : 'BTC';
    const head = ['from_address', 'from_kind', 'to_address', 'to_kind', 'to_label', `value_${unit}`, 'pct_of_input', 'tx_count', 'txids', 'first_time_utc', 'assets'];
    const lines = [head.join(',')];
    for (const e of r.edges) {
      const a = byId.get(e.from), b = byId.get(e.to);
      const v = r.unit === 'usd' ? e.value.toFixed(2) : (e.value / 1e8).toFixed(8);
      lines.push([a.addr || a.id, a.kind, b.addr || b.id, b.kind, b.label || '', v, pct(r, e.value).toFixed(2), e.count, e.txids.join(' '),
        e.time ? new Date(e.time).toISOString() : '', Object.entries(e.assets).map(([s, x]) => `${x} ${s}`).join(' + ')].map(cell).join(','));
    }
    lines.unshift(`# ${input.asset} ${input.addr} ${input.txid} steps=${r.steps}`);
    download(`where-is-my-crypto-plus-${input.txid.slice(0, 10)}.csv`, new Blob(['﻿' + lines.join('\n')], { type: 'text/csv' }));
  }

  /* ---------- ログ送信（api/log.php があるときだけ保存される） ---------- */
  /* ---------- 結果のJSON（ログ保存・ダウンロード・再現に共通） ---------- */
  const FORMAT = 'where-is-my-crypto-plus';
  function buildExport(input, r, extra = {}) {
    const keep = r ? {
      total: r.total, unit: r.unit, usdPerBtc: r.usdPerBtc || 0, steps: r.steps, calls: r.calls,
      stopReason: r.stopReason, pauseMessage: r.pauseMessage || '', sourceId: r.sourceId, startId: r.startId,
      nodes: r.nodes, edges: r.edges, summary: r.summary, categories: r.categories, goal: r.goal, mainPath: r.mainPath,
    } : null;
    return {
      format: FORMAT,
      version: 1,
      savedAt: Math.floor((input.time || Date.now()) / 1000),   // unixtime（秒）
      input: { asset: input.asset, addr: input.addr, txid: input.txid },
      options: extra.options || null,
      elapsed: extra.elapsed || '',
      error: extra.error || '',
      result: keep,
    };
  }

  // ログ送信（api/log.php があるときだけ保存される）。保存した unixtime を返す
  async function sendLog(input, r, exportObj) {
    const goalNode = r && r.mainPath.length ? r.nodes.find((n) => n.id === r.mainPath[r.mainPath.length - 1]) : null;
    const goalAddr = goalNode ? (goalNode.addr || (goalNode.txid ? `tx:${goalNode.txid}` : '')) : '';
    const payload = {
      asset: input.asset,
      address: input.addr,
      txid: input.txid,
      result: !r ? 'エラー' : r.stopReason === 'quota' ? (r.goal ? '途中（API上限）・到達先あり' : '途中（API上限）') : r.goal ? '到達先あり' : '不明',
      steps: r ? r.steps : '',
      goal_address: goalAddr,
      goal_info: r ? r.summary.slice(0, 3).map((s) => `${s.name} ${fmtPct(s.pct)}`).join(' / ') : '',
      result_json: exportObj,
    };
    try {
      const res = await fetch('api/log.php', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      if (!res.ok) return null;
      const j = await res.json();
      return j?.ok && j.time ? Number(j.time) : null;
    } catch (_) { return null; }
  }

  function exportJson() {
    if (!current?.exportObj) return;
    const t = current.logTime || current.exportObj.savedAt;
    const obj = { ...current.exportObj, savedAt: t };
    download(`where-is-my-crypto-plus-${t}.json`, new Blob([JSON.stringify(obj, null, 1)], { type: 'application/json' }));
  }

  /* ---------- 保存したJSONから再現（APIは呼ばない） ---------- */
  // 読み込むファイルは誰が作ったか分からないので、型・長さ・種類をすべて確かめてから使う
  const KINDS = ['source', 'start', 'addr', 'exchange', 'mixer', 'bridge', 'service', 'hub', 'contract', 'rest', 'dust', 'limit', 'merged', 'other'];
  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  const str = (v, n = 300) => (v == null ? '' : String(v).slice(0, n));
  const kindOf = (k) => (KINDS.includes(k) ? k : 'other');
  function cleanAssets(a) {
    const out = {};
    if (a && typeof a === 'object') for (const [k, v] of Object.entries(a).slice(0, 20)) out[str(k, 20)] = num(v);
    return out;
  }
  function cleanGroup(g, ids) {
    if (!g || typeof g !== 'object') return null;
    return { kind: kindOf(g.kind), name: str(g.name, 200), value: num(g.value), pct: num(g.pct),
      nodes: (Array.isArray(g.nodes) ? g.nodes : []).map((x) => str(x, 200)).filter((x) => ids.has(x)) };
  }
  function sanitizeExport(o) {
    if (!o || typeof o !== 'object' || o.format !== FORMAT) {
      throw new Error(o && o.format === 'where-is-my-crypto'
        ? 'これは無印版（俺の暗号資産、どこ行った？）のJSONです。無印版のページで読み込んでください'
        : 'Where is my crypto — Plus で保存したJSONではありません');
    }
    const r0 = o.result;
    if (!r0 || typeof r0 !== 'object') throw new Error('このJSONには追跡結果が入っていません（エラーで終わった調査の記録です）');
    const nodes = (Array.isArray(r0.nodes) ? r0.nodes : []).slice(0, 3000).map((n) => ({
      id: str(n.id, 200), kind: KINDS.includes(n.kind) ? n.kind : 'addr', label: str(n.label, 200),
      addr: str(n.addr, 120) || undefined, txid: str(n.txid, 100) || undefined, note: str(n.note, 200),
      inValue: num(n.inValue), depth: num(n.depth), expanded: !!n.expanded, merged: num(n.merged),
    })).filter((n) => n.id);
    const ids = new Set(nodes.map((n) => n.id));
    const edges = (Array.isArray(r0.edges) ? r0.edges : []).slice(0, 6000)
      .map((e) => ({
        from: str(e.from, 200), to: str(e.to, 200), value: num(e.value), count: num(e.count),
        txids: (Array.isArray(e.txids) ? e.txids : []).slice(0, 20).map((x) => str(x, 100)),
        time: num(e.time) || null, assets: cleanAssets(e.assets), swapped: !!e.swapped,
      }))
      .filter((e) => ids.has(e.from) && ids.has(e.to));
    const total = num(r0.total);
    if (!(total > 0) || !nodes.length) throw new Error('JSONの中身が正しくありません');
    const summary = (Array.isArray(r0.summary) ? r0.summary : []).slice(0, 500).map((g) => cleanGroup(g, ids)).filter(Boolean);
    const r = {
      total, unit: r0.unit === 'btc' ? 'btc' : 'usd', usdPerBtc: num(r0.usdPerBtc),
      steps: num(r0.steps), calls: num(r0.calls),
      stopReason: ['done', 'steps', 'user', 'quota'].includes(r0.stopReason) ? r0.stopReason : 'done',
      pauseMessage: str(r0.pauseMessage, 300),
      sourceId: ids.has(str(r0.sourceId, 200)) ? str(r0.sourceId, 200) : nodes[0].id,
      startId: str(r0.startId, 200),
      nodes, edges, summary,
      categories: (Array.isArray(r0.categories) ? r0.categories : []).slice(0, 20).map((c) => ({ kind: kindOf(c?.kind), name: str(c?.name, 100), pct: num(c?.pct) })),
      goal: cleanGroup(r0.goal, ids),
      mainPath: (Array.isArray(r0.mainPath) ? r0.mainPath : []).map((x) => str(x, 200)).filter((x) => ids.has(x)),
    };
    const input = {
      asset: o.input?.asset === 'btc' ? 'btc' : 'eth',
      addr: str(o.input?.addr, 120), txid: str(o.input?.txid, 120),
      time: num(o.savedAt) * 1000 || Date.now(),
    };
    return { r, input, elapsed: str(o.elapsed, 20), savedAt: num(o.savedAt) };
  }

  async function loadJsonFile(file) {
    if (!file) return;
    $('error').hidden = true;
    try {
      if (file.size > 20 * 1024 * 1024) throw new Error('ファイルが大きすぎます（20MBまで）');
      let obj;
      try { obj = JSON.parse(await file.text()); } catch (_) { throw new Error('JSONとして読み込めませんでした'); }
      const { r, input, elapsed: el, savedAt } = sanitizeExport(obj);
      current = { r, input, elapsed: el || '-', replayed: true, exportObj: { ...obj, savedAt }, logTime: savedAt };
      $('asset').value = input.asset;
      $('address').value = input.addr;
      $('txid').value = input.txid;
      $('progress').hidden = true;
      $('resume').hidden = true;
      showResult(r, input);
      $('result').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (err) {
      $('error').textContent = err.message || 'JSONを読み込めませんでした';
      $('error').hidden = false;
    }
  }

  /* ---------- 実行 ---------- */
  /* ---------- 設定（歯車ボタン → パスワード確認 → 値の調整） ---------- */
  // パスワードはサーバー（api/settings.php）で確認する。ページにはパスワードの手がかりを置かない
  const LOCKED = { maxSteps: 50, branchPct: 15 };
  let settingsUnlocked = false;
  let custom = { ...LOCKED };
  try {
    settingsUnlocked = sessionStorage.getItem('wimc-plus:unlocked') === '1';
    const saved = JSON.parse(sessionStorage.getItem('wimc-plus:settings') || 'null');
    if (saved) custom = { maxSteps: Number(saved.maxSteps) || 50, branchPct: Number(saved.branchPct) || 15 };
  } catch (_) { /* 無視 */ }
  const currentSettings = () => (settingsUnlocked ? custom : LOCKED);
  function markGear() {
    const s = currentSettings();
    const isCustom = s.maxSteps !== LOCKED.maxSteps || s.branchPct !== LOCKED.branchPct;
    $('settings-btn').classList.toggle('custom', isCustom);
    $('settings-btn').title = `設定（現在：最大 ${s.maxSteps} ステップ・分岐の最小割合 ${s.branchPct}%）`;
  }
  function showSettingsView() {
    $('pw-form').hidden = settingsUnlocked;
    $('set-form').hidden = !settingsUnlocked;
    if (settingsUnlocked) {
      $('maxSteps').value = custom.maxSteps;
      $('branchPct').value = custom.branchPct;
      $('maxSteps').focus();
    } else {
      $('pw-msg').textContent = '';
      $('pw-input').value = '';
      $('pw-input').focus();
    }
  }
  function openSettings() { $('settings').hidden = false; showSettingsView(); }
  function closeSettings() { $('settings').hidden = true; }
  async function submitPw(e) {
    e.preventDefault();
    const password = $('pw-input').value;
    if (!password) return;
    $('pw-ok').disabled = true;
    $('pw-msg').textContent = '確認中…';
    try {
      const res = await fetch('api/settings.php', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
      const j = await res.json().catch(() => ({}));
      if (res.ok && j.ok) {
        settingsUnlocked = true;
        try { sessionStorage.setItem('wimc-plus:unlocked', '1'); } catch (_) { /* 無視 */ }
        showSettingsView();
      } else if (res.status === 429) {
        $('pw-msg').textContent = `失敗が続いたため、${Math.ceil((j.retry || 900) / 60)}分ほど待ってからお試しください`;
      } else if (res.status === 401) {
        $('pw-msg').textContent = `パスワードが違います${j.left != null ? `（あと${j.left}回）` : ''}`;
      } else {
        $('pw-msg').textContent = 'このサーバーでは設定を変更できません';
      }
    } catch (_) {
      $('pw-msg').textContent = 'このサーバーでは設定を変更できません';
    } finally {
      $('pw-ok').disabled = false;
      $('pw-input').value = '';
    }
  }
  function saveSettings(e) {
    e.preventDefault();
    custom = {
      maxSteps: Math.max(5, Math.min(80, Math.round(Number($('maxSteps').value) || LOCKED.maxSteps))),
      branchPct: Math.max(1, Math.min(30, Number($('branchPct').value) || LOCKED.branchPct)),
    };
    try { sessionStorage.setItem('wimc-plus:settings', JSON.stringify(custom)); } catch (_) { /* 無視 */ }
    markGear();
    closeSettings();
  }
  $('settings-btn').addEventListener('click', openSettings);
  $('pw-form').addEventListener('submit', submitPw);
  $('set-form').addEventListener('submit', saveSettings);
  $('set-reset').addEventListener('click', () => { $('maxSteps').value = LOCKED.maxSteps; $('branchPct').value = LOCKED.branchPct; });
  $('settings').addEventListener('click', (e) => { if (e.target === $('settings') || e.target.closest('[data-set-close]')) closeSettings(); });
  markGear();

  /* ---------- 途中状態の保存（ブラウザ内） ---------- */
  const SAVE_PREFIX = 'wimc-plus:v1:';
  const RESUME_WAIT = { eth: 70, btc: 120 };   // 上限に達したあと、再開できるまでの目安（秒）
  const saveKey = (inp) => `${SAVE_PREFIX}${inp.asset}:${inp.addr.toLowerCase()}:${inp.txid.toLowerCase()}`;
  function loadSaved(inp) {
    try { return JSON.parse(localStorage.getItem(saveKey(inp)) || 'null'); } catch (_) { return null; }
  }
  function storeSaved(inp, data) {
    try {
      if (data) localStorage.setItem(saveKey(inp), JSON.stringify(data));
      else localStorage.removeItem(saveKey(inp));
    } catch (_) { /* 保存できない環境では再開は同じページ内だけ */ }
  }
  function readInput() {
    return { asset: $('asset').value, addr: $('address').value.trim(), txid: $('txid').value.trim() };
  }

  // 再開ボタンの表示（待ち時間があればカウントダウン）
  // 入力欄の change で何度も呼ばれるため、中身が同じなら描き直さない（押した瞬間にボタンが入れ替わるのを防ぐ）
  let resumeTimer = null;
  let resumeSaved = null;
  function showResumeBox(inp, saved, readyAt) {
    clearInterval(resumeTimer);
    const box = $('resume');
    resumeSaved = saved ? { inp, saved } : null;
    if (!saved) { box.hidden = true; box.innerHTML = ''; return; }
    const reasonText = saved.reason === 'quota' ? `無料APIの上限で一時停止（${saved.message || ''}）`
      : saved.reason === 'steps' ? 'ステップ上限で停止' : '中止';
    box.hidden = false;
    const tick = () => {
      const left = Math.ceil(((readyAt || 0) - Date.now()) / 1000);
      const ready = left <= 0;
      const html = `<div><strong>途中の追跡があります</strong>（STEP ${saved.state.steps} まで・残り ${saved.state.queue.length} 件・${esc(new Date(saved.savedAt).toLocaleString('ja-JP'))}）<br>`
        + `<small>${esc(reasonText)}</small></div>`
        + `<div class="resume-actions"><button type="button" data-act="resume"${ready ? '' : ' disabled=""'}>${ready ? (saved.reason === 'steps' ? `さらに ${currentSettings().maxSteps} ステップ続ける` : '続きから再開') : `あと ${left} 秒で再開できます`}</button>`
        + '<button type="button" data-act="discard" class="secondary">破棄</button></div>';
      if (box.innerHTML !== html) box.innerHTML = html;
      if (ready) clearInterval(resumeTimer);
    };
    tick();
    if ((readyAt || 0) > Date.now()) resumeTimer = setInterval(tick, 1000);
  }
  $('resume').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn || btn.disabled || !resumeSaved) return;
    const { inp, saved } = resumeSaved;
    if (btn.dataset.act === 'resume') run(null, saved);
    else { storeSaved(inp, null); showResumeBox(inp, null); }
  });
  function checkSavedForInput() {
    const inp = readInput();
    if (!inp.addr || !inp.txid) { showResumeBox(inp, null); return; }
    const saved = loadSaved(inp);
    showResumeBox(inp, saved, saved ? saved.readyAt : 0);
  }

  /* ---------- 実行 ---------- */
  async function run(e, saved = null) {
    if (e) e.preventDefault();
    if ($('go').disabled) return;
    const input = readInput();
    // ロック中は画面の値に関係なく既定値で動かす
    const maxIn = currentSettings().maxSteps;
    let maxSteps = maxIn;
    let branchPct = currentSettings().branchPct;
    if (saved) {
      branchPct = saved.branchPct;                     // 分岐の割合は最初の設定のまま
      maxSteps = saved.reason === 'steps' ? saved.state.steps + maxIn : Math.max(saved.maxSteps, saved.state.steps + 1);
    }

    $('result').hidden = true;
    $('error').hidden = true;
    $('resume').hidden = true;
    clearInterval(resumeTimer);
    $('progress').hidden = false;
    $('log').innerHTML = '';
    $('prog-title').textContent = '追跡中…';
    $('go').disabled = true;
    $('stop').hidden = false;
    $('stop').disabled = false;
    stepNow = saved ? saved.state.steps : 0;
    t0 = Date.now();
    fetcher = new E.Fetcher((k, m) => addLog(k, m));
    clearInterval(timer);
    timer = setInterval(() => updateMeta(maxSteps), 500);

    addLog('info', input.asset === 'eth'
      ? 'Blockscout の無料公開API を、このブラウザ（あなたのIP）から直接呼びます（約2.5回/秒）'
      : 'mempool.space の無料公開API を、このブラウザ（あなたのIP）から直接呼びます');
    addLog('info', `最大 ${maxSteps} ステップ・分岐の最小割合 ${branchPct}% で追跡します`);

    let r = null;
    try {
      r = await E.trace({
        ...input, options: { maxSteps, branchPct }, fetcher, resume: saved ? saved.state : null,
        onLog: (kind, msg, extra) => {
          if (extra?.steps) stepNow = extra.steps;
          addLog(kind, msg);
          updateMeta(maxSteps);
        },
      });
      updateMeta(maxSteps);
      input.time = Date.now();
      current = { r, input, elapsed: elapsed(), exportObj: buildExport(input, r, { options: { maxSteps, branchPct }, elapsed: elapsed() }) };
      if (r.state) {
        const readyAt = r.stopReason === 'quota' ? Date.now() + RESUME_WAIT[input.asset] * 1000 : 0;
        const data = { savedAt: Date.now(), readyAt, reason: r.stopReason, message: r.pauseMessage, maxSteps, branchPct, state: r.state };
        storeSaved(input, data);
        showResumeBox(input, data, readyAt);
      } else {
        storeSaved(input, null);
        showResumeBox(input, null);
      }
      $('prog-title').textContent = r.stopReason === 'quota' ? '無料APIの上限に達しました（ここまでの結果）'
        : r.stopReason === 'user' ? '中止しました（ここまでの結果）' : '追跡が終わりました';
      addLog(r.stopReason === 'quota' ? 'wait' : 'hit', r.stopReason === 'quota'
        ? `一時停止：STEP ${r.steps} ・ API ${r.calls}回。${r.pauseMessage}。時間をおいて「続きから再開」できます`
        : `完了：STEP ${r.steps} ・ API ${r.calls}回`);
      showResult(r, input);
      $('result').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (err) {
      console.error(err);
      const msg = err instanceof E.TraceAbort ? '開始前に中止しました'
        : err instanceof E.TracePause ? `${err.message}。少し時間をおいて、もう一度お試しください`
        : err instanceof E.TraceError ? err.message : '予期しないエラーが発生しました';
      $('prog-title').textContent = '止まりました';
      addLog('err', msg);
      $('error').textContent = msg;
      $('error').hidden = false;
    } finally {
      clearInterval(timer);
      updateMeta(maxSteps);
      $('go').disabled = false;
      $('stop').hidden = true;
      const exportObj = r && current?.r === r ? current.exportObj
        : buildExport({ ...input, time: Date.now() }, r, { options: { maxSteps, branchPct }, error: $('error').hidden ? '' : $('error').textContent });
      sendLog(input, r, exportObj).then((t) => { if (t && current && current.r === r) current.logTime = t; });
    }
  }

  $('form').addEventListener('submit', (e) => run(e));
  for (const id of ['asset', 'address', 'txid']) $(id).addEventListener('change', checkSavedForInput);
  $('address').addEventListener('input', checkSavedForInput);
  $('txid').addEventListener('input', checkSavedForInput);
  $('stop').addEventListener('click', () => {
    if (fetcher) fetcher.stopped = true;
    $('stop').disabled = true;
    addLog('wait', '中止しています…（実行中のリクエストが終わり次第、ここまでの結果を表示します）');
  });
  $('zoom').addEventListener('change', applyZoom);
  $('dl-png').addEventListener('click', exportPng);
  $('dl-csv').addEventListener('click', exportCsv);
  $('dl-json').addEventListener('click', exportJson);
  $('load-json').addEventListener('change', (e) => { loadJsonFile(e.target.files[0]); e.target.value = ''; });
  // ページにJSONファイルをドロップしても再現できる
  document.addEventListener('dragover', (e) => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); });
  document.addEventListener('drop', (e) => {
    const f = e.dataTransfer?.files?.[0];
    if (!f) return;
    e.preventDefault();
    if (/\.json$/i.test(f.name) || f.type === 'application/json') loadJsonFile(f);
  });

  // 使用ライブラリとライセンス
  const closeLibs = () => { $('libs').hidden = true; };
  $('open-libs').addEventListener('click', (e) => {
    e.preventDefault();
    $('lic-self-view').textContent = ($('lic-self') || {}).textContent?.trim() || '';
    $('libs').hidden = false;
    $('libs-close').focus();
  });
  $('libs-close').addEventListener('click', closeLibs);
  $('libs').addEventListener('click', (e) => { if (e.target === $('libs')) closeLibs(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeLibs(); closeSettings(); } });
})();
