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
    exchange: '#4cd4a0', swapsvc: '#3fd0c9', dex: '#6aa8ff', bridgehop: '#6aa8ff', mixer: '#ff6b8b', bridge: '#6aa8ff', contract: '#6aa8ff', service: '#6aa8ff', hub: '#c49bff',
    rest: '#5d6a85', dust: '#5d6a85', limit: '#5d6a85', merged: '#5d6a85', addr: '#3b4a66', chain: '#3b4a66', start: '#f7b733', source: '#6aa8ff',
  };
  const FONT = '"Hiragino Sans","Noto Sans JP","Yu Gothic UI",system-ui,sans-serif';
  const MONO = 'ui-monospace,Menlo,Consolas,monospace';

  let current = null;     // { r, input, elapsed }
  let fetcher = null;

  /* ---------- 金額の表示 ---------- */
  function fmtValue(r, v) {
    if (r.unit === 'usd') return `$${Math.round(v).toLocaleString('en-US')}`;
    if (r.unit === 'xrp') return `${(v / 1e6).toLocaleString('en-US', { maximumFractionDigits: 2 })} XRP`;
    const btc = v / 1e8;
    const s = `${btc.toLocaleString('en-US', { maximumFractionDigits: btc >= 1 ? 4 : 6 })} BTC`;
    return r.usdPerBtc ? `${s}（≈$${Math.round(btc * r.usdPerBtc).toLocaleString('en-US')}）` : s;
  }
  function fmtValueShort(r, v) {
    if (r.unit === 'usd') return `$${Math.round(v).toLocaleString('en-US')}`;
    if (r.unit === 'xrp') return `${(v / 1e6).toLocaleString('en-US', { maximumFractionDigits: 1 })} XRP`;
    const btc = v / 1e8;
    return `${btc.toLocaleString('en-US', { maximumFractionDigits: btc >= 1 ? 3 : 5 })} BTC`;
  }
  const pct = (r, v) => (v / r.total) * 100;
  // トークン・通貨の量（OKLink 等で見比べられるように）。short は図用の短い表示
  function fmtAmt(x, short) {
    const a = Math.abs(x);
    const d = short ? (a >= 1000 ? 2 : a >= 1 ? 4 : 6) : 8;
    return Number(x).toLocaleString('en-US', { maximumFractionDigits: d });
  }
  function edgeAmounts(r, e) {
    const list = Object.entries(e.assets || {}).filter(([, v]) => v > 0);
    if (list.length) return list.sort((a, b) => b[1] - a[1]);
    if (r.unit === 'btc') return [['BTC', e.value / 1e8]];
    if (r.unit === 'xrp') return [['XRP', e.value / 1e6]];
    return [];
  }
  const amountText = (r, e, short) => edgeAmounts(r, e).slice(0, short ? 2 : 4).map(([k, v]) => `${fmtAmt(v, short)} ${k}`).join(' ＋ ');
  // 日時はどの国のブラウザで見ても日本時間（JST）で表示する
  function jst(ms, opt = {}) {
    if (!ms) return '';
    const d = new Date(ms + 9 * 3600e3);
    const p = (n) => String(n).padStart(2, '0');
    const ymd = `${d.getUTCFullYear()}/${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())}`;
    const hm = `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
    if (opt.hm) return hm;
    if (opt.ymd) return ymd;
    return `${ymd} ${hm}`;   // yyyy/mm/dd HH:MM
  }
  // 送金時間の範囲（JST）：yyyy/mm/dd HH:MM〜yyyy/mm/dd HH:MM
  function jstRange(a, b) {
    if (!a) return '';
    if (!b || Math.abs(b - a) < 60e3) return jst(a);
    return `${jst(a)}〜${jst(b)}`;
  }
  const fmtPct = (p) => `${p >= 10 ? p.toFixed(0) : p.toFixed(1)}%`;

  // アドレスの形からチェーンを判定（ブリッジで別チェーンに渡ったノードのリンク用）
  function chainOf(asset, addr) {
    const a = String(addr || '');
    if (/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a)) return 'trx';
    if (/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(a)) return 'xrp';
    if (/^(bc1[02-9ac-hj-np-z]{20,87}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/.test(a)) return 'btc';
    if (/^0x[0-9a-fA-F]{40}$/.test(a)) return 'eth';
    return asset;
  }
  // 送金（線）のトランザクションがどのチェーンのものか：行き先のアドレスの形で判定（ブリッジで渡った先は Tron 等）
  const edgeTx = (e) => (Array.isArray(e.txids) && e.txids[0]) || e.txid || '';
  function txChain(input, e, nodes) {
    const tid = edgeTx(e);
    if (!tid || /^tx:|^dust|^rest/.test(tid)) return '';
    const to = nodes.get ? nodes.get(e.to) : null;
    const fr = nodes.get ? nodes.get(e.from) : null;
    const byAddr = (n) => (n && n.addr ? chainOf(input.asset, n.addr) : '');
    if (/^0x[0-9a-fA-F]{64}$/.test(tid)) return 'eth';
    return byAddr(to) && byAddr(to) !== 'eth' ? byAddr(to) : (byAddr(fr) && byAddr(fr) !== 'eth' ? byAddr(fr) : (input.asset === 'eth' ? '' : input.asset));
  }
  function explorer(asset, addr) {
    asset = chainOf(asset, addr);
    if (asset === 'xrp') return `https://xrpscan.com/account/${addr}`;
    if (asset === 'trx') return `https://tronscan.org/#/address/${addr}`;
    return asset === 'eth' ? `https://eth.blockscout.com/address/${addr}` : `https://mempool.space/address/${addr}`;
  }
  const EXPLORER_NAME = { eth: 'Blockscout', btc: 'mempool', xrp: 'XRPSCAN', trx: 'TRONSCAN' };
  function oklink(asset, addr) {
    asset = chainOf(asset, addr);
    if (asset === 'xrp') return null;   // XRP は XRPSCAN のリンクだけ
    return `https://www.oklink.com/${{ eth: 'eth', btc: 'btc', trx: 'trx' }[asset]}/address/${addr}`;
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
      const inner = edges.filter((e) => chain.includes(e.from) && chain.includes(e.to));
      const ts = inner.flatMap((e) => [e.time, e.time2]).filter(Boolean);
      if (ts.length) { nodes.get(cid).timeFrom = Math.min(...ts); nodes.get(cid).timeTo = Math.max(...ts); }
      edges = edges.filter((e) => !(chain.includes(e.from) && chain.includes(e.to)));
      inEdge.to = cid;
      outEdge.from = cid;
      chain.forEach((c) => nodes.delete(c));
    }
    return { nodes, edges, main };
  }

  /* ---------- グラフ：配置 ---------- */
  const NW = 230, NH = 64, GX = 150, GY = 40, PAD = 24, HEAD = 96;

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
    if (['exchange', 'swapsvc', 'dex', 'mixer', 'bridge', 'service', 'contract', 'hub'].includes(n.kind) && n.label && n.label !== base) return `${base}：${n.label}`;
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
    parts.push(`<text x="${PAD}" y="58" font-size="12" fill="${COLORS.muted}" font-family='${MONO}'>${esc(input.asset.toUpperCase())}  addr ${esc(input.addr)}  tx ${esc(short(input.txid))}  調査 ${esc(jst(input.time || Date.now()))} JST  STEP ${r.steps}  （送金時間は日本時間）</text>`);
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
      parts.push(`<path d="${d}" fill="none" stroke="${color}" stroke-width="${w}" stroke-opacity="${isMain ? 0.95 : 0.6}"${e.bridged ? ' stroke-dasharray="7 5"' : ''}/>`);
      const lbl = fmtPct(pct(r, e.value)) + (e.swapped ? ' ⇄' : '') + (e.bridged ? ' 推定' : '');
      // 送金時間（JST）。何回かに分けた送金は「最初〜最後」
      const when = !e.time ? [] : (e.time2 && Math.abs(e.time2 - e.time) >= 60e3 ? [`${jst(e.time)}〜`, jst(e.time2)] : [jst(e.time)]);
      // ラベルは線の 6割の位置（行き先側）に置く。同じ箱から枝分かれする線のラベルが重ならないように
      const tt = 0.62, ty = 3 * tt * tt - 2 * tt * tt * tt;
      const mx = x2 > x1 ? x1 + (x2 - x1) * tt : (x1 + x2) / 2;
      const my = x2 > x1 ? y1 + (y2 - y1) * ty : (y1 + y2) / 2 + NH / 2;
      const amt = amountText(r, e, true);
      const lines2 = [...(amt ? [amt] : []), ...when];
      const lw = Math.max(lbl.length * 7 + 10, when.length ? 104 : 0, amt.length * 6.2 + 10);
      const lh = 17 + lines2.length * 13;
      // ラベルをクリック：その送金（トランザクション）を OKLink で（右クリックでほかのサイト）
      const txc = txChain(input, e, view.nodes);
      const txa = txc ? XLink.svgAttrs('tx', txc, edgeTx(e)) : '';
      if (txa) parts.push(`<a ${txa}>`);
      parts.push(`<rect x="${mx - lw / 2}" y="${my - 9}" width="${lw}" height="${lh}" rx="4" fill="${COLORS.bg}" opacity="0.9"/>`);
      parts.push(`<text x="${mx}" y="${my + 4}" font-size="11" text-anchor="middle" fill="${isMain ? COLORS.accent : COLORS.muted}">${esc(lbl)}</text>`);
      lines2.forEach((t, k) => parts.push(`<text x="${mx}" y="${my + 17 + k * 13}" font-size="10" text-anchor="middle" fill="${k === 0 && amt ? COLORS.text : COLORS.muted}">${esc(t)}</text>`));
      if (txa) parts.push('</a>');
    }

    // ノード
    for (const n of view.nodes.values()) {
      const p = pos.get(n.id);
      if (!p) continue;
      const isMain = mp.includes(n.id);
      const stroke = isMain && !['exchange', 'swapsvc', 'dex', 'mixer', 'bridge', 'bridgehop', 'hub', 'service', 'contract'].includes(n.kind) ? COLORS.accent : (COLORS[n.kind] || COLORS.addr);
      const title = clip(nodeTitle(n), 24);
      const other = n.addr && chainOf(input.asset, n.addr) !== input.asset ? `${{ trx: 'Tron', eth: 'ETH', btc: 'BTC', xrp: 'XRP' }[chainOf(input.asset, n.addr)] || ''} ` : '';
      const addrLine = n.kind === 'chain' ? `${tiny(n.addr)} → ${tiny(n.lastAddr)}` : (n.addr ? other + short(n.addr) : (n.txid ? `tx ${short(n.txid)}` : ''));
      const shown = n.kind === 'source' ? r.total : n.inValue;   // 送金元は「送った額」を表示
      let val = `${n.kind === 'source' ? '送金 ' : ''}${fmtValueShort(r, shown)}  ${fmtPct(pct(r, shown))}`;
      // 中継をまとめた箱：中の送金時間を「最初〜最後」で（JST）
      const chainTime = n.kind === 'chain' && n.timeFrom ? jstRange(n.timeFrom, n.timeTo) : '';
      // 箱をクリック：OKLink（右クリックでほかのサイト）
      const link = n.addr && n.kind !== 'chain' ? XLink.svgAttrs('address', chainOf(input.asset, n.addr), n.addr) : '';
      if (link) parts.push(`<a ${link}>`);
      parts.push(`<rect x="${p.x}" y="${p.y}" width="${NW}" height="${NH}" rx="8" fill="${COLORS.panel}" stroke="${stroke}" stroke-width="${isMain ? 2.5 : 1.5}"/>`);
      parts.push(`<text x="${p.x + 12}" y="${p.y + 20}" font-size="12.5" font-weight="700" fill="${COLORS[n.kind] && !['addr', 'chain'].includes(n.kind) ? COLORS[n.kind] : COLORS.text}">${esc(title)}</text>`);
      if (addrLine) parts.push(`<text x="${p.x + 12}" y="${p.y + 37}" font-size="11" fill="${COLORS.muted}" font-family='${MONO}'>${esc(addrLine)}</text>`);
      parts.push(`<text x="${p.x + 12}" y="${p.y + 54}" font-size="11.5" fill="${COLORS.text}">${esc(val)}</text>`);
      if (chainTime) {
        parts.push(`<text x="${p.x + NW / 2}" y="${p.y + NH + 14}" font-size="9.5" text-anchor="middle" fill="${COLORS.muted}">送金 ${esc(chainTime)}</text>`);
      }
      if (link) parts.push('</a>');
    }
    parts.push('</svg>');
    return parts.join('');
  }


  /* ---------- ブリッジの届け先への入金の様子（チェーンをまたいだ推定の判断材料） ---------- */
  // 金額がほぼ同じ（±1%）入金のまとまり（3件以上）
  function amountClusters(list) {
    const xs = list.filter((f) => f.amt > 0).sort((a, b) => a.amt - b.amt);
    const out = [];
    let cur = [];
    for (const f of xs) {
      if (cur.length && f.amt > cur[0].amt * 1.01) { if (cur.length >= 3) out.push(cur); cur = []; }
      cur.push(f);
    }
    if (cur.length >= 3) out.push(cur);
    return out.sort((a, b) => b.length - a.length);
  }
  function analyzeBridge(v) {
    const m = v.match;
    const total = v.inflows.reduce((x, f) => x + f.usd, 0);
    const same = m ? v.inflows.filter((f) => f.from === m.from) : [];
    const clusters = amountClusters(v.inflows);
    const similar = m ? v.inflows.filter((f) => f.txid !== m.txid && f.usd >= m.usd * 0.5 && f.usd <= m.usd * 2) : [];
    const suspicious = same.length >= 3 || clusters.length > 0 || similar.length >= 2;
    return { total, same, clusters, similar, suspicious };
  }
  function renderBridgeView(v) {
    const a = analyzeBridge(v);
    const W = 920, X0 = 70, X1 = W - 30, Y0 = 86, Y1 = 246;
    const max = Math.max(1, ...v.inflows.map((f) => f.usd));
    const fmtT = (t) => `${jst(t)} JST`;
    const money = (x) => `$${Math.round(x).toLocaleString('en-US')}`;
    const lines = [];
    lines.push([`期間：${fmtT(v.from)} 〜 ${fmtT(v.to)}（ブリッジへの送金の前後）・入金 ${v.inflows.length}件・合計 約${money(a.total)}`, COLORS.text]);
    lines.push(v.match
      ? [`推定した到着：${fmtT(v.match.time)}（送金の${v.match.delayMin}分後）${v.match.amt.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${v.match.sym}・送り元 ${short(v.match.from)}`, COLORS.exchange]
      : ['送金後の時間内に、金額の近い入金は見つかりませんでした', COLORS.accent]);
    if (v.match) lines.push([`同じ送り元（${short(v.match.from)}・ブリッジの払い出し元とみられる）からの入金：${a.same.length}件・合計 約${money(a.same.reduce((x, f) => x + f.usd, 0))}`, COLORS.text]);
    for (const c of a.clusters.slice(0, 3)) {
      lines.push([`ほぼ同じ金額（±1%）の入金：約${Math.round(c[0].amt).toLocaleString('en-US')} ${c[0].sym} × ${c.length}件（${fmtT(c.map((f) => f.time).sort()[0])} ごろから）`, COLORS.accent]);
    }
    if (a.suspicious) {
      lines.push(['→ 短い期間に、同じ払い出し元から似た金額の入金が繰り返し届いています。', COLORS.hub]);
      lines.push(['   複数の資金（被害金）を集める「集約アドレス」の可能性があります（判断材料の一つで、断定はできません）。', COLORS.hub]);
    }
    const small = v.inflows.filter((f) => f.usd < Math.max(10, (v.match?.usd || 0) * 0.01) && !(v.match && f.txid === v.match.txid)).length;
    if (small) lines.splice(1, 0, [`（$${Math.round(Math.max(10, (v.match?.usd || 0) * 0.01)).toLocaleString('en-US')} 未満のごく少額の入金 ${small}件は図から省いています）`, COLORS.muted]);
    const H = Y1 + 46 + lines.length * 20 + 14;
    const p = [];
    p.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family='${FONT}'>`);
    p.push(`<rect width="${W}" height="${H}" fill="${COLORS.bg}"/>`);
    p.push(`<text x="20" y="28" font-size="15" font-weight="700" fill="${COLORS.text}">ブリッジの届け先への入金の様子 <tspan fill="${COLORS.muted}" font-size="12" font-weight="400">（${esc(v.bridge)} → ${esc(v.chainName)}）</tspan></text>`);
    p.push(`<text x="20" y="48" font-size="11.5" fill="${COLORS.muted}" font-family='${MONO}'>${esc(v.dest)}</text>`);
    // 入金を到着順に等間隔で並べる（同じ時刻に固まっても1件ずつ見えるように）。ブリッジへの送金の位置に区切り線
    // ごく少額の入金（手数料用の TRX・スパム等）は図から省く（件数は文で示す）
    const floor = Math.max(10, (v.match?.usd || 0) * 0.01);
    let items = v.inflows.filter((f) => f.usd >= floor || (v.match && f.txid === v.match.txid)).sort((x, y) => x.time - y.time);
    if (items.length > 80) items = items.slice().sort((x, y) => Math.abs(x.time - v.sendTime) - Math.abs(y.time - v.sendTime)).slice(0, 80).sort((x, y) => x.time - y.time);
    const sendIdx = items.filter((f) => f.time < v.sendTime).length;
    const slots = items.length + 1;
    const slot = (X1 - X0) / Math.max(slots, 1);
    const bw = Math.max(3, Math.min(26, slot * 0.6));
    const xAt = (i) => X0 + slot * (i + (i >= sendIdx ? 1 : 0)) + slot / 2;
    p.push(`<line x1="${X0}" y1="${Y1}" x2="${X1}" y2="${Y1}" stroke="${COLORS.line}"/>`);
    p.push(`<text x="${X0 - 8}" y="${Y0 + 4}" font-size="10.5" text-anchor="end" fill="${COLORS.muted}">${esc(money(max))}</text>`);
    p.push(`<line x1="${X0}" y1="${Y0}" x2="${X1}" y2="${Y0}" stroke="${COLORS.line}" stroke-dasharray="2 4"/>`);
    const xs = X0 + slot * sendIdx + slot / 2;
    p.push(`<line x1="${xs}" y1="${Y0 - 8}" x2="${xs}" y2="${Y1}" stroke="${COLORS.bridge}" stroke-dasharray="5 4"/>`);
    p.push(`<text x="${xs + 4}" y="${Y0 - 10}" font-size="10.5" fill="${COLORS.bridge}">ブリッジへ送金 ${esc(fmtT(v.sendTime))}</text>`);
    const hm = (t) => jst(t, { hm: true });
    const md = (t) => jst(t, { ymd: true });
    const every = Math.max(1, Math.ceil(34 / slot));
    const kfmt = (x) => (x >= 1e6 ? `${(x / 1e6).toFixed(2)}M` : x >= 1e3 ? `${(x / 1e3).toFixed(1)}k` : x.toFixed(x >= 10 ? 0 : 2));
    items.forEach((f, i) => {
      const x = xAt(i), h = Math.max(2, (f.usd / max) * (Y1 - Y0));
      const isM = v.match && f.txid === v.match.txid;
      const col = isM ? COLORS.exchange : (v.match && f.from === v.match.from ? COLORS.accent : COLORS.muted);
      p.push(`<rect x="${(x - bw / 2).toFixed(1)}" y="${(Y1 - h).toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="${col}" opacity="${isM ? 1 : 0.85}"><title>${esc(`${fmtT(f.time)}  ${f.amt} ${f.sym}  from ${f.from}`)}</title></rect>`);
      if (items.length <= 30) p.push(`<text x="${x}" y="${Y1 - h - 4}" font-size="10" text-anchor="middle" fill="${isM ? COLORS.exchange : COLORS.muted}">${esc(kfmt(f.amt))}</text>`);
      if (isM) p.push(`<text x="${x}" y="${Y1 - h - (items.length <= 30 ? 16 : 4)}" font-size="10.5" font-weight="700" text-anchor="middle" fill="${COLORS.exchange}">推定到着</text>`);
      const newDay = i === 0 || md(items[i - 1].time) !== md(f.time);
      if (i % every === 0 || newDay) {
        p.push(`<text x="${x}" y="${Y1 + 14}" font-size="10" text-anchor="middle" fill="${COLORS.muted}">${esc(hm(f.time))}</text>`);
        if (newDay) p.push(`<text x="${x}" y="${Y1 + 27}" font-size="10" text-anchor="middle" fill="${COLORS.muted}">${esc(md(f.time))}</text>`);
      }
    });
    if (!items.length) p.push(`<text x="${(X0 + X1) / 2}" y="${(Y0 + Y1) / 2}" font-size="12" text-anchor="middle" fill="${COLORS.muted}">この期間の入金はありません</text>`);
    // 凡例
    const lg = [[COLORS.exchange, '推定した到着'], [COLORS.accent, '同じ送り元からの入金'], [COLORS.muted, 'その他の入金']];
    lg.forEach(([c, t], i) => { const lx = X1 - 360 + i * 125; p.push(`<rect x="${lx}" y="${Y0 - 30}" width="10" height="10" fill="${c}"/><text x="${lx + 14}" y="${Y0 - 21}" font-size="10.5" fill="${COLORS.muted}">${esc(t)}</text>`); });
    lines.forEach(([t, c], i) => p.push(`<text x="20" y="${Y1 + 46 + i * 20}" font-size="12.5" fill="${c}">${esc(t)}</text>`));
    p.push('</svg>');
    return p.join('');
  }
  function showBridgeViews(r) {
    const vs = r.bridges || [];
    current.bridgeSvgs = vs.map(renderBridgeView);
    $('bridges').hidden = !vs.length;
    $('bridges').innerHTML = vs.length
      ? `<h2>ブリッジの先（推定）</h2><p class="hop-lead">ブリッジの送金記録に書かれた届け先で、送金の後に届いた金額の近い入金を「到着」と推定しています。図の点線の線（推定）はこの推定でつないだものです。届け先にほかの入金が多い場合は、下の図がアドレスを判断する材料になります。</p>`
        + current.bridgeSvgs.map((svg) => `<div class="bridge-view">${svg}</div>`).join('')
      : '';
  }

  /* ---------- 結果の表示 ---------- */
  function showResult(r, input) {
    const goal = r.goal;
    const replayNote = current.pastFrom ? `過去に同じ入力の調査がありました。${jst(current.pastFrom * 1000)} JST の調査結果を再現しています（APIは呼んでいません）・`
      : current.replayed ? `保存データから再現（${jst(input.time)} JST の調査・APIは呼んでいません）・` : '';
    const refresh = current.pastFrom ? ' <button type="button" class="linkish" data-refresh>最新の状態で調べ直す</button>' : '';
    const stopNote = r.stopReason === 'steps' ? '・ステップ上限に達したため、一部は未追跡です'
      : r.stopReason === 'user' ? '・中止したため、一部は未追跡です'
      : r.stopReason === 'quota' ? '・無料APIの上限に達したため、途中結果です' : '';
    $('verdict').className = goal ? '' : 'none';
    $('verdict').innerHTML = goal
      ? `<div class="v-main">主な行き先：${esc(goal.name)}（${fmtPct(goal.pct)}・${esc(fmtValue(r, goal.value))}）</div>`
        + `<div class="v-cats">${r.categories.map((c) => `<span><i style="background:${COLORS[c.kind] || '#5d6a85'}"></i>${esc(c.name)} ${fmtPct(c.pct)}</span>`).join('')}</div>`
        + `<div class="v-sub">${esc(replayNote)}STEP ${r.steps} ・ API ${r.calls}回 ・ ${esc(current.elapsed)}${esc(stopNote)}${refresh}</div>`
      : `<div class="v-main">主な行き先は特定できませんでした</div><div class="v-sub">${esc(replayNote)}STEP ${r.steps} ・ API ${r.calls}回 ・ ${esc(current.elapsed)}${esc(stopNote)}${refresh}</div>`;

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
      + `<td class="num">${esc(fmtValueShort(r, n.inValue))}<br><small>${fmtPct(pct(r, n.inValue))}</small>${(() => { const sum = {}; for (const e of r.edges.filter((x) => x.to === n.id)) for (const [k, v] of edgeAmounts(r, e)) sum[k] = (sum[k] || 0) + v; const t = Object.entries(sum).map(([k, v]) => `${fmtAmt(v)} ${k}`).join('<br>'); return t ? `<br><small class="amt">${t}</small>` : ''; })()}</td>`
      + `<td class="links">${XLink.html('address', chainOf(input.asset, n.addr), n.addr, `アドレス（${XLink.name(chainOf(input.asset, n.addr))}）`)}`
      + `${(() => {
        // 受け取った送金・出ていった送金（金額つき）。2つを開いて金額を見比べれば、どれだけ移動したか確かめられる
        const nm = new Map(r.nodes.map((m) => [m.id, m]));
        const one = (e, head) => {
          const c = e && txChain(input, e, nm);
          if (!c) return '';
          const more = (e.txids || []).length > 1 ? `（ほか${e.txids.length - 1}件）` : '';
          return `<br><span class="txl">${head}：${XLink.html('tx', c, edgeTx(e), amountText(r, e, false) || 'トランザクション')}${more}</span>`;
        };
        const inE = r.edges.filter((x) => x.to === n.id && edgeTx(x)).sort((a, b) => b.value - a.value)[0];
        const outs = r.edges.filter((x) => x.from === n.id && edgeTx(x)).sort((a, b) => b.value - a.value);
        return one(inE, '受け取った送金') + outs.slice(0, 3).map((e) => one(e, '出ていった送金')).join('') + (outs.length > 3 ? `<br><small>出ていった送金はほか${outs.length - 3}方向</small>` : '');
      })()}</td></tr>`).join('');
    showBridgeViews(r);
    const crossed = (r.bridges || []).filter((v) => v.match);
    if (crossed.length) {
      $('verdict').insertAdjacentHTML('beforeend', crossed.map((v) => `<div class="v-sub">⇢ ブリッジ（${esc(v.bridge)}）で ${esc(v.chainName)} の ${esc(E.short(v.dest))} に渡った先を、推定で追跡しました（送金の${v.match.delayMin}分後に到着）。届け先への入金の様子を結果の最後に表示しています。</div>`).join(''));
    }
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

  // 図の下にブリッジの届け先の図を並べた1枚のSVG
  function composedSvg() {
    const svgs = [current.svg, ...(current.bridgeSvgs || [])];
    const size = (x) => { const d = new DOMParser().parseFromString(x, 'image/svg+xml').documentElement; return [Number(d.getAttribute('width')), Number(d.getAttribute('height'))]; };
    if (svgs.length === 1) return current.svg;
    const dims = svgs.map(size);
    const W = Math.max(...dims.map((d) => d[0])), H = dims.reduce((x, d) => x + d[1] + 10, -10);
    let y = 0;
    const body = svgs.map((x, i) => { const out = x.replace('<svg ', `<svg x="0" y="${y}" `); y += dims[i][1] + 10; return out; }).join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><rect width="${W}" height="${H}" fill="${COLORS.bg}"/>${body}</svg>`;
  }
  function exportPng() {
    if (!current?.svg) return;
    const svgText = composedSvg();
    const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml').documentElement;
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
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgText)}`;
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
    const unit = r.unit === 'usd' ? 'USD' : r.unit === 'xrp' ? 'XRP' : 'BTC';
    const head = ['from_address', 'from_kind', 'to_address', 'to_kind', 'to_label', `value_${unit}`, 'pct_of_input', 'tx_count', 'txids', 'first_time_utc', 'assets'];
    const lines = [head.join(',')];
    for (const e of r.edges) {
      const a = byId.get(e.from), b = byId.get(e.to);
      const v = r.unit === 'usd' ? e.value.toFixed(2) : r.unit === 'xrp' ? (e.value / 1e6).toFixed(6) : (e.value / 1e8).toFixed(8);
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
      bridges: r.bridges || [],
    } : null;
    return {
      format: FORMAT,
      version: 1,
      engine: E.VERSION,   // 追跡の仕組みの版（過去ログの再現は同じ版だけ）
      savedAt: Math.floor((input.time || Date.now()) / 1000),   // unixtime（秒）
      input: { asset: input.asset, addr: input.addr, txid: input.txid },
      options: extra.options || null,
      elapsed: extra.elapsed || '',
      error: extra.error || '',
      result: keep,
    };
  }

  // ログ送信（api/log.php があるときだけ保存される）。保存した unixtime を返す
  // cachedFrom: 過去ログの結果を再現したときの元の日時（このときはログの行だけ残し、詳細JSONは送らない）
  async function sendLog(input, r, exportObj, cachedFrom = 0, errorText = '') {
    const reached = r && r.goal && r.goal.kind !== 'limit';
    const goalNode = reached && r.mainPath.length ? r.nodes.find((n) => n.id === r.mainPath[r.mainPath.length - 1]) : null;
    const goalAddr = goalNode ? (goalNode.addr || (goalNode.txid ? `tx:${goalNode.txid}` : '')) : '';
    const payload = {
      asset: input.asset,
      address: input.addr,
      txid: input.txid,
      result: !r ? 'エラー' : r.stopReason === 'quota' ? (reached ? '途中（API上限）・到達先あり' : '途中（API上限）') : reached ? '到達先あり' : '不明',
      steps: r ? r.steps : '',
      goal_address: goalAddr,
      goal_info: r ? r.summary.slice(0, 3).map((s) => `${s.name} ${fmtPct(s.pct)}`).join(' / ') : (errorText ? `エラー：${errorText}` : ''),
      ...(cachedFrom ? { cached_from: cachedFrom } : { result_json: exportObj }),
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
  const KINDS = ['source', 'start', 'addr', 'exchange', 'swapsvc', 'dex', 'bridgehop', 'mixer', 'bridge', 'service', 'hub', 'contract', 'rest', 'dust', 'limit', 'merged', 'other'];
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
        time: num(e.time) || null, time2: num(e.time2) || null, assets: cleanAssets(e.assets), swapped: !!e.swapped,
        bridged: !!e.bridged, note: str(e.note, 200),
      }))
      .filter((e) => ids.has(e.from) && ids.has(e.to));
    const total = num(r0.total);
    if (!(total > 0) || !nodes.length) throw new Error('JSONの中身が正しくありません');
    const summary = (Array.isArray(r0.summary) ? r0.summary : []).slice(0, 500).map((g) => cleanGroup(g, ids)).filter(Boolean);
    const r = {
      total, unit: ['btc', 'xrp'].includes(r0.unit) ? r0.unit : 'usd', usdPerBtc: num(r0.usdPerBtc),
      steps: num(r0.steps), calls: num(r0.calls),
      stopReason: ['done', 'steps', 'user', 'quota'].includes(r0.stopReason) ? r0.stopReason : 'done',
      pauseMessage: str(r0.pauseMessage, 300),
      sourceId: ids.has(str(r0.sourceId, 200)) ? str(r0.sourceId, 200) : nodes[0].id,
      startId: str(r0.startId, 200),
      nodes, edges, summary,
      categories: (Array.isArray(r0.categories) ? r0.categories : []).slice(0, 20).map((c) => ({ kind: kindOf(c?.kind), name: str(c?.name, 100), pct: num(c?.pct) })),
      goal: cleanGroup(r0.goal, ids),
      mainPath: (Array.isArray(r0.mainPath) ? r0.mainPath : []).map((x) => str(x, 200)).filter((x) => ids.has(x)),
      bridges: (Array.isArray(r0.bridges) ? r0.bridges : []).slice(0, 10).map((v) => ({
        bridge: str(v?.bridge, 120), bridgeAddr: str(v?.bridgeAddr, 120), srcTx: str(v?.srcTx, 100), sendTime: num(v?.sendTime),
        chain: str(v?.chain, 20), chainName: str(v?.chainName, 60), dest: str(v?.dest, 120), sym: str(v?.sym, 20),
        minAmt: num(v?.minAmt), sentUsd: num(v?.sentUsd), from: num(v?.from), to: num(v?.to),
        match: v?.match && typeof v.match === 'object' ? { txid: str(v.match.txid, 100), time: num(v.match.time), amt: num(v.match.amt), sym: str(v.match.sym, 20), usd: num(v.match.usd), from: str(v.match.from, 120), ratio: num(v.match.ratio), delayMin: num(v.match.delayMin) } : null,
        inflows: (Array.isArray(v?.inflows) ? v.inflows : []).slice(0, 400).map((f) => ({ txid: str(f?.txid, 100), time: num(f?.time), amt: num(f?.amt), sym: str(f?.sym, 20), usd: num(f?.usd), from: str(f?.from, 120) })),
      })).filter((v) => v.dest && v.to > v.from),
    };
    const assetOf = (a) => (['btc', 'xrp', 'trx'].includes(a) ? a : 'eth');
    const input = {
      asset: assetOf(o.input?.asset),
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
  const RESUME_WAIT = { eth: 70, btc: 120, xrp: 70, trx: 120 };   // 上限に達したあと、再開できるまでの目安（秒）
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
  // アドレスの形から暗号資産を判定（選択と違えば自動で切り替える）
  function detectAsset(addr) {
    if (/^0x[0-9a-fA-F]{40}$/.test(addr)) return 'eth';
    if (/^(bc1[02-9ac-hj-np-z]{20,87}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/.test(addr)) return 'btc';
    if (/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(addr)) return 'trx';
    if (/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(addr)) return 'xrp';
    return null;
  }
  const ASSET_LABEL = { eth: 'Ethereum', btc: 'Bitcoin', trx: 'Tron', xrp: 'XRP' };
  function readInput() {
    const addr = $('address').value.trim();
    let asset = $('asset').value;
    // テザー（USDT）はアドレスの形で Ethereum か Tron として扱う（途中の追跡の保存・再開も同じキーになる）
    if (asset === 'usdt') { const d = detectAsset(addr); asset = d === 'trx' ? 'trx' : 'eth'; }
    return { asset, addr, txid: $('txid').value.trim() };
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
      const html = `<div><strong>途中の追跡があります</strong>（STEP ${saved.state.steps} まで・残り ${saved.state.queue.length} 件・${esc(jst(saved.savedAt))} JST）<br>`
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


  /* ---------- 過去ログ：同じ入力の調査があれば、その結果をすぐに再現する（APIは呼ばない） ---------- */
  // 使うのは、最後まで追跡した結果（途中で止まったもの・エラーは除く）で、追跡の設定（ステップ数・分岐の割合）が同じもの
  async function lookupPast(input, maxSteps, branchPct) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 6000);
      let j;
      try {
        const res = await fetch('api/lookup.php', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ asset: input.asset, address: input.addr, txid: input.txid }), signal: ctrl.signal });
        if (!res.ok) return null;
        j = await res.json();
      } finally { clearTimeout(t); }
      for (const h of Array.isArray(j?.hits) ? j.hits : []) {
        try {
          const o = h.json;
          if (o?.engine !== E.VERSION) continue;   // 追跡の仕組みが変わる前の結果は使わない（新しい仕組みで調べ直す）
          if (Number(o?.options?.maxSteps) !== maxSteps || Number(o?.options?.branchPct) !== branchPct) continue;
          const d = sanitizeExport(o);
          if (!['done', 'steps'].includes(d.r.stopReason) || d.input.asset !== input.asset) continue;
          return { ...d, obj: o, time: Number(h.time) || d.savedAt };
        } catch (_) { /* 壊れたファイルは使わない */ }
      }
    } catch (_) { /* 保存先がない（GitHub Pages 等）・通信エラー → ふつうに追跡 */ }
    return null;
  }
  let forceFresh = false;
  $('verdict').addEventListener('click', (e) => {
    if (!e.target.closest('[data-refresh]') || $('go').disabled) return;
    forceFresh = true;
    run(null);
  });


  /* ---------- トランザクションIDだけで始める：送金先を取引から読み取る ---------- */
  const CHAIN_LABEL = { eth: 'Ethereum', btc: 'Bitcoin', trx: 'Tron', xrp: 'XRP' };
  let resolvedNote = '';
  function candText(c) {
    const a = Object.entries(c.assets || {}).map(([k, v]) => `${Number(v).toLocaleString('en-US', { maximumFractionDigits: 6 })} ${k}`).join(' ＋ ');
    return `${a}${c.usd > 0 ? `（約$${Math.round(c.usd).toLocaleString('en-US')}）` : ''}`;
  }
  // 送金先を決めて入力欄に入れる（暗号資産の選択もそのチェーンに合わせる。テザー選択中で Ethereum／Tron ならそのまま）
  function applyRecipient(chain, c, how) {
    $('address').value = c.addr;
    if (!($('asset').value === 'usdt' && (chain === 'eth' || chain === 'trx'))) $('asset').value = chain;
    resolvedNote = `送金先 ${c.addr}${c.label ? `（${c.label}）` : ''} を、${CHAIN_LABEL[chain]} の取引から${how}`;
  }
  // 送金先が空欄のとき：取引を調べる。候補が1つなら自動で入れて true、複数なら選択肢を出して false
  async function resolveFromTx() {
    const txid = $('txid').value.trim();
    $('pick').hidden = false;
    $('pick').innerHTML = '<p>トランザクションIDから送金先を読み取っています…</p>';
    $('error').hidden = true;
    $('go').disabled = true;
    let res;
    try {
      const sel = $('asset').value === 'usdt' ? 'eth' : $('asset').value;
      res = await E.recipients({ asset: sel, txid });
    } catch (err) {
      console.error(err);
      $('pick').hidden = true;
      $('error').textContent = err instanceof E.TraceError || err instanceof E.TracePause ? err.message : '送金先を読み取れませんでした。送金先アドレスを入力してください';
      if (err?.info?.notFound) {
        const t = encodeURIComponent(txid);
        $('error').insertAdjacentHTML('beforeend', `<div class="err-links">どのチェーンか確認：<a href="https://bscscan.com/tx/${t}" target="_blank" rel="noopener">BscScan（BNB Chain）で開く</a><a href="https://blockscout.com/" target="_blank" rel="noopener">Blockscout のマルチチェーン検索（IDを貼り付け）</a></div>`);
      }
      $('error').hidden = false;
      return false;
    } finally {
      $('go').disabled = false;
    }
    const main = res.candidates.filter((c) => !c.change);
    if (main.length === 1) {
      applyRecipient(res.asset, main[0], '読み取りました');
      $('pick').hidden = true;
      return true;
    }
    // 候補が複数：選んでもらう（Bitcoin の「送金先とおつり」、一括送金など）
    const list = main.length ? res.candidates : res.candidates;
    $('pick').innerHTML = `<p><strong>${esc(CHAIN_LABEL[res.asset])} の取引</strong>に送金先の候補が ${list.length} つあります。追跡したい送金先を選んでください。`
      + `${res.asset === 'btc' ? '（Bitcoin では、本当の送金先と、送り主へ戻る「おつり」が並ぶのがふつうです。きりのいい金額の方が送金先であることが多いです）' : ''}</p><ul>`
      + list.map((c, i) => `<li class="${c.change ? 'change' : ''}"><span class="addr">${esc(c.addr)}${c.label ? `<br><small>${esc(c.label)}</small>` : ''}</span>`
        + `<span class="amt">${esc(candText(c))}</span>${c.note ? `<span class="note">${esc(c.note)}</span>` : ''}`
        + `<button type="button" class="secondary" data-pick="${i}">これを追跡</button></li>`).join('') + '</ul>';
    $('pick').onclick = (ev) => {
      const b = ev.target.closest('button[data-pick]');
      if (!b || $('go').disabled) return;
      applyRecipient(res.asset, list[Number(b.dataset.pick)], '選んで入れました');
      $('pick').hidden = true;
      run(null);
    };
    return false;
  }

  async function run(e, saved = null) {
    if (e) e.preventDefault();
    if ($('go').disabled) return;
    if (!saved && !resolvedNote) $('pick').hidden = true;
    // 送金先が空欄：トランザクションIDから読み取る
    if (!saved && !$('address').value.trim()) {
      if (!$('txid').value.trim()) { $('error').textContent = 'トランザクションIDを入力してください'; $('error').hidden = false; return; }
      if (!(await resolveFromTx())) return;
    }
    const fromTx = resolvedNote;
    resolvedNote = '';
    let switched = '';
    // 「テザー（USDT）」：アドレスの形で Ethereum 版（ERC-20）か Tron 版（TRC-20）かを決める（選択はそのまま）
    let usdtAs = '';
    if (!saved && $('asset').value === 'usdt') {
      const det = detectAsset($('address').value.trim());
      if (det !== 'eth' && det !== 'trx') {
        $('error').textContent = 'テザー（USDT）は、Ethereum（0x で始まる）か Tron（T で始まる）の送金先アドレスを入力してください。BNB Chain（BSC）など、ほかのチェーンの USDT には対応していません。';
        $('error').hidden = false;
        return;
      }
      usdtAs = det;
    } else if (!saved) {
      const det = detectAsset($('address').value.trim());
      if (det && det !== $('asset').value) {
        switched = `アドレスの形が ${ASSET_LABEL[det]} なので、暗号資産を「${ASSET_LABEL[$('asset').value]}」から「${ASSET_LABEL[det]}」に切り替えました`;
        $('asset').value = det;
      }
    }
    const input = readInput();
    let errorText = '';
    // ロック中は画面の値に関係なく既定値で動かす
    const maxIn = currentSettings().maxSteps;
    let maxSteps = maxIn;
    let branchPct = currentSettings().branchPct;
    if (saved) {
      branchPct = saved.branchPct;                     // 分岐の割合は最初の設定のまま
      maxSteps = saved.reason === 'steps' ? saved.state.steps + maxIn : Math.max(saved.maxSteps, saved.state.steps + 1);
    }

    const fresh = forceFresh;
    forceFresh = false;
    if (!saved && !fresh) {
      $('go').disabled = true;
      const past = await lookupPast(input, maxSteps, branchPct);
      $('go').disabled = false;
      if (past) {
        current = { r: past.r, input: { ...past.input, time: past.time * 1000 }, elapsed: past.elapsed || '-', replayed: true, pastFrom: past.time, exportObj: { ...past.obj, savedAt: past.time }, logTime: past.time };
        $('error').hidden = true;
        $('progress').hidden = true;
        $('resume').hidden = true;
        showResult(past.r, current.input);
        $('result').scrollIntoView({ behavior: 'smooth', block: 'start' });
        sendLog(input, past.r, null, past.time);   // ログの行だけ残す（詳細JSONは保存しない）
        return;
      }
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

    if (fromTx) addLog('info', fromTx);
    if (switched) addLog('wait', switched);
    if (usdtAs) addLog('info', usdtAs === 'eth' ? 'テザー（USDT）を Ethereum 上の ERC-20 として追跡します（送られた後に ETH 等へ替えられた分も追います）' : 'テザー（USDT）を Tron 上の TRC-20 として追跡します（送られた後に TRX 等へ替えられた分も追います）');
    addLog('info', {
      eth: 'Blockscout の無料公開API を、このブラウザ（あなたのIP）から直接呼びます（約2.5回/秒）',
      btc: 'mempool.space の無料公開API を、このブラウザ（あなたのIP）から直接呼びます',
      xrp: 'XRP Ledger の公開サーバー（xrplcluster.com）と XRPSCAN を、このブラウザ（あなたのIP）から直接呼びます',
      trx: 'TronGrid の無料公開API（キーなし）を、このブラウザ（あなたのIP）から直接呼びます（約0.7回/秒。回数制限に当たったら、待ち時間と間隔を広げながら粘ります）',
    }[input.asset]);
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
      if (err?.info?.notFound && input.asset === 'eth') {
        const tx = encodeURIComponent(input.txid.trim());
        $('error').insertAdjacentHTML('beforeend', `<div class="err-links">どのチェーンか確認：<a href="https://bscscan.com/tx/${tx}" target="_blank" rel="noopener">BscScan（BNB Chain）で開く</a>`
          + `<a href="https://blockscout.com/" target="_blank" rel="noopener">Blockscout のマルチチェーン検索（IDを貼り付け）</a></div>`);
      }
      $('error').hidden = false;
      errorText = msg;
    } finally {
      clearInterval(timer);
      updateMeta(maxSteps);
      $('go').disabled = false;
      $('stop').hidden = true;
      const exportObj = r && current?.r === r ? current.exportObj
        : buildExport({ ...input, time: Date.now() }, r, { options: { maxSteps, branchPct }, error: errorText });
      sendLog(input, r, exportObj, 0, errorText).then((t) => { if (t && current && current.r === r) current.logTime = t; });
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
