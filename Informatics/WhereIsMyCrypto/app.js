'use strict';

/* =========================================================
 *  俺の暗号資産、どこ行った？
 *
 *  入力したトランザクションを STEP 1 として資金の流れを追う。
 *  画面上は「数ステップ」とうたっているが、内部では MAX_STEPS まで追う。
 *
 *  ルール
 *   - 受け取った額の FOLLOW_RATIO（6割）以上がまとめて移った先を次の行き先とする
 *     （Ethereum はスワップ後の別トークンでの送金も、ドル換算で同じお金として数える）
 *   - 名前の分かるアドレスに着いたら完了 → status: 'labeled'
 *       Ethereum: Blockscout のラベル / Bitcoin: KNOWN_BTC（既知アドレス一覧）
 *   - 沢山の資産が集まるアドレスに着いたら完了 → status: 'hub'
 *   - それ以外（止まっている・分散・ステップ超過など）→ status: 'unknown'
 * ========================================================= */

const MAX_STEPS = 8;               // 内部的な最大ステップ数
const STEP_DELAY_MS = 1200;        // ステップごとに少し待つ（APIに優しく）
const FOLLOW_RATIO = 0.6;          // この割合以上が移った先を追う
const MERGE_MIN_RATIO = 0.05;      // 追っている額のこの割合以上が他から合流していたら図に出す
const REST_RATIO = 0.2;            // 出ていった額がこれ未満なら「止まっている」
const HUB_ETH = 300;               // Ethereum: 直近の入金（最大100件）をETH換算してこれ以上なら「沢山の資産が集まるところ」
const HUB_BTC = 50;                // Bitcoin: これまでの入金合計がこれ以上（BTC）なら「沢山の資産が集まるところ」

// Bitcoin の既知アドレス一覧（公開されているリッチリスト・Whale Alert 等で確認できたもの）
// 取引所は入金用アドレスを次々に作るため、当たるのは一部の大口アドレスだけ。必要に応じて追加してください。
const KNOWN_BTC = {
  '34xp4vRoCGJym3xR7yCVPFHoCNxv4Twseo': 'Binance（コールドウォレット）',
  '3M219KR5vEneNb47ewrPfWyb5jQ2DjxRP6': 'Binance（コールドウォレット）',
  'bc1qm34lsc65zpw79lxes69zkqmk6ee3ewf0j77s3h': 'Binance（ホットウォレット）',
  '3LYJfcfHPXYJreMsASk2jkn69LWEYKzexb': 'Binance（BTCB準備金）',
  'bc1ql49ydapnjafl5t2cp9zqpjwe6pdgmxy98859v2': 'Robinhood（コールドウォレット）',
  'bc1qgdjqv0av3q56jvd82tkdjpy7gdp9ut8tlqmgrpmv24sq90ecnvqqjwvw97': 'Bitfinex（コールドウォレット）',
  '1Ay8vMC7R1UbyCCZRVULMV7iQpHSAbguJP': 'Upbit（コールドウォレット）',
};

const ASSETS = {
  btc: {
    label: 'Bitcoin (BTC)', kind: 'utxo', symbol: 'BTC', decimals: 8, oklink: 'btc',
    // 片方が不調なら、もう片方（同じ形式のAPI）に自動で切り替える
    apis: ['https://mempool.space/api', 'https://blockstream.info/api'],
    explorer: 'https://mempool.space',
  },
  eth: {
    label: 'Ethereum（ETH・USDT・USDC などのトークン）', kind: 'evm', symbol: 'ETH', decimals: 18, oklink: 'eth',
    apis: ['https://eth.blockscout.com/api/v2'],
    explorer: 'https://eth.blockscout.com',
  },
};

// 世界の主な暗号資産交換業者（ラベル名との照合用）
const EXCHANGE_RE = new RegExp([
  'binance', 'coinbase', 'okx', 'okex', 'bybit', 'kraken', 'bitget', 'kucoin', 'huobi', '\\bhtx\\b', 'gate\\.io',
  'mexc', 'upbit', 'bithumb', 'bitfinex', 'gemini', 'crypto\\.com', 'bitstamp', 'poloniex', 'bitflyer', 'bitbank',
  'coincheck', 'gmo coin', 'zaif', 'sbi vc', 'rakuten', 'bitpoint', 'dmm bitcoin', 'bitmart', 'lbank', 'whitebit',
  'deribit', 'robinhood', 'bitvavo', 'bitso', 'coinone', 'korbit', 'indodax', 'wazirx', 'bitpanda', 'luno',
  'hitbtc', 'bittrex', '\\bftx\\b', 'exmo', 'bingx', 'phemex', 'coinex', 'ascendex', 'probit', 'btcturk', 'bitkub',
  'coins\\.ph', 'paxos', 'bitrue', 'xt\\.com', 'toobit', 'btse', 'blofin', 'weex', 'hashkey',
].join('|'), 'i');

/* ---------- 共通ユーティリティ ---------- */

class UserError extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 画面に「いま STEP n を調べています」を出すためのフック（画面側で差し替える）
let reportProgress = () => {};

// 2ステップ目以降は少し間をあけてから調べる
async function stepPause(hopsLength) {
  reportProgress(hopsLength + 1);
  if (hopsLength >= 2) await sleep(STEP_DELAY_MS);
}

// 公開APIは一時的な 5xx や回数制限を返すことがあるので、少し待って再試行する
async function getJSON(url, tries = 4) {
  for (let i = 1; ; i++) {
    try {
      return await getJSONOnce(url);
    } catch (e) {
      if (!(e instanceof RetryableError) || i >= tries) throw e.userError || e;
      await sleep(1500 * i);
    }
  }
}

class RetryableError extends Error {
  constructor(userError) { super(userError.message); this.userError = userError; }
}

async function getJSONOnce(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  let res;
  try {
    res = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
  } catch (e) {
    throw new RetryableError(new UserError('ブロックチェーンAPIに接続できませんでした。時間をおいて再度お試しください。'));
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 404 || res.status === 400 || res.status === 422) return null;
  if (res.status === 429) throw new RetryableError(new UserError('APIが混雑しています（回数制限）。1分ほど待ってから再度お試しください。'));
  if (res.status >= 500) throw new RetryableError(new UserError(`APIのサーバーが不調です（${res.status}）。時間をおいて再度お試しください。`));
  if (!res.ok) throw new UserError(`APIエラー（${res.status}）が発生しました。時間をおいて再度お試しください。`);
  return res.json();
}

