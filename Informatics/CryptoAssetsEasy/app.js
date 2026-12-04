'use strict';

/* =========================================================
 *  俺の暗号資産、どこ行った？
 *  入力したトランザクションを STEP 1 として、資金の流れを
 *  最大 MAX_STEPS まで追跡し、終着点が推測できれば図にする。
 * ========================================================= */

const MAX_STEPS = 3;
// 入力がこれ以上ある取引は「取引所などの入金集約」とみなす
const CONSOLIDATION_INPUTS = 20;
// 取引数がこれ以上あるアドレスは「取引所・サービス」とみなす
const SERVICE_TX_COUNT = 10000;

const ASSETS = {
  btc:      { label: 'Bitcoin (BTC)',            kind: 'mempool',    api: 'https://mempool.space/api',            explorer: 'https://mempool.space',         symbol: 'BTC',  decimals: 8 },
  eth:      { label: 'Ethereum (ETH)',           kind: 'evm',        api: 'https://eth.blockscout.com/api/v2',    explorer: 'https://eth.blockscout.com',    symbol: 'ETH',  decimals: 18 },
  usdt_trc: { label: 'USDT (TRON / TRC-20)',     kind: 'tron',       api: 'https://api.trongrid.io',              explorer: 'https://tronscan.org/#',        symbol: 'USDT', decimals: 6, token: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t' },
  usdt_eth: { label: 'USDT (Ethereum / ERC-20)', kind: 'evm-token',  api: 'https://eth.blockscout.com/api/v2',    explorer: 'https://eth.blockscout.com',    symbol: 'USDT', decimals: 6, token: '0xdAC17F958D2ee523a2206206994597C13D831ec7' },
  usdc_eth: { label: 'USDC (Ethereum / ERC-20)', kind: 'evm-token',  api: 'https://eth.blockscout.com/api/v2',    explorer: 'https://eth.blockscout.com',    symbol: 'USDC', decimals: 6, token: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' },
  ltc:      { label: 'Litecoin (LTC)',           kind: 'mempool',    api: 'https://litecoinspace.org/api',        explorer: 'https://litecoinspace.org',     symbol: 'LTC',  decimals: 8 },
  doge:     { label: 'Dogecoin (DOGE)',          kind: 'blockcypher',api: 'https://api.blockcypher.com/v1/doge/main', explorer: 'https://blockchair.com/dogecoin', symbol: 'DOGE', decimals: 8 },
  pol:      { label: 'Polygon (POL)',            kind: 'evm',        api: 'https://polygon.blockscout.com/api/v2',explorer: 'https://polygon.blockscout.com',symbol: 'POL',  decimals: 18 },
  base:     { label: 'Base (ETH)',               kind: 'evm',        api: 'https://base.blockscout.com/api/v2',   explorer: 'https://base.blockscout.com',   symbol: 'ETH',  decimals: 18 },
  arb:      { label: 'Arbitrum One (ETH)',       kind: 'evm',        api: 'https://arbitrum.blockscout.com/api/v2', explorer: 'https://arbitrum.blockscout.com', symbol: 'ETH', decimals: 18 },
};

/* ---------- 共通ユーティリティ ---------- */

class UserError extends Error {}

async function getJSON(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  let res;
  try {
    res = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
  } catch (e) {
    throw new UserError('ブロックチェーンAPIに接続できませんでした。時間をおいて再度お試しください。');
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 404 || res.status === 400 || res.status === 422) return null;
  if (res.status === 429) throw new UserError('APIが混雑しています（回数制限）。1分ほど待ってから再度お試しください。');
  if (!res.ok) throw new UserError(`APIエラー（${res.status}）が発生しました。時間をおいて再度お試しください。`);
  return res.json();
}

function qs(params) {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
}

// 整数文字列（最小単位）を小数表記へ
function formatUnits(raw, decimals) {
  let s = String(raw ?? '0').replace(/^-/, '');
  if (!/^\d+$/.test(s)) return s;
  s = s.padStart(decimals + 1, '0');
  const int = s.slice(0, s.length - decimals).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  let frac = s.slice(s.length - decimals).replace(/0+$/, '');
  if (frac.length > 6) frac = frac.slice(0, 6);
  return frac ? `${int}.${frac}` : int;
}

function fmtTime(ms) {
  if (!ms) return '未承認';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const sameAddr = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/* =========================================================
 *  UTXO 系（BTC / LTC / DOGE）
 *  出力が「どの取引で使われたか」を辿るので精度が高い
 * ========================================================= */

const mempoolAdapter = {
  async getTx(a, txid) {
    const t = await getJSON(`${a.api}/tx/${txid}`);
    if (!t) return null;
    return {
      txid: t.txid,
      time: t.status?.block_time ? t.status.block_time * 1000 : null,
      inputCount: t.vin.length,
      ins: t.vin.map((v) => v.prevout?.scriptpubkey_address).filter(Boolean),
      outs: t.vout.map((o) => ({ addr: o.scriptpubkey_address, value: o.value })),
    };
  },
  async spender(a, tx, idx) {
    const os = await getJSON(`${a.api}/tx/${tx.txid}/outspends`);
    const o = os?.[idx];
    return o?.spent ? o.txid : null;
  },
};

const blockcypherAdapter = {
  async getTx(a, txid) {
    const t = await getJSON(`${a.api}/txs/${txid}?limit=50`);
    if (!t) return null;
    const time = t.confirmed ? Date.parse(t.confirmed) : null;
    return {
      txid: t.hash,
      time,
      inputCount: t.vin_sz ?? t.inputs.length,
      ins: t.inputs.flatMap((i) => i.addresses || []),
      outs: t.outputs.map((o) => ({ addr: (o.addresses || [])[0], value: o.value, spentBy: o.spent_by || null })),
    };
  },
  async spender(a, tx, idx) {
    return tx.outs[idx]?.spentBy || null;
  },
};

async function traceUtxo(a, adapter, addr, txid) {
  const first = await adapter.getTx(a, txid);
  if (!first) throw new UserError('トランザクションが見つかりませんでした。暗号資産の種類とTXIDを確認してください。');

  const idx = first.outs.findIndex((o) => o.addr === addr);
  if (idx < 0) throw new UserError('このトランザクションの中に、入力した送金先アドレス宛ての送金が見つかりませんでした。');

  const hops = [{
    from: first.ins[0] || '(不明)', to: addr, txid: first.txid,
    amount: formatUnits(first.outs[idx].value, a.decimals), time: first.time,
  }];
  let cur = { tx: first, idx, addr };

  while (true) {
    const nextId = await adapter.spender(a, cur.tx, cur.idx);
    if (!nextId) return { status: 'rest', hops };          // まだ動いていない＝ここで止まっている
    if (hops.length >= MAX_STEPS) return { status: 'unknown', hops };

    const next = await adapter.getTx(a, nextId);
    if (!next) return { status: 'unknown', hops };

    // 大量の入力をまとめる取引＝取引所などの入金集約の可能性が高い
    if (next.inputCount >= CONSOLIDATION_INPUTS) {
      return { status: 'service', hops, note: `入力${next.inputCount}件をまとめる取引に使われました` };
    }

    // おつり（入力アドレスへの戻り）を除いて、一番大きい出力を「本命」とする
    const inSet = new Set(next.ins);
    const outs = next.outs.map((o, i) => ({ ...o, i })).filter((o) => o.addr && !inSet.has(o.addr));
    if (!outs.length) return { status: 'unknown', hops };
    const total = outs.reduce((s, o) => s + Number(o.value), 0);
    const best = outs.reduce((m, o) => (Number(o.value) > Number(m.value) ? o : m));
    if (Number(best.value) < total * 0.5) return { status: 'unknown', hops }; // 分散していて本命が決まらない

    hops.push({
      from: cur.addr, to: best.addr, txid: next.txid,
      amount: formatUnits(best.value, a.decimals), time: next.time,
      split: outs.length > 1 ? outs.length : 0,
    });
    cur = { tx: next, idx: best.i, addr: best.addr };
  }
}

/* =========================================================
 *  EVM 系（Blockscout API）
 *  アドレス残高はまとめて管理されるので、
 *  「受け取った後の最初の送金」を次のステップと推測する
 * ========================================================= */

async function evmAddressInfo(a, addr) {
  const info = await getJSON(`${a.api}/addresses/${addr}`);
  // 「Token Contract」「BLOCKED」などの汎用タグは除き、名前系のタグだけ使う
  const tags = (info?.metadata?.tags || [])
    .filter((t) => t.tagType === 'name' || t.tagType === 'protocol')
    .map((t) => t.name).filter(Boolean);
  const label = tags[0] || info?.name || info?.ens_domain_name || '';
  let txCount = 0;
  try {
    const c = await getJSON(`${a.api}/addresses/${addr}/counters`);
    txCount = Number(c?.transactions_count || 0);
  } catch (_) { /* 取れなくても続行 */ }
  return { label, isContract: !!info?.is_contract, txCount };
}

// 新しい順に返る一覧から「受け取り時刻より後で最も早い送金」を探す
async function evmFirstOutgoingAfter(a, path, params, afterMs, pick) {
  let page = { ...params };
  let candidate = null;
  for (let i = 0; i < 4; i++) {
    const res = await getJSON(`${a.api}${path}?${qs(page)}`);
    const items = res?.items || [];
    let reachedOlder = false;
    for (const it of items) {
      const t = Date.parse(it.timestamp);
      if (t > afterMs) {
        const c = pick(it);
        if (c) candidate = { ...c, time: t };   // 新しい順なので、後のものほど早い
      } else {
        reachedOlder = true;
      }
    }
    if (reachedOlder || !res?.next_page_params) break;
    page = { ...params, ...res.next_page_params };
  }
  return candidate;
}

// アドレスの判定（ラベル・コントラクト・取引所らしさ）。終了理由があれば返す
async function evmCheckStop(a, addr) {
  const info = await evmAddressInfo(a, addr);
  if (info.label) return { status: 'labeled', label: info.label };
  if (info.txCount >= SERVICE_TX_COUNT) return { status: 'service', note: `取引数 ${info.txCount.toLocaleString()} 件の大口アドレスです` };
  if (info.isContract) return { status: 'unknown' };      // ラベルのないコントラクト（DEX・ブリッジ等）は複雑
  return null;
}

async function traceEvm(a, addr, txid) {
  const tx = await getJSON(`${a.api}/transactions/${txid}`);
  if (!tx) throw new UserError('トランザクションが見つかりませんでした。暗号資産の種類（チェーン）とTXIDを確認してください。');
  if (!sameAddr(tx.to?.hash, addr) || BigInt(tx.value || '0') === 0n) {
    const tokenHit = (tx.token_transfers || []).some((t) => sameAddr(t.to?.hash, addr));
    throw new UserError(tokenHit
      ? 'これはトークン（USDT・USDCなど）の送金のようです。暗号資産の種類を選び直してください。'
      : 'このトランザクションの中に、入力した送金先アドレス宛ての送金が見つかりませんでした。');
  }

  const hops = [{ from: tx.from.hash, to: tx.to.hash, txid: tx.hash, amount: formatUnits(tx.value, a.decimals), time: Date.parse(tx.timestamp) }];
  let curAddr = tx.to.hash;
  let curTime = hops[0].time;

  while (true) {
    const stop = await evmCheckStop(a, curAddr);
    if (stop) return { ...stop, hops };

    const next = await evmFirstOutgoingAfter(a, `/addresses/${curAddr}/transactions`, { filter: 'from' }, curTime,
      (it) => (it.to?.hash && BigInt(it.value || '0') > 0n && it.status !== 'error')
        ? { txid: it.hash, to: it.to.hash, value: it.value } : null);
    if (!next) return { status: 'rest', hops };
    if (hops.length >= MAX_STEPS) return { status: 'unknown', hops };

    hops.push({ from: curAddr, to: next.to, txid: next.txid, amount: formatUnits(next.value, a.decimals), time: next.time });
    curAddr = next.to;
    curTime = next.time;
  }
}

async function traceEvmToken(a, addr, txid) {
  const res = await getJSON(`${a.api}/transactions/${txid}/token-transfers?${qs({ type: 'ERC-20' })}`);
  if (!res) throw new UserError('トランザクションが見つかりませんでした。暗号資産の種類とTXIDを確認してください。');
  const tokenAddr = (t) => t.token?.address_hash || t.token?.address;
  const hit = (res.items || []).find((t) => sameAddr(t.to?.hash, addr) && sameAddr(tokenAddr(t), a.token));
  if (!hit) throw new UserError(`このトランザクションの中に、入力した送金先アドレス宛ての ${a.symbol} 送金が見つかりませんでした。`);

  let time = Date.parse(hit.timestamp);
  if (!time) {
    const tx = await getJSON(`${a.api}/transactions/${txid}`);
    time = Date.parse(tx?.timestamp);
  }
  const hops = [{ from: hit.from.hash, to: hit.to.hash, txid, amount: formatUnits(hit.total?.value, a.decimals), time }];
  let curAddr = hit.to.hash;
  let curTime = time;

  while (true) {
    const stop = await evmCheckStop(a, curAddr);
    if (stop) return { ...stop, hops };

    const next = await evmFirstOutgoingAfter(a, `/addresses/${curAddr}/token-transfers`,
      { type: 'ERC-20', filter: 'from', token: a.token }, curTime,
      (it) => (sameAddr(it.from?.hash, curAddr) && it.to?.hash)
        ? { txid: it.transaction_hash || it.tx_hash, to: it.to.hash, value: it.total?.value } : null);
    if (!next) return { status: 'rest', hops };
    if (hops.length >= MAX_STEPS) return { status: 'unknown', hops };

    hops.push({ from: curAddr, to: next.to, txid: next.txid, amount: formatUnits(next.value, a.decimals), time: next.time });
    curAddr = next.to;
    curTime = next.time;
  }
}

/* =========================================================
 *  TRON（USDT TRC-20 / TronGrid API）
 * ========================================================= */

async function traceTron(a, addr, txid) {
  const id = txid.replace(/^0x/i, '').toLowerCase();
  // 送金先アドレスの受信履歴から該当TXを探す
  let hit = null;
  let fingerprint = '';
  for (let i = 0; i < 5 && !hit; i++) {
    const res = await getJSON(`${a.api}/v1/accounts/${addr}/transactions/trc20?${qs({
      only_to: true, limit: 200, contract_address: a.token, fingerprint,
    })}`);
    if (!res) throw new UserError('アドレスが見つかりませんでした。送金先アドレスを確認してください。');
    hit = (res.data || []).find((t) => t.transaction_id.toLowerCase() === id);
    fingerprint = res.meta?.fingerprint;
    if (!fingerprint) break;
  }
  if (!hit) throw new UserError('入力した送金先アドレスへの、このTXIDのUSDT送金が見つかりませんでした。');

  const hops = [{ from: hit.from, to: hit.to, txid: hit.transaction_id, amount: formatUnits(hit.value, a.decimals), time: hit.block_timestamp }];
  let curAddr = hit.to;
  let curTime = hit.block_timestamp;

  while (true) {
    const res = await getJSON(`${a.api}/v1/accounts/${curAddr}/transactions/trc20?${qs({
      only_from: true, limit: 20, contract_address: a.token,
      min_timestamp: curTime + 1, order_by: 'block_timestamp,asc',
    })}`);
    const next = (res?.data || []).find((t) => t.from === curAddr && t.block_timestamp > curTime);
    if (!next) return { status: 'rest', hops };
    if (hops.length >= MAX_STEPS) return { status: 'unknown', hops };

    hops.push({ from: curAddr, to: next.to, txid: next.transaction_id, amount: formatUnits(next.value, a.decimals), time: next.block_timestamp });
    curAddr = next.to;
    curTime = next.block_timestamp;
  }
}

/* ---------- 振り分け ---------- */

function trace(a, addr, txid) {
  switch (a.kind) {
    case 'mempool':     return traceUtxo(a, mempoolAdapter, addr, txid);
    case 'blockcypher': return traceUtxo(a, blockcypherAdapter, addr, txid);
    case 'evm':         return traceEvm(a, addr, txid);
    case 'evm-token':   return traceEvmToken(a, addr, txid);
    case 'tron':        return traceTron(a, addr, txid);
  }
  throw new UserError('未対応の暗号資産です。');
}

function txUrl(a, txid) {
  if (a.kind === 'tron') return `${a.explorer}/transaction/${txid}`;
  if (a.kind === 'blockcypher') return `${a.explorer}/transaction/${txid}`;
  return `${a.explorer}/tx/${txid}`;
}
function addrUrl(a, addr) {
  return `${a.explorer}/address/${addr}`;
}

/* =========================================================
 *  図の描画（canvas → そのまま PNG 化できる）
 * ========================================================= */

const C = {
  bg: '#0f1420', panel: '#182033', line: '#2a3550', text: '#e8ecf5', muted: '#94a0bb',
  accent: '#f7b733', ok: '#4cd4a0', start: '#6aa8ff',
};
const FONT = '"Hiragino Sans","Noto Sans JP","Yu Gothic UI",system-ui,sans-serif';
const MONO = 'ui-monospace,"SFMono-Regular",Menlo,Consolas,monospace';

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function shortHash(h) {
  return h.length > 20 ? `${h.slice(0, 10)}…${h.slice(-8)}` : h;
}

function verdictText(result) {
  const n = result.hops.length;
  if (result.status === 'rest') return `STEP ${n} の先で資金が止まっています（まだ動いていない）`;
  if (result.status === 'labeled') return `STEP ${n} の先は「${result.label}」と推測されます`;
  if (result.status === 'service') return `STEP ${n} の先は取引所などのサービスの可能性が高いです`;
  return '';
}

function draw(canvas, a, result) {
  const W = 1000, PAD = 50, NODE_H = 96, GAP = 120, HEAD = 150, FOOT = 80;
  const nodes = [result.hops[0].from, ...result.hops.map((h) => h.to)];
  const H = HEAD + nodes.length * NODE_H + (nodes.length - 1) * GAP + FOOT;
  const S = 2; // 高解像度
  canvas.width = W * S;
  canvas.height = H * S;
  const ctx = canvas.getContext('2d');
  ctx.scale(S, S);

  ctx.fillStyle = C.bg;
  ctx.fillRect(0, 0, W, H);

  // タイトル
  ctx.fillStyle = C.text;
  ctx.font = `bold 30px ${FONT}`;
  ctx.textBaseline = 'alphabetic';
  ctx.fillText('俺の暗号資産、', PAD, 62);
  const tw = ctx.measureText('俺の暗号資産、').width;
  ctx.fillStyle = C.accent;
  ctx.fillText('どこ行った？', PAD + tw, 62);
  ctx.fillStyle = C.muted;
  ctx.font = `16px ${FONT}`;
  ctx.fillText(`${a.label}　／　調査日時 ${fmtTime(Date.now())}`, PAD, 96);
  ctx.fillStyle = C.ok;
  ctx.font = `bold 18px ${FONT}`;
  ctx.fillText(`▶ ${verdictText(result)}`, PAD, 128);

  const last = nodes.length - 1;
  nodes.forEach((addr, i) => {
    const y = HEAD + i * (NODE_H + GAP);
    const color = i === 0 ? C.start : i === last ? C.ok : i === 1 ? C.accent : C.line;
    let title = i === 0 ? '送金元' : i === 1 ? '送金先（入力したアドレス）' : `中継 ${i - 1}`;
    if (i === last && i !== 0) {
      const tag = result.status === 'labeled' ? `終着点（推測）: ${result.label}`
        : result.status === 'service' ? '終着点（推測）: 取引所・サービス'
        : '終着点（推測）: ここで停止中';
      title = i === 1 ? `送金先 ＝ ${tag}` : tag;
    }

    roundRect(ctx, PAD, y, W - PAD * 2, NODE_H, 14);
    ctx.fillStyle = C.panel;
    ctx.fill();
    ctx.lineWidth = i === last || i <= 1 ? 3 : 1.5;
    ctx.strokeStyle = color;
    ctx.stroke();

    ctx.fillStyle = color === C.line ? C.muted : color;
    ctx.font = `bold 15px ${FONT}`;
    ctx.fillText(title, PAD + 22, y + 34);
    ctx.fillStyle = C.text;
    let size = 19;
    ctx.font = `${size}px ${MONO}`;
    while (ctx.measureText(addr).width > W - PAD * 2 - 44 && size > 11) {
      size--;
      ctx.font = `${size}px ${MONO}`;
    }
    ctx.fillText(addr, PAD + 22, y + 70);

    // 矢印とトランザクション
    if (i < last) {
      const h = result.hops[i];
      const ax = PAD + 60;
      const y1 = y + NODE_H + 10, y2 = y + NODE_H + GAP - 10;
      ctx.strokeStyle = C.accent;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(ax, y1);
      ctx.lineTo(ax, y2 - 12);
      ctx.stroke();
      ctx.fillStyle = C.accent;
      ctx.beginPath();
      ctx.moveTo(ax - 10, y2 - 14);
      ctx.lineTo(ax + 10, y2 - 14);
      ctx.lineTo(ax, y2);
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = C.accent;
      ctx.font = `bold 17px ${FONT}`;
      ctx.fillText(`STEP ${i + 1}　${h.amount} ${a.symbol}`, ax + 30, y1 + 38);
      ctx.fillStyle = C.muted;
      ctx.font = `14px ${MONO}`;
      ctx.fillText(`tx ${shortHash(h.txid)}　${fmtTime(h.time)}${h.split ? `　（${h.split}件に分割・最大額を追跡）` : ''}`, ax + 30, y1 + 66);
    }
  });

  ctx.fillStyle = C.muted;
  ctx.font = `12px ${FONT}`;
  ctx.fillText('※ 公開ブロックチェーンの記録から機械的に推測した結果です。正確さは保証されません。', PAD, H - 32);
}

/* =========================================================
 *  画面
 * ========================================================= */

const $ = (id) => document.getElementById(id);

function showStatus(cls, html) {
  const el = $('status');
  el.className = cls;
  el.innerHTML = html;
  el.hidden = false;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function init() {
  const sel = $('asset');
  for (const [key, a] of Object.entries(ASSETS)) {
    const o = document.createElement('option');
    o.value = key;
    o.textContent = a.label;
    sel.appendChild(o);
  }

  let current = null;

  $('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const a = ASSETS[$('asset').value];
    const addr = $('address').value.trim();
    let txid = $('txid').value.trim();
    if (a.kind === 'mempool' || a.kind === 'blockcypher') txid = txid.replace(/^0x/i, '').toLowerCase();

    $('result').hidden = true;
    $('go').disabled = true;
    showStatus('', '調査中…（数秒〜数十秒かかります）');

    try {
      const result = await trace(a, addr, txid);
      if (result.status === 'unknown') {
        showStatus('sorry', 'ごめん、ちょっと分からない。複雑かも？<small>3ステップ以内に行き先を推測できませんでした。</small>');
        return;
      }
      current = { a, result, txid };
      showStatus('ok', `<strong>${esc(verdictText(result))}</strong>${result.note ? `<small>${esc(result.note)}</small>` : ''}`);
      draw($('canvas'), a, result);
      $('hops').innerHTML = result.hops.map((h, i) => `
        <li>STEP ${i + 1}: <a href="${esc(addrUrl(a, h.from))}" target="_blank" rel="noopener">${esc(shortHash(h.from))}</a>
        → <a href="${esc(addrUrl(a, h.to))}" target="_blank" rel="noopener">${esc(shortHash(h.to))}</a>
        （${esc(h.amount)} ${esc(a.symbol)}）
        <a href="${esc(txUrl(a, h.txid))}" target="_blank" rel="noopener">トランザクションを見る</a></li>`).join('');
      $('result').hidden = false;
    } catch (err) {
      console.error(err);
      showStatus('error', esc(err instanceof UserError ? err.message : '予期しないエラーが発生しました。入力内容を確認して、もう一度お試しください。'));
    } finally {
      $('go').disabled = false;
    }
  });

  $('download').addEventListener('click', () => {
    if (!current) return;
    $('canvas').toBlob((blob) => {
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `where-is-my-crypto-${current.txid.slice(0, 10)}.png`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }, 'image/png');
  });
}

init();