// 資産ごとのAPIホストを順に試す（どれかが不調でも止まらないように）
async function apiGet(a, path, tries = 0) {
  let lastErr;
  for (const base of a.apis) {
    try {
      // 予備のホストがあるときは早めに切り替える
      return await getJSON(base + path, tries || (a.apis.length > 1 ? 2 : 4));
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

function qs(params) {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
}

// 最小単位の整数文字列 → 数値
function toNum(raw, decimals) {
  return Number(raw || 0) / 10 ** decimals;
}

// 量は OKLink 等と見比べられるよう、小数第8位まで（USDT は6桁・BTC は8桁なのでそのまま一致する）
function fmtNum(v) {
  return v.toLocaleString('en-US', { maximumFractionDigits: 8 });
}

function fmtUsd(v) {
  return v > 0 ? `≈ $${Math.round(v).toLocaleString('en-US')}` : '';
}

// 日時はどの国のブラウザで見ても日本時間（JST）で表示する
function fmtTime(ms) {
  if (!ms) return '未承認';
  const d = new Date(ms + 9 * 3600e3);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}/${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}
// 送金時間（JST）。何回かに分けて送ったときは「最初〜最後」
function fmtSendTime(h) {
  if (!h.time) return '未承認';
  const a = fmtTime(h.time);
  if (!h.lastTime || Math.abs(h.lastTime - h.time) < 60e3) return `${a} JST`;
  return `${a}〜${fmtTime(h.lastTime)} JST`;   // yyyy/mm/dd HH:MM〜yyyy/mm/dd HH:MM
}

const sameAddr = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

// 宛先ごとに金額を積み上げ、受け取り額の FOLLOW_RATIO 以上に最初に達した宛先を返す
// flows: 時刻の古い順 [{ to, amount, usd, symbol, txid, time, ... }]、value: 比較に使う値の名前
function pickDestination(flows, received, value) {
  const acc = new Map();
  for (const f of flows) {
    const k = f.to.toLowerCase();
    const e = acc.get(k) || { to: f.to, total: 0, flows: [] };
    e.total += f[value];
    e.flows.push(f);
    acc.set(k, e);
    if (e.total >= received * FOLLOW_RATIO) return e;
  }
  return null;
}

// 宛先にまとまった送金群から、図に載せる1ステップを作る
function makeHop(from, dest, inSymbol) {
  const bySym = {};
  let usd = 0;
  for (const f of dest.flows) {
    bySym[f.symbol] = (bySym[f.symbol] || 0) + f.amount;
    usd += f.usd || 0;
  }
  const main = dest.flows.reduce((m, f) => ((f.usd || f.amount) > (m.usd || m.amount) ? f : m));
  return {
    from,
    to: dest.to,
    txid: main.txid,
    time: dest.flows[0].time,
    lastTime: dest.flows[dest.flows.length - 1].time,
    amountText: Object.entries(bySym).map(([s, v]) => `${fmtNum(v)} ${s}`).join(' + '),
    usd,
    count: dest.flows.length,
    swapped: !!inSymbol && Object.keys(bySym).some((s) => s !== inSymbol),
    mainSymbol: main.symbol,
  };
}

/* =========================================================
 *  Bitcoin（UTXO）
 *  出力が「どの取引で使われたか」を辿るので精度が高い
 * ========================================================= */

const mempoolAdapter = {
  async getTx(a, txid) {
    const t = await apiGet(a, `/tx/${txid}`);
    if (!t) return null;
    return {
      txid: t.txid,
      time: t.status?.block_time ? t.status.block_time * 1000 : null,
      inputCount: t.vin.length,
      ins: t.vin.map((v) => v.prevout?.scriptpubkey_address).filter(Boolean),
      inputs: t.vin.map((v) => ({ txid: v.txid, vout: v.vout, value: v.prevout?.value || 0 })),
      outs: t.vout.map((o) => ({ addr: o.scriptpubkey_address, value: o.value })),
    };
  },
  async spender(a, tx, idx) {
    const os = await apiGet(a, `/tx/${tx.txid}/outspends`);
    const o = os?.[idx];
    return o?.spent ? o.txid : null;
  },
  // これまでの入金合計が HUB_BTC 以上なら「沢山の資産が集まるところ」
  async hub(a, addr) {
    const st = (await apiGet(a, `/address/${addr}`))?.chain_stats;
    if (!st) return null;
    const amount = toNum(st.funded_txo_sum, a.decimals);
    return amount >= HUB_BTC ? { amount, threshold: HUB_BTC, unit: 'BTC' } : null;
  },
};

async function traceUtxo(a, adapter, addr, txid) {
  const first = await adapter.getTx(a, txid);
  if (!first) throw new UserError('トランザクションが見つかりませんでした。暗号資産の種類とTXIDを確認してください。');

  const idx = first.outs.findIndex((o) => o.addr === addr);
  if (idx < 0) throw new UserError('このトランザクションの中に、入力した送金先アドレス宛ての送金が見つかりませんでした。');

  const utxoHop = (from, to, tx, value) => ({
    from, to, txid: tx.txid, time: tx.time, count: 1,
    amountText: `${fmtNum(toNum(value, a.decimals))} ${a.symbol}`,
  });
  const known = (ad) => (KNOWN_BTC[ad] ? { status: 'labeled', source: '既知アドレス一覧', label: KNOWN_BTC[ad] } : null);
  const hops = [utxoHop(first.ins[0] || '(不明)', addr, first, first.outs[idx].value)];
  let cur = { tx: first, idx, addr, value: first.outs[idx].value };

  while (true) {
    await stepPause(hops.length);
    const k = known(cur.addr);
    if (k) return { ...k, hops };
    if (hops.length >= 2) {                                 // 入力したアドレス以外
      const hub = await adapter.hub(a, cur.addr);
      if (hub) return { status: 'hub', ...hub, hops };
    }

    const nextId = await adapter.spender(a, cur.tx, cur.idx);
    if (!nextId) return { status: 'unknown', reason: 'rest', hops };   // まだ動いていない

    const next = await adapter.getTx(a, nextId);
    if (!next) return { status: 'unknown', hops };

    // おつり（入力アドレスへの戻り）を除いた出力のうち最大のもの
    const inSet = new Set(next.ins);
    const outs = next.outs.map((o, i) => ({ ...o, i })).filter((o) => o.addr && !inSet.has(o.addr));
    const best = outs.length ? outs.reduce((m, o) => (Number(o.value) > Number(m.value) ? o : m)) : null;
    if (!best || Number(best.value) < Number(cur.value) * FOLLOW_RATIO) return { status: 'unknown', reason: 'split', hops };

    // 合流：同じ取引に、追っているお金以外の入力が入っていたら記録する
    const others = next.inputs.filter((i) => !(i.txid === cur.tx.txid && i.vout === cur.idx));
    const otherValue = others.reduce((sum, i) => sum + Number(i.value), 0);
    const merge = otherValue >= Number(cur.value) * MERGE_MIN_RATIO
      ? { text: `${fmtNum(toNum(otherValue, a.decimals))} ${a.symbol}`, count: others.length }
      : null;

    if (hops.length >= MAX_STEPS) {
      // 最大ステップに達していても、次が既知アドレスならそこまでは載せる
      const kb = known(best.addr);
      if (!kb) return { status: 'unknown', reason: 'max', hops };
      hops.push({ ...utxoHop(cur.addr, best.addr, next, best.value), merge, ratio: Number(best.value) / Number(cur.value) });
      return { ...kb, hops };
    }
    hops.push({ ...utxoHop(cur.addr, best.addr, next, best.value), merge, ratio: Number(best.value) / Number(cur.value) });
    cur = { tx: next, idx: best.i, addr: best.addr, value: best.value };
  }
}

/* =========================================================
 *  EVM 系（Blockscout API）
 *  受け取った後の送金（ネイティブ通貨＋全ERC-20）をドル換算で集計し、
 *  6割以上が移った先を次の行き先とする。スワップ（DEX等のコントラクト
 *  経由）で別トークンに替えてから送った分も、同じお金として数える。
 *  ラベルは取引一覧に埋め込まれたアドレス情報から取る。
 * ========================================================= */

const nativeRateCache = {};

async function nativeUsd(a) {
  if (!(a.symbol in nativeRateCache)) {
    const s = await apiGet(a, `/stats`);
    nativeRateCache[a.symbol] = Number(s?.coin_price || 0);
  }
  return nativeRateCache[a.symbol];
}

// 主要トークン（偽トークン対策：記号ではなくコントラクトのアドレスで判定）
const ETH_STABLES = new Set([
  '0xdac17f958d2ee523a2206206994597c13d831ec7',   // USDT
  '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',   // USDC
  '0x6b175474e89094c44da98b954eedeac495271d0f',   // DAI
  '0x4c9edd5852cd905f086c759e8383e09bff1e68b3',   // USDe
  '0x6c3ea9036406852006290770bedfcaba0e23a0e8',   // PYUSD
  '0x8292bb45bf1ee4d140127049757c2e0ff06317ed',   // RLUSD
  '0xdc035d45d973e3ec169d2276ddab16f1e407384f',   // USDS
]);
const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const AF_TOKENS = ['native', WETH, ...ETH_STABLES,
  '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599',   // WBTC
  '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf',   // cbBTC
  '0xae7ab96520de3a18e5e111b5eaab095312d7fe84',   // stETH
  '0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0',   // wstETH
  '0x514910771af9ca656af840dff83e8264ecf986ca',   // LINK
  '0x1f9840a85d5af5bf1d1762f925bdaddc4201f984',   // UNI
];
const SPOOF_RE = /[^\x20-\x7e]/;   // 記号に見えない文字が混ざったトークン（偽物）

function tokenUsdRate(token) {
  const addr = String(token?.address_hash || token?.address || '').toLowerCase();
  if (SPOOF_RE.test(token?.symbol || '')) return 0;
  const r = Number(token?.exchange_rate);
  if (r > 0) return r;
  if (addr === WETH) return nativeRateCache.ETH || 0;
  return ETH_STABLES.has(addr) ? 1 : 0;   // 価格のない謎トークン（スパム・記号だけ USDT の偽物）は0扱い
}

/* ---- Blockscout の Advanced Filters（絞り込み検索）
 *      「このアドレスから／へ」「期間」「本物のトークン」「金額0以外」をサーバー側で絞って読む。
 *      取引の多いアドレスでも、受け取った時点の前後だけを少ない回数で読める。使えなければ従来の一覧で読む ---- */
let afBroken = false;
const AF_WINDOWS = [1, 7, 30, 180, 3650];   // 日数。受け取り時刻からこの順に期間を広げる
async function afQuery(a, params, pages = 3) {
  const base = {
    // contract_interaction：ブリッジ・スワップ等のコントラクトに ETH を付けて送る取引（含めないと見落とす）
    transaction_types: 'coin_transfer,contract_interaction,ERC-20',
    token_contract_address_hashes_to_include: AF_TOKENS.join(','),
    amount_from: '0.000001',   // 金額0の送金（アドレス汚染のスパム）を除く
    ...params,
  };
  const items = [];
  let next = null;
  for (let i = 0; i < pages; i++) {
    const res = await apiGet(a, `/advanced-filters?${qs({ ...base, ...(next || {}) })}`, 2);
    if (!res || !Array.isArray(res.items)) return null;
    items.push(...res.items);
    next = res.next_page_params || null;
    if (!next) break;
  }
  return { items, more: !!next };
}
// AF の1件 → 送金（ドル換算つき）
function afFlow(it, rate) {
  if (it.status && it.status !== 'success' && it.status !== 'ok') return null;
  if (!it.to?.hash) return null;
  if (it.token) {
    const amount = toNum(it.total?.value, Number(it.total?.decimals ?? it.token?.decimals ?? 18));
    return { to: it.to.hash, toObj: it.to, from: it.from?.hash, txid: it.hash, time: Date.parse(it.timestamp), symbol: it.token.symbol || '?', amount, usd: amount * tokenUsdRate(it.token) };
  }
  const amount = toNum(it.value, 18);
  return { to: it.to.hash, toObj: it.to, from: it.from?.hash, txid: it.hash, time: Date.parse(it.timestamp), symbol: 'ETH', amount, usd: amount * rate };
}

// Blockscout のアドレスオブジェクトから名前と種別を読む
function evmLabel(obj) {
  const tags = obj?.metadata?.tags || [];
  const named = tags.filter((t) => t.tagType === 'name').map((t) => t.name);
  const protocol = tags.filter((t) => t.tagType === 'protocol').map((t) => t.name);
  const generic = tags.filter((t) => t.tagType === 'generic').map((t) => String(t.name));
  const pub = (obj?.public_tags || []).map((t) => t.display_name || t.label || t.name).filter(Boolean);
  const all = [...named, ...pub, ...protocol, ...generic].join(' | ');
  // 詐欺・ハッキング系のラベルは「行き先」ではないので、ラベルなし扱いで追跡を続ける
  const bad = /phish|scam|fake|hack|exploit|drainer|heist|attacker|fraud/i.test(all);
  const label = bad ? '' : (named[0] || pub[0] || protocol[0] || '');
  // ブリッジ（別チェーンへ）・登録不要の交換サービス：ここから先は追えないので「辿り着いた」とする
  const isBridge = !bad && /bridge|wormhole|stargate|across protocol|synapse|layerzero|celer|orbiter|thorchain|allbridge|debridge|bridgers|hifiswap/i.test(all);
  const isSwapSvc = !bad && /changenow|fixedfloat|fixed float|sideshift|simpleswap|exolix|stealthex|changelly|letsexchange|swapzone|godex|trocador/i.test(all);
  const isDex = !isBridge && /\bdex\b|decentralized|swap|router|aggregator/i.test(all);
  const isExchange = !bad && !isDex && !isBridge && (EXCHANGE_RE.test(all) || generic.some((g) => /exchange|hot wallet|cold wallet|\bcex\b/i.test(g)));
  const isContract = !!obj?.is_contract;
  // 「辿り着いた」と言えるラベル：交換業者・ブリッジ・交換サービス、またはコントラクト以外の名前付きアドレス
  const stop = !!label && (isExchange || isBridge || isSwapSvc || !isContract);
  const kindText = isBridge ? 'ブリッジ：別のチェーンへ' : isSwapSvc ? 'インスタント交換サービス' : '';
  return { label: label && kindText ? `${label}（${kindText}）` : label, isExchange, isBridge, isSwapSvc, isContract, stop };
}

// 新しい順に返る一覧から、afterMs 以降のものを集める
async function collectSince(a, path, params, afterMs, maxPages = 6) {
  let page = { ...params };
  const out = [];
  for (let i = 0; i < maxPages; i++) {
    const res = await apiGet(a, `${path}?${qs(page)}`);
    const items = res?.items || [];
    let reachedOlder = false;
    for (const it of items) {
      if (Date.parse(it.timestamp) >= afterMs) out.push(it);
      else reachedOlder = true;
    }
    if (reachedOlder || !res?.next_page_params) break;
    page = { ...params, ...res.next_page_params };
  }
  return out;
}

// アドレスから出ていったお金（ネイティブ＋トークン）を古い順に
async function evmOutflows(a, addr, afterMs, excludeTx, needUsd = 0) {
  const rate = await nativeUsd(a);
  if (!afBroken && a.kind === 'evm') {
    try {
      const flows = [];
      const seen = new Set();
      let start = afterMs - 60e3;
      for (const days of AF_WINDOWS) {
        if (start > Date.now()) break;
        let end = Math.min(afterMs + days * 864e5, Date.now() + 60e3);
        let r = await afQuery(a, { from_address_hashes_to_include: addr, age_from: new Date(start).toISOString(), age_to: new Date(end).toISOString() });
        // 期間内の送金が多すぎて読み切れない（新しい側しか取れない）ときは、期間を縮めて古い側から読む
        for (let k = 0; r && r.more && k < 4 && end - start > 3600e3; k++) {
          end = start + Math.floor((end - start) / 4);
          r = await afQuery(a, { from_address_hashes_to_include: addr, age_from: new Date(start).toISOString(), age_to: new Date(end).toISOString() });
        }
        if (!r) { afBroken = true; break; }
        const got = [];
        for (const it of r.items) {
          const k = `${it.hash}:${it.token_transfer_index ?? ''}:${it.internal_transaction_index ?? ''}`;
          if (seen.has(k)) continue;
          seen.add(k);
          const f = afFlow(it, rate);
          if (f && f.usd > 0 && sameAddr(f.from, addr) && !sameAddr(f.to, addr) && !sameAddr(f.txid, excludeTx)) got.push(f);
        }
        flows.push(...got.sort((x, y) => x.time - y.time));
        const out = flows.reduce((sum, f) => sum + f.usd, 0);
        if (r.more || (needUsd > 0 && out >= needUsd * 0.995)) break;   // 期間内の件数が多い（高頻度）・追跡額が出ていった
        start = end + 1;
      }
      if (!afBroken) return flows.sort((x, y) => x.time - y.time);
    } catch (e) {
      if (!(e instanceof UserError)) throw e;   // 一時的な失敗 → このアドレスは従来の一覧で
    }
  }
  const [txs, tts] = await Promise.all([
    collectSince(a, `/addresses/${addr}/transactions`, { filter: 'from' }, afterMs),
    collectSince(a, `/addresses/${addr}/token-transfers`, { type: 'ERC-20', filter: 'from' }, afterMs),
  ]);
  const flows = [];
  for (const it of txs) {
    if (it.status === 'error' || !it.to?.hash || BigInt(it.value || '0') === 0n || sameAddr(it.hash, excludeTx)) continue;
    const amount = toNum(it.value, 18);
    flows.push({ to: it.to.hash, toObj: it.to, txid: it.hash, time: Date.parse(it.timestamp), symbol: a.symbol, amount, usd: amount * rate });
  }
  for (const it of tts) {
    if (!sameAddr(it.from?.hash, addr) || !it.to?.hash || sameAddr(it.transaction_hash, excludeTx)) continue;
    const dec = Number(it.total?.decimals ?? it.token?.decimals ?? 18);
    const amount = toNum(it.total?.value, dec);
    flows.push({ to: it.to.hash, toObj: it.to, txid: it.transaction_hash, time: Date.parse(it.timestamp), symbol: it.token?.symbol || '?', amount, usd: amount * tokenUsdRate(it.token) });
  }
  return flows.filter((f) => f.usd > 0 && !sameAddr(f.to, addr)).sort((x, y) => x.time - y.time);
}

// 合流：受け取ってから送り出すまでの間に、他から入ってきたお金（ドル換算）
async function evmMerge(a, addr, fromMs, toMs, excludeTx, trackedUsd) {
  const rate = await nativeUsd(a);
  if (!afBroken) {
    try {
      const r = await afQuery(a, { to_address_hashes_to_include: addr, age_from: new Date(fromMs).toISOString(), age_to: new Date(toMs).toISOString() }, 2);
      if (r) {
        let usd = 0;
        let count = 0;
        for (const it of r.items) {
          const f = afFlow(it, rate);
          if (!f || !sameAddr(f.to, addr) || sameAddr(f.txid, excludeTx) || !(f.usd > 0)) continue;
          usd += f.usd;
          count++;
        }
        return usd >= trackedUsd * MERGE_MIN_RATIO ? { text: fmtUsd(usd), count } : null;
      }
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
    }
  }
  const [txs, tts] = await Promise.all([
    collectSince(a, `/addresses/${addr}/transactions`, { filter: 'to' }, fromMs, 3),
    collectSince(a, `/addresses/${addr}/token-transfers`, { type: 'ERC-20', filter: 'to' }, fromMs, 3),
  ]);
  let usd = 0;
  let count = 0;
  const inWindow = (ts) => { const t = Date.parse(ts); return t >= fromMs && t <= toMs; };
  for (const it of txs) {
    if (it.status === 'error' || sameAddr(it.hash, excludeTx) || !inWindow(it.timestamp)) continue;
    const v = toNum(it.value, 18) * rate;
    if (v > 0) { usd += v; count++; }
  }
  for (const it of tts) {
    if (!sameAddr(it.to?.hash, addr) || sameAddr(it.transaction_hash, excludeTx) || !inWindow(it.timestamp)) continue;
    const v = toNum(it.total?.value, Number(it.total?.decimals ?? 18)) * tokenUsdRate(it.token);
    if (v > 0) { usd += v; count++; }
  }
  return usd >= trackedUsd * MERGE_MIN_RATIO ? { text: fmtUsd(usd), count } : null;
}

// 「沢山の資産が集まるところ」か（直近の入金をETH換算して判定）
async function evmHub(a, addr) {
  const rate = await nativeUsd(a);
  if (!(rate > 0)) return null;
  if (!afBroken) {
    try {
      const r = await afQuery(a, { to_address_hashes_to_include: addr }, 2);   // 直近の入金（最大100件）
      if (r) {
        const usd = r.items.map((it) => afFlow(it, rate)).filter((f) => f && sameAddr(f.to, addr)).reduce((x, f) => x + f.usd, 0);
        const amount = usd / rate;
        return amount >= HUB_ETH ? { amount, threshold: HUB_ETH, unit: 'ETH' } : null;
      }
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
    }
  }
  const [txs, tts] = await Promise.all([
    apiGet(a, `/addresses/${addr}/transactions?filter=to`),
    apiGet(a, `/addresses/${addr}/token-transfers?type=ERC-20&filter=to`),
  ]);
  let usd = 0;
  for (const it of txs?.items || []) if (it.status !== 'error') usd += toNum(it.value, 18) * rate;
  for (const it of tts?.items || []) usd += toNum(it.total?.value, Number(it.total?.decimals ?? 18)) * tokenUsdRate(it.token);
  const amount = usd / rate;
  return amount >= HUB_ETH ? { amount, threshold: HUB_ETH, unit: 'ETH' } : null;
}

// first = { hop, toObj, time, usd, symbol }
async function traceEvmFrom(a, first) {
  const hops = [first.hop];
  let cur = first;
  const labeled = (info) => ({ status: 'labeled', source: 'Blockscout', label: info.label, hops });

  while (true) {
    await stepPause(hops.length);
    const info = evmLabel(cur.toObj);
    // 入力したアドレス自体は、交換業者のときだけ「辿り着いた」とする
    if (info.stop && (info.isExchange || hops.length >= 2)) return labeled(info);
    if (hops.length >= 2) {
      const hub = await evmHub(a, cur.toObj.hash);
      if (hub) return { status: 'hub', ...hub, hops };
    }
    if (info.isContract) return { status: 'unknown', reason: 'contract', hops };

    const all = await evmOutflows(a, cur.toObj.hash, cur.time, cur.hop.txid, cur.usd);
    // DEX 等のコントラクトへの送金はスワップ等の途中経過として、行き先候補から外す（取引所・ブリッジ・交換サービスは残す）
    const flows = all.filter((f) => { if (!f.toObj.is_contract) return true; const l = evmLabel(f.toObj); return l.isExchange || l.isBridge || l.isSwapSvc; });
    const outUsd = all.reduce((sum, f) => sum + f.usd, 0);
    if (outUsd < cur.usd * REST_RATIO) return { status: 'unknown', reason: 'rest', hops };

    const dest = pickDestination(flows, cur.usd, 'usd');
    if (!dest) return { status: 'unknown', reason: 'split', hops };

    const hop = makeHop(cur.toObj.hash, dest, cur.symbol);
    hop.ratio = cur.usd > 0 ? dest.total / cur.usd : null;
    hop.merge = await evmMerge(a, cur.toObj.hash, cur.time, hop.lastTime, cur.hop.txid, cur.usd);
    const destObj = dest.flows[0].toObj;
    if (hops.length >= MAX_STEPS) {
      // 最大ステップに達していても、次がラベル付きならそこまでは載せる
      const di = evmLabel(destObj);
      if (!di.stop) return { status: 'unknown', reason: 'max', hops };
      hops.push(hop);
      return labeled(di);
    }
    hops.push(hop);
    cur = { hop, toObj: destObj, time: hop.time, usd: dest.total, symbol: hop.mainSymbol };
  }
}

// 入力したトランザクションの中から、送金先アドレスへの送金（ETH またはトークン）を探して追跡を始める
async function traceEvm(a, addr, txid) {
  const tx = await apiGet(a, `/transactions/${txid}`);
  if (!tx) {
    const e = new UserError('このトランザクションは Ethereum 上に見つかりませんでした。BNB Chain（BSC）・Base・Polygon・Arbitrum など、別のチェーンの取引かもしれません（このサイトは Ethereum 本体と Bitcoin のみ対応）。');
    e.notFoundTx = txid;
    throw e;
  }
  const time = Date.parse(tx.timestamp);

  // ETH そのものの送金
  if (sameAddr(tx.to?.hash, addr) && BigInt(tx.value || '0') > 0n) {
    const amount = toNum(tx.value, 18);
    const usd = amount * (await nativeUsd(a));
    const hop = { from: tx.from.hash, to: tx.to.hash, txid: tx.hash, time, count: 1, usd, amountText: `${fmtNum(amount)} ${a.symbol}` };
    return traceEvmFrom(a, { hop, toObj: tx.to, time, usd, symbol: a.symbol });
  }

  // トークン（USDT・USDC など）の送金。価格の付いているもののうち最大のもの
  const res = await apiGet(a, `/transactions/${txid}/token-transfers?${qs({ type: 'ERC-20' })}`);
  const hits = (res?.items || [])
    .filter((t) => sameAddr(t.to?.hash, addr))
    .map((t) => {
      const amount = toNum(t.total?.value, Number(t.total?.decimals ?? t.token?.decimals ?? 18));
      return { t, amount, usd: amount * tokenUsdRate(t.token) };
    })
    .filter((h) => h.usd > 0)
    .sort((x, y) => y.usd - x.usd);
  if (!hits.length) {
    if (sameAddr(tx.from?.hash, addr)) throw new UserError('このトランザクションは、入力したアドレス「から」の送金です。送金先（受け取った側）のアドレスを入力してください。');
    throw new UserError('このトランザクションの中に、入力した送金先アドレス宛ての送金が見つかりませんでした（価格の分からないトークン・偽トークンは対象外です）。');
  }

  const { t, amount, usd } = hits[0];
  const symbol = t.token?.symbol || '?';
  const hop = { from: t.from.hash, to: t.to.hash, txid: tx.hash, time, count: 1, usd, amountText: `${fmtNum(amount)} ${symbol}` };
  return traceEvmFrom(a, { hop, toObj: t.to, time, usd, symbol });
}

/* ---------- 振り分け ---------- */

function trace(a, addr, txid) {
  if (a.kind === 'utxo') return traceUtxo(a, mempoolAdapter, addr, txid);
  if (a.kind === 'evm') return traceEvm(a, addr, txid);
  throw new UserError('未対応の暗号資産です。');
}

function txUrl(a, txid) {
  return `${a.explorer}/tx/${txid}`;
}
function addrUrl(a, addr) {
  return `${a.explorer}/address/${addr}`;
}
function oklinkAddr(a, addr) {
  return `https://www.oklink.com/${a.oklink}/address/${addr}`;
}
function oklinkTx(a, txid) {
  return `https://www.oklink.com/${a.oklink}/tx/${txid}`;
}

/* ---------- 結果の文言 ---------- */

const CHECK_TEXT = '自分でもOKLinkなどで確認してみよう！';
const SORRY_TITLE = 'ちょっとよく分からなかったよ。';
const SORRY_TEXT = '手動でOKLinkなどで確認してみて、分からなければ専門家に相談してみよう！';

function fmtAmount(v) {
  return v.toLocaleString('en-US', { maximumFractionDigits: v >= 100 ? 0 : 2 });
}

function verdictText(result) {
  if (result.status === 'labeled') {
    return result.source === 'Blockscout'
      ? `Blockscout:${result.label}に辿り着いたよ！（多分）`
      : `${result.label}に辿り着いたよ！（多分）`;
  }
  if (result.status === 'hub') {
    return `沢山の資産が集まってるところに辿り着いたよ（約${fmtAmount(result.amount)} ${result.unit}　閾値 ${result.threshold} ${result.unit}）`;
  }
  return SORRY_TITLE;
}

function finalTitle(result) {
  if (result.status === 'labeled') return `終着点: ${result.source === 'Blockscout' ? 'Blockscout:' : ''}${result.label}`;
  return `終着点: 沢山の資産が集まってるところ（約${fmtAmount(result.amount)} ${result.unit}）`;
}

// 受け取った額のうち、何%が次へ移ったか
function ratioText(h) {
  if (!(h.ratio > 0)) return '';
  const pct = Math.round(h.ratio * 100);
  if (pct > 110) return `全額が移動（受け取った額の約${h.ratio.toFixed(1)}倍を、ほかの資金と合わせて）`;
  if (pct > 100) return '全額が移動（合流分を含む）';
  return `${pct}%が移動`;
}

function hopDetail(h, withMerge = true) {
  const extra = [];
  if (h.count > 1) extra.push(`${h.count}件に分けて送金`);
  if (h.swapped) extra.push('スワップ後');
  if (withMerge && h.merge) extra.push(`他から ${h.merge.text} 合流`);
  return extra.length ? `（${extra.join('・')}）` : '';
}

/* =========================================================
 *  図の描画（canvas → そのまま PNG 化できる）
 * ========================================================= */

const C = {
  bg: '#0f1420', panel: '#182033', line: '#2a3550', text: '#e8ecf5', muted: '#94a0bb',
  accent: '#f7b733', ok: '#4cd4a0', start: '#6aa8ff', hub: '#c49bff',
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

// 幅に収まるようにフォントを縮めて描く
function fitText(ctx, text, x, y, maxW, size, family, weight = '') {
  let s = size;
  ctx.font = `${weight} ${s}px ${family}`;
  while (ctx.measureText(text).width > maxW && s > 10) {
    s--;
    ctx.font = `${weight} ${s}px ${family}`;
  }
  ctx.fillText(text, x, y);
}

function shortHash(h) {
  return h.length > 20 ? `${h.slice(0, 10)}…${h.slice(-8)}` : h;
}

// 合流の横箱：他から入ってきたお金を、矢印に向かって合流させて描く
function drawMerge(ctx, merge, x, y, w, h, ax) {
  const bh = 62, lineY = y + 47, by = lineY - bh / 2;   // 線は STEP 行と tx 行のすき間を通す
  roundRect(ctx, x, by, w, bh, 10);
  ctx.fillStyle = C.panel;
  ctx.fill();
  ctx.setLineDash([6, 4]);
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = C.hub;
  ctx.stroke();
  // 箱 → 本線への合流線
  ctx.beginPath();
  ctx.moveTo(x, lineY);
  ctx.lineTo(ax + 14, lineY);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = C.hub;
  ctx.beginPath();
  ctx.moveTo(ax + 6, lineY);
  ctx.lineTo(ax + 16, lineY - 6);
  ctx.lineTo(ax + 16, lineY + 6);
  ctx.closePath();
  ctx.fill();
  fitText(ctx, `合流 ＋${merge.text}`, x + 14, by + 27, w - 28, 15, FONT, 'bold');
  ctx.fillStyle = C.muted;
  fitText(ctx, `他のアドレスから ${merge.count} 件`, x + 14, by + 49, w - 28, 13, FONT);
}

// 若葉マーク（左が黄、右が緑の矢羽根形）
function drawLeaf(ctx, x, y, w) {
  const h = w * 1.5;
  const half = (pts, color) => {
    ctx.beginPath();
    pts.forEach(([px, py], i) => (i ? ctx.lineTo(x + px * w, y + py * h) : ctx.moveTo(x + px * w, y + py * h)));
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
  };
  half([[0, 0], [0.5, 0.3], [0.5, 1], [0, 0.7]], '#ffd400');
  half([[1, 0], [0.5, 0.3], [0.5, 1], [1, 0.7]], '#00a040');
}

function draw(canvas, a, result, when = Date.now()) {
  const W = 1000, PAD = 50, NODE_H = 96, GAP = 120, HEAD = 190, FOOT = 80;
  const nodes = [result.hops[0].from, ...result.hops.map((h) => h.to)];
  const H = HEAD + nodes.length * NODE_H + (nodes.length - 1) * GAP + FOOT;
  const S = 2; // 高解像度
  canvas.width = W * S;
  canvas.height = H * S;
  const ctx = canvas.getContext('2d');
  ctx.scale(S, S);
  ctx.textBaseline = 'alphabetic';

  ctx.fillStyle = C.bg;
  ctx.fillRect(0, 0, W, H);

  // タイトル
  ctx.fillStyle = C.text;
  ctx.font = `bold 30px ${FONT}`;
  ctx.fillText('俺の暗号資産、', PAD, 62);
  const tw = ctx.measureText('俺の暗号資産、').width;
  ctx.fillStyle = C.accent;
  ctx.fillText('どこ行った？', PAD + tw, 62);
  ctx.fillStyle = C.muted;
  ctx.font = `16px ${FONT}`;
  ctx.fillText(`${a.label}　／　調査日時 ${fmtTime(when)} JST`, PAD, 96);

  const endColor = result.status === 'hub' ? C.hub : C.ok;
  ctx.fillStyle = endColor;
  fitText(ctx, `▶ ${verdictText(result)}`, PAD, 134, W - PAD * 2, 20, FONT, 'bold');
  drawLeaf(ctx, PAD + 6, 147, 14);
  ctx.fillStyle = C.text;
  fitText(ctx, CHECK_TEXT, PAD + 30, 164, W - PAD * 2 - 30, 16, FONT, 'bold');

  const last = nodes.length - 1;
  nodes.forEach((addr, i) => {
    const y = HEAD + i * (NODE_H + GAP);
    const isEnd = i === last && i !== 0;
    const color = i === 0 ? C.start : isEnd ? endColor : i === 1 ? C.accent : C.line;
    let title = i === 0 ? '送金元' : i === 1 ? '送金先（入力したアドレス）' : `中継 ${i - 1}`;
    if (isEnd) title = i === 1 ? `送金先 ＝ ${finalTitle(result)}` : finalTitle(result);

    roundRect(ctx, PAD, y, W - PAD * 2, NODE_H, 14);
    ctx.fillStyle = C.panel;
    ctx.fill();
    ctx.lineWidth = isEnd || i <= 1 ? 3 : 1.5;
    ctx.strokeStyle = color;
    ctx.stroke();

    ctx.fillStyle = color === C.line ? C.muted : color;
    fitText(ctx, title, PAD + 22, y + 34, W - PAD * 2 - 44, 15, FONT, 'bold');
    ctx.fillStyle = C.text;
    fitText(ctx, addr, PAD + 22, y + 70, W - PAD * 2 - 44, 19, MONO);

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

      const maxW = (h.merge ? 640 : W - PAD) - ax - 40;
      if (h.merge) drawMerge(ctx, h.merge, W - PAD - 270, y1, 270, y2 - y1, ax);
      ctx.fillStyle = C.accent;
      fitText(ctx, `STEP ${i + 1}　${h.amountText}　${fmtUsd(h.usd)}`, ax + 30, y1 + 38, maxW, 17, FONT, 'bold');
      // 2行目：移動割合（緑）＋ tx・日時
      let tx2 = ax + 30;
      if (h.ratio) {
        ctx.fillStyle = C.ok;
        ctx.font = `bold 14px ${FONT}`;
        const rt = ratioText(h);
        ctx.fillText(rt, tx2, y1 + 66);
        tx2 += ctx.measureText(rt).width + 14;
      }
      ctx.fillStyle = C.muted;
      ctx.fillStyle = C.text;
      ctx.font = `bold 14px ${FONT}`;
      const st = `送金 ${fmtSendTime(h)}`;
      ctx.fillText(st, tx2, y1 + 66);
      tx2 += ctx.measureText(st).width + 14;
      ctx.fillStyle = C.muted;
      fitText(ctx, `tx ${shortHash(h.txid)}　${hopDetail(h, false)}`, tx2, y1 + 66, maxW - (tx2 - ax - 30), 14, MONO);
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

const LEAF_SVG = '<svg viewBox="0 0 24 34" width="13" height="18" aria-hidden="true">'
  + '<path d="M1 1 L12 9 L12 33 L1 25 Z" fill="#ffd400" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/>'
  + '<path d="M23 1 L12 9 L12 33 L23 25 Z" fill="#00a040" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg>';

// 「OKLinkで確認してみよう」：左に若葉マーク、文字はリンク、右に「クリック！」
function checkLink(text) {
  return `<button type="button" class="check-link" data-open-guide aria-label="${esc(text)}（OKLinkでの確認方法を開く）">`
    + `<span class="leaf">${LEAF_SVG}</span>`
    + `<span class="check-text">${esc(text)}</span>`
    + `<span class="leaf-tip">クリック！</span></button>`;
}

function showStatus(cls, html) {
  const el = $('status');
  el.className = cls;
  el.innerHTML = html;
  el.hidden = false;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// OKLink の確認方法ポップアップ
function openGuide(ctx) {
  if (!ctx) return;
  const { a, addr, txid, finalAddr, hops } = ctx;
  const link = (href, text) => `<a href="${esc(href)}" target="_blank" rel="noopener">${esc(text)}</a>`;

  // 追跡した道すじを、OKLink のリンクで順番にたどれるようにする
  const route = (hops || []).length
    ? `<ol class="route">${hops.map((h, i) => {
        const isLast = i === hops.length - 1;
        return `<li><span class="route-step">STEP ${i + 1}</span>`
          + `${link(oklinkTx(a, h.txid), `送金を見る（${shortHash(h.txid)}）`)}`
          + `<span class="route-arrow">→</span>`
          + `${link(oklinkAddr(a, h.to), `${isLast ? 'たどり着いた' : '移動先の'}アドレス（${shortHash(h.to)}）`)}`
          + `${h.ratio ? `<span class="route-ratio">${esc(ratioText(h))}</span>` : ''}</li>`;
      }).join('')}</ol>`
    : '';

  $('guide-links').innerHTML = [
    `<li>${link(oklinkAddr(a, addr), `送金先アドレスをOKLinkで開く（${shortHash(addr)}）`)}</li>`,
    `<li>${link(oklinkTx(a, txid), 'あなたの送金（トランザクション）をOKLinkで開く')}</li>`,
    finalAddr && !sameAddr(finalAddr, addr) ? `<li>${link(oklinkAddr(a, finalAddr), `たどり着いたアドレスをOKLinkで開く（${shortHash(finalAddr)}）`)}</li>` : '',
  ].join('');
  $('guide-route').innerHTML = route;
  $('guide-route-wrap').hidden = !route;
  $('guide-route-wrap').open = false;   // いつも閉じた状態で開く
  $('guide').hidden = false;
  $('guide-close').focus();
}

function closeGuide() {
  $('guide').hidden = true;
}

/* ---------- 結果のキャッシュとクールダウン（APIに優しく） ---------- */

const CACHE_TTL_MS = 30 * 60 * 1000;   // 同じ検索の結果を30分間おぼえておく
const COOLDOWN_SEC = 15;               // 調べたあと、次に押せるまでの秒数

function cacheKey(assetKey, addr, txid) {
  return `oreno-crypto:v2:${assetKey}:${addr.toLowerCase()}:${txid.toLowerCase()}`;
}
function cacheGet(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key) || 'null');
    if (v && Date.now() - v.savedAt < CACHE_TTL_MS) return v;
    localStorage.removeItem(key);
  } catch (_) { /* 使えないブラウザでは無視 */ }
  return null;
}
function cacheSet(key, result) {
  try { localStorage.setItem(key, JSON.stringify({ savedAt: Date.now(), result })); } catch (_) { /* 無視 */ }
}

/* ---------- 調査ログ（api/log.php がある、または server.py で動かしているときだけ保存される） ---------- */

// 失敗しても画面には何も出さない（GitHub Pages など、保存先がない場合は単に無視される）
// 保存できたときは、サーバーが付けた日時（unixtime）を返す
async function sendLog(payload) {
  try {
    const res = await fetch('api/log.php', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return null;
    const j = await res.json();
    return j?.ok && j.time ? Number(j.time) : null;
  } catch (_) { return null; }
}

/* ---------- 結果のJSON（ログ保存・ダウンロード・再現に共通） ---------- */

const JSON_FORMAT = 'where-is-my-crypto';

function buildExport(assetKey, addr, txid, result, error = '', when = Date.now()) {
  return {
    format: JSON_FORMAT,
    version: 1,
    savedAt: Math.floor(when / 1000),   // unixtime（秒）
    input: { asset: assetKey, addr, txid },
    error,
    result: result || null,
  };
}

// 読み込むファイルは誰が作ったか分からないので、型・長さ・種類をすべて確かめてから使う
function sanitizeExport(o) {
  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  const str = (v, n = 200) => (v == null ? '' : String(v).slice(0, n));
  if (!o || typeof o !== 'object' || o.format !== JSON_FORMAT) {
    throw new UserError(o && o.format === 'where-is-my-crypto-plus'
      ? 'これは Plus 版のJSONです。Where is my crypto — Plus のページで読み込んでください。'
      : 'このページで保存したJSONではありません。');
  }
  const assetKey = ASSETS[o.input?.asset] ? o.input.asset : null;
  if (!assetKey) throw new UserError('JSONの暗号資産の種類が正しくありません。');
  const r0 = o.result;
  if (!r0 || typeof r0 !== 'object') throw new UserError('このJSONには調査結果が入っていません（エラーで終わった調査の記録です）。');
  const hops = (Array.isArray(r0.hops) ? r0.hops : []).slice(0, 30).map((h) => ({
    from: str(h?.from, 120), to: str(h?.to, 120), txid: str(h?.txid, 120), time: num(h?.time) || null, lastTime: num(h?.lastTime) || null,
    amountText: str(h?.amountText, 120), usd: num(h?.usd), count: num(h?.count), swapped: !!h?.swapped,
    ratio: num(h?.ratio) || null,
    merge: h?.merge && typeof h.merge === 'object' ? { text: str(h.merge.text, 60), count: num(h.merge.count) } : null,
  })).filter((h) => h.from && h.to);
  if (!hops.length) throw new UserError('JSONの中身が正しくありません。');
  const result = {
    status: ['labeled', 'hub', 'unknown'].includes(r0.status) ? r0.status : 'unknown',
    source: str(r0.source, 40), label: str(r0.label, 120),
    amount: num(r0.amount), threshold: num(r0.threshold), unit: str(r0.unit, 10),
    reason: str(r0.reason, 20), hops,
  };
  return { assetKey, addr: str(o.input?.addr, 120), txid: str(o.input?.txid, 120), result, savedAt: num(o.savedAt) };
}

// ログに残すのは、入力値と到達結果だけ（日時・IP はサーバー側で付ける）
// cachedFrom: 過去ログの結果を再現したときの元の日時（このときはログの行だけ残し、詳細JSONは送らない）
function logPayload(assetKey, addr, txid, result, exportObj, cachedFrom = 0, errorText = '') {
  const reached = result && (result.status === 'labeled' || result.status === 'hub');
  const last = reached ? result.hops[result.hops.length - 1] : null;
  let goalInfo = '';
  if (reached && result.status === 'labeled') {
    goalInfo = `${result.source === 'Blockscout' ? 'Blockscout:' : ''}${result.label}`;
  } else if (reached && result.status === 'hub') {
    goalInfo = `沢山の資産が集まるところ（約${fmtAmount(result.amount)} ${result.unit}／閾値 ${result.threshold} ${result.unit}）`;
  }
  return {
    asset: assetKey,
    address: addr,
    txid,
    result: !result ? 'エラー' : result.status === 'labeled' ? 'ラベル付きアドレスに到達'
      : result.status === 'hub' ? '資産が集まるところに到達' : '不明',
    steps: reached ? result.hops.length : '',
    goal_address: last?.to || '',
    goal_info: goalInfo || (!result && errorText ? `エラー：${errorText}` : ''),
    ...(cachedFrom ? { cached_from: cachedFrom } : { result_json: exportObj }),
  };
}

/* ---------- 過去ログ：同じ入力の調査があれば、その結果をすぐに再現する（APIは呼ばない） ---------- */
// サーバーに保存先がない（GitHub Pages 等）・通信エラーのときは null（ふつうに調べる）
async function lookupPast(assetKey, addr, txid) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 6000);
    let j;
    try {
      const res = await fetch('api/lookup.php', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ asset: assetKey, address: addr, txid }), signal: ctrl.signal });
      if (!res.ok) return null;
      j = await res.json();
    } finally { clearTimeout(t); }
    for (const h of Array.isArray(j?.hits) ? j.hits : []) {
      try {
        const d = sanitizeExport(h.json);
        if (d.assetKey !== assetKey) continue;
        return { ...d, obj: h.json, time: Number(h.time) || d.savedAt };
      } catch (_) { /* 壊れたファイル・エラーで終わった調査は使わない */ }
    }
  } catch (_) { /* 無視 */ }
  return null;
}


/* =========================================================
 *  トランザクションIDだけで始める：送金先を取引から読み取る
 *  0x＋64桁 → Ethereum、64桁の英数字 → Bitcoin
 * ========================================================= */
async function recipientsFromTx(txid) {
  txid = txid.trim();
  if (/^0x[0-9a-fA-F]{64}$/.test(txid)) {
    const a = ASSETS.eth;
    const tx = await apiGet(a, `/transactions/${txid}`);
    if (!tx || !tx.hash) {
      const e = new UserError('このトランザクションは Ethereum 上に見つかりませんでした。BNB Chain（BSC）・Base・Polygon・Arbitrum など、別のチェーンの取引かもしれません（このサイトは Ethereum 本体と Bitcoin のみ対応）。');
      e.notFoundTx = txid;
      throw e;
    }
    const rate = await nativeUsd(a);
    const from = tx.from?.hash || '';
    const map = new Map();
    const add = (obj, sym, amt, usd) => {
      if (!obj?.hash || sameAddr(obj.hash, from) || !(usd > 0)) return;
      const k = obj.hash.toLowerCase();
      const c = map.get(k) || { addr: obj.hash, label: evmLabel(obj).label || '', isContract: !!obj.is_contract, text: [], usd: 0 };
      c.text.push(`${fmtNum(amt)} ${sym}`);
      c.usd += usd;
      map.set(k, c);
    };
    if (tx.status !== 'error' && BigInt(tx.value || '0') > 0n) { const amt = toNum(tx.value, 18); add(tx.to, 'ETH', amt, amt * rate); }
    const tt = await apiGet(a, `/transactions/${txid}/token-transfers?${qs({ type: 'ERC-20' })}`);
    for (const t of tt?.items || []) {
      const r = tokenUsdRate(t.token);
      if (!(r > 0)) continue;   // 価格のないトークン・偽トークンは候補にしない
      const amt = toNum(t.total?.value, Number(t.total?.decimals ?? t.token?.decimals ?? 18));
      add(t.to, t.token?.symbol || '?', amt, amt * r);
    }
    let cands = [...map.values()];
    if (cands.some((c) => !c.isContract)) cands = cands.filter((c) => !c.isContract);
    return { assetKey: 'eth', candidates: cands.sort((x, y) => y.usd - x.usd) };
  }
  if (/^[0-9a-fA-F]{64}$/.test(txid)) {
    const t = await mempoolAdapter.getTx(ASSETS.btc, txid.toLowerCase());
    if (!t) throw new UserError('このトランザクションは Bitcoin 上に見つかりませんでした。IDを確認してください（このサイトは Ethereum 本体と Bitcoin のみ対応）。');
    const ins = new Set(t.ins);
    const cands = t.outs.filter((o) => o.addr && o.value > 0).map((o) => {
      const change = ins.has(o.addr);
      const round = !change && o.value % 100000 === 0;
      return { addr: o.addr, label: '', text: [`${fmtNum(o.value / 1e8)} BTC`], usd: o.value, change, note: change ? 'おつり（送り主のアドレスへ戻る）' : round ? 'きりのいい金額（送金先の可能性が高め）' : '' };
    });
    return { assetKey: 'btc', candidates: cands.sort((x, y) => (x.change - y.change) || (y.note.startsWith('きり') - x.note.startsWith('きり')) || y.usd - x.usd) };
  }
  throw new UserError('トランザクションIDの形が正しくありません（Ethereum は 0x で始まる66文字、Bitcoin は64文字の英数字）。');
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
  let guideCtx = null;
  let forceFresh = false;
  let pickList = null;      // トランザクションIDから読み取った送金先の候補
  let pickedNote = '';      // 候補から選んだときの注記   // 「最新の状態で調べ直す」：過去ログ・30分キャッシュを使わずに調べる

  let cooldownTimer = null;
  const goLabel = $('go').textContent;
  function startCooldown() {
    let left = COOLDOWN_SEC;
    $('go').disabled = true;
    const tick = () => {
      if (left <= 0) {
        clearInterval(cooldownTimer);
        $('go').disabled = false;
        $('go').textContent = goLabel;
        return;
      }
      $('go').textContent = `あと ${left} 秒で再検索できます`;
      left--;
    };
    tick();
    cooldownTimer = setInterval(tick, 1000);
  }

  // 結果の表示（調べた結果・保存したJSONからの再現で共通）
  function renderResult(assetKey, addr, txid, result, note, when, exportObj, fromPast = false) {
    const a = ASSETS[assetKey];
    const finalAddr = result.hops[result.hops.length - 1]?.to;
    guideCtx = { a, addr, txid, finalAddr, hops: result.hops };
    current = { a, result, txid, exportObj, logTime: null };
    const noteHtml = note ? `<small>${esc(note)}${fromPast ? ' <a href="#" data-refresh>最新の状態で調べ直す</a>' : ''}</small>` : '';
    $('after').hidden = false;
    if (result.status === 'unknown') {
      $('result').hidden = true;
      showStatus('sorry', `<strong>${esc(SORRY_TITLE)}</strong>${noteHtml}<div class="check">${checkLink(SORRY_TEXT)}</div>`);
      return;
    }
    showStatus(result.status === 'hub' ? 'hub' : 'ok',
      `<strong>${esc(verdictText(result))}</strong>${noteHtml}<div class="check">${checkLink(CHECK_TEXT)}</div>`);
    draw($('canvas'), a, result, when);
    // 各STEP：送金額と送金のリンク。2つ目以降は「前のSTEPで受け取った送金」と見比べられるように並べる
    $('hops').innerHTML = result.hops.map((h, i) => {
      const prev = result.hops[i - 1];
      return `
      <li>STEP ${i + 1}: ${XLink.html('address', a.oklink, h.from, shortHash(h.from))}
      → ${XLink.html('address', a.oklink, h.to, shortHash(h.to))}
      ${h.ratio ? `<strong class="ratio">${esc(ratioText(h))}</strong>` : ''}${esc(hopDetail(h))}
      <div class="hop-amt">送金額 <b>${esc(h.amountText)}</b> ${esc(fmtUsd(h.usd || 0))}　${XLink.html('tx', a.oklink, h.txid, 'この送金を見る')}${h.count > 1 ? `<small>（${h.count}件のうち1件目）</small>` : ''}</div>
      ${prev ? `<div class="hop-cmp">見比べ方：STEP ${i} で受け取った <b>${esc(prev.amountText)}</b>（${XLink.html('tx', a.oklink, prev.txid, '受け取った送金')}）→ この送金で出ていった <b>${esc(h.amountText)}</b></div>` : ''}
      </li>`;
    }).join('');
    $('result').hidden = false;
  }

  // 保存したJSONから再現（APIは呼ばない）
  async function loadJsonFile(file) {
    if (!file) return;
    try {
      if (file.size > 5 * 1024 * 1024) throw new UserError('ファイルが大きすぎます（5MBまで）。');
      let obj;
      try { obj = JSON.parse(await file.text()); } catch (_) { throw new UserError('JSONとして読み込めませんでした。'); }
      const d = sanitizeExport(obj);
      $('asset').value = d.assetKey;
      $('address').value = d.addr;
      $('txid').value = d.txid;
      const when = (d.savedAt || Date.now() / 1000) * 1000;
      renderResult(d.assetKey, d.addr, d.txid, d.result, `※ 保存データから再現しています（${fmtTime(when)} の調査・APIは呼んでいません）`, when, { ...obj, savedAt: d.savedAt });
      current.logTime = d.savedAt;
    } catch (err) {
      $('result').hidden = true;
      $('after').hidden = true;
      showStatus('error', esc(err instanceof UserError ? err.message : 'JSONを読み込めませんでした。'));
    }
  }

  function downloadJson() {
    if (!current?.exportObj) return;
    const t = current.logTime || current.exportObj.savedAt;
    const blob = new Blob([JSON.stringify({ ...current.exportObj, savedAt: t }, null, 1)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `where-is-my-crypto-${t}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  $('dl-json').addEventListener('click', downloadJson);
  $('load-json').addEventListener('change', (e) => { loadJsonFile(e.target.files[0]); e.target.value = ''; });
  document.addEventListener('dragover', (e) => { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); });
  document.addEventListener('drop', (e) => {
    const f = e.dataTransfer?.files?.[0];
    if (!f) return;
    e.preventDefault();
    if (/\.json$/i.test(f.name) || f.type === 'application/json') loadJsonFile(f);
  });

  $('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if ($('go').disabled) return;
    // 送金先が空欄：トランザクションIDから読み取る（候補が複数なら選んでもらう）
    let fromTxNote = pickedNote;
    pickedNote = '';
    if (!$('address').value.trim()) {
      if (!$('txid').value.trim()) return;
      $('go').disabled = true;
      $('result').hidden = true;
      $('after').hidden = true;
      showStatus('', 'トランザクションIDから送金先を読み取っています…');
      let res;
      try {
        res = await recipientsFromTx($('txid').value);
      } catch (err) {
        console.error(err);
        let html = esc(err instanceof UserError ? err.message : '送金先を読み取れませんでした。送金先アドレスを入力してください。');
        if (err?.notFoundTx) {
          const t = encodeURIComponent(err.notFoundTx);
          html += `<br><small>どのチェーンか確認：<a href="https://bscscan.com/tx/${t}" target="_blank" rel="noopener">BscScan（BNB Chain）で開く</a> ／ <a href="https://blockscout.com/" target="_blank" rel="noopener">Blockscout のマルチチェーン検索（IDを貼り付け）</a></small>`;
        }
        showStatus('error', html);
        return;
      } finally {
        $('go').disabled = false;
      }
      const main = res.candidates.filter((c) => !c.change);
      if (!res.candidates.length) { showStatus('error', 'この取引からは、追跡できる送金先が読み取れませんでした（価格の分からないトークンのみ等）。送金先アドレスを入力してください。'); return; }
      if (main.length === 1) {
        $('asset').value = res.assetKey;
        $('address').value = main[0].addr;
        fromTxNote = `※ 送金先 ${main[0].addr} をトランザクションから読み取りました`;
      } else {
        pickList = res;
        showStatus('', `<strong>${res.assetKey === 'btc' ? 'Bitcoin' : 'Ethereum'} の取引に、送金先の候補が ${res.candidates.length} つあります。追跡したい送金先を選んでください。</strong>`
          + `${res.assetKey === 'btc' ? '<br><small>Bitcoin では、本当の送金先と、送り主へ戻る「おつり」が並ぶのがふつうです。きりのいい金額の方が送金先であることが多いです。</small>' : ''}`
          + `<ul class="pick-list">${res.candidates.map((c, i) => `<li class="${c.change ? 'change' : ''}"><span class="addr">${esc(c.addr)}${c.label ? `<br><small>${esc(c.label)}</small>` : ''}</span>`
            + `<span class="amt">${esc(c.text.join(' ＋ '))}${res.assetKey === 'eth' && c.usd > 0 ? ` ≈ $${Math.round(c.usd).toLocaleString('en-US')}` : ''}</span>`
            + `${c.note ? `<span class="note">${esc(c.note)}</span>` : ''}<button type="button" data-pick="${i}">これを追跡</button></li>`).join('')}</ul>`);
        return;
      }
    }
    // アドレスの形から暗号資産を判定し、選択と違えば自動で切り替える（Ethereum を選んだまま bc1… を入れた等）
    const rawAddr = $('address').value.trim();
    const detected = /^0x[0-9a-fA-F]{40}$/.test(rawAddr) ? 'eth'
      : /^(bc1[02-9ac-hj-np-z]{20,87}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/.test(rawAddr) ? 'btc' : null;
    let switchedNote = '';
    if (detected && detected !== $('asset').value) {
      switchedNote = `※ アドレスの形が ${detected === 'btc' ? 'Bitcoin' : 'Ethereum'} なので、暗号資産を自動で切り替えました`;
      $('asset').value = detected;
    }
    const assetKey = $('asset').value;
    const a = ASSETS[assetKey];
    const addr = $('address').value.trim();
    let txid = $('txid').value.trim();
    if (a.kind === 'utxo') txid = txid.replace(/^0x/i, '').toLowerCase();

    $('result').hidden = true;
    $('after').hidden = true;
    $('go').disabled = true;
    const key = cacheKey(assetKey, addr, txid);
    const fresh = forceFresh;
    forceFresh = false;
    const cached = fresh ? null : cacheGet(key);
    let usedApi = false;

    // 過去に同じ入力の調査がログにあれば、その結果をすぐに再現する（ログの行だけ残し、詳細JSONは保存しない）
    if (!fresh) {
      showStatus('', '過去の調査を確認しています…');
      const past = await lookupPast(assetKey, addr, txid);
      if (past) {
        const when = past.time * 1000;
        renderResult(assetKey, addr, txid, past.result,
          `※ 過去に同じ入力の調査がありました。${fmtTime(when)} の調査結果を再現しています（APIは呼んでいません）`,
          when, { ...past.obj, savedAt: past.time }, true);
        current.logTime = past.time;
        sendLog(logPayload(assetKey, addr, txid, past.result, null, past.time));
        $('go').disabled = false;
        return;
      }
    }

    try {
      let result;
      if (cached) {
        result = cached.result;
      } else {
        usedApi = true;
        showStatus('', '調査中…（1〜2分ほどかかることがあります）');
        reportProgress = (n) => showStatus('', `調査中… STEP ${n} を確認しています（APIに負担をかけないよう、ゆっくり進めています）`);
        result = await trace(a, addr, txid);
        cacheSet(key, result);
      }
      const exportObj = buildExport(assetKey, addr, txid, result);
      const note = [fromTxNote, switchedNote, cached ? `※ ${fmtTime(cached.savedAt)} に調べた結果を表示しています（30分間は再利用します）` : ''].filter(Boolean).join(' ／ ');
      renderResult(assetKey, addr, txid, result, note, Date.now(), exportObj);
      sendLog(logPayload(assetKey, addr, txid, result, exportObj)).then((t) => {
        if (t && current && current.exportObj === exportObj) current.logTime = t;
      });
    } catch (err) {
      console.error(err);
      const msg = err instanceof UserError ? err.message : String(err);
      sendLog(logPayload(assetKey, addr, txid, null, buildExport(assetKey, addr, txid, null, msg), 0, msg));
      current = null;
      $('after').hidden = true;
      let html = esc(err instanceof UserError ? err.message : '予期しないエラーが発生しました。入力内容を確認して、もう一度お試しください。');
      if (err?.notFoundTx) {
        const t = encodeURIComponent(err.notFoundTx);
        html += `<br><small>どのチェーンか確認：<a href="https://bscscan.com/tx/${t}" target="_blank" rel="noopener">BscScan（BNB Chain）で開く</a> ／ <a href="https://blockscout.com/" target="_blank" rel="noopener">Blockscout のマルチチェーン検索（IDを貼り付け）</a></small>`;
      }
      showStatus('error', html);
    } finally {
      reportProgress = () => {};
      if (usedApi) startCooldown();
      else $('go').disabled = false;
    }
  });

  // 若葉マーク → ポップアップ
  $('status').addEventListener('click', (e) => {
    if (e.target.closest('[data-open-guide]')) openGuide(guideCtx);
    const pk = e.target.closest('button[data-pick]');
    if (pk && pickList && !$('go').disabled) {
      const c = pickList.candidates[Number(pk.dataset.pick)];
      $('asset').value = pickList.assetKey;
      $('address').value = c.addr;
      pickedNote = `※ 送金先 ${c.addr} をトランザクションの候補から選びました`;
      pickList = null;
      $('form').requestSubmit();
      return;
    }
    if (e.target.closest('[data-refresh]')) {
      e.preventDefault();
      if ($('go').disabled) return;
      forceFresh = true;
      $('form').requestSubmit();
    }
  });
  $('guide-close').addEventListener('click', closeGuide);
  $('guide').addEventListener('click', (e) => { if (e.target === $('guide')) closeGuide(); });

  // 使用ライブラリ・API のポップアップ
  const closeLibs = () => { $('libs').hidden = true; };
  $('open-libs').addEventListener('click', (e) => {
    e.preventDefault();
    $('lic-self-view').textContent = ($('lic-self') || {}).textContent?.trim() || '';
    $('libs').hidden = false;
    $('libs-close').focus();
  });
  $('libs-close').addEventListener('click', closeLibs);
  $('libs').addEventListener('click', (e) => { if (e.target === $('libs')) closeLibs(); });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeGuide(); closeLibs(); }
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

if (typeof document !== 'undefined' && document.getElementById('form')) init();
