'use strict';

/* =========================================================
 *  Where is my crypto — Plus  追跡エンジン
 *
 *  ・分岐を含めて資金の流れを最大 maxSteps 回（既定50）展開する
 *  ・追跡額の大きいものから順に展開（優先度つきキュー）
 *  ・取引所 / ミキシング / ブリッジ / サービス / 高頻度アドレス / 残留 で止まる
 *  ・最小分岐割合（元の金額に対する%）未満の流れは「少額分散」にまとめる
 *  ・無料APIを利用者のIPから直接呼ぶ。回数上限に達したら途中結果と再開用の状態を返す
 *
 *  Ethereum: ETH と価格の付いた ERC-20 をドル換算で追う（FIFO で割り当て）。
 *            ラベルのないコントラクトへの送金はスワップ等の途中経過として扱う。
 *  Bitcoin : UTXO 単位で追う。合流した取引では入力額の比率で按分する（haircut）。
 *            CoinJoin・入金集約の取引はそこで止める。
 * ========================================================= */

(function (global) {
  const DEFAULTS = {
    maxSteps: 50,
    branchPct: 15,             // 元の金額に対して、この%未満の流れは「少額分散」にまとめる
    hubBtc: 50,                // Bitcoin: 累計入金がこれ以上なら「大口アドレス」
    hubTxCount: 5000,          // Bitcoin: 取引数がこれ以上なら「大口アドレス」
    busyCount: 50,             // Ethereum: 1ページ(50件)の送金が24時間以内に収まれば「高頻度アドレス」
    busyMs: 24 * 3600 * 1000,
    coinjoinEqual: 5,          // 同額の出力がこれ以上 & 入力もこれ以上 → CoinJoin（推定）
    consolidationInputs: 20,   // 入力がこれ以上 & 出力3以下 → 入金集約（サービス）
    pages: 4,                  // Ethereum: 1アドレスで読む一覧の最大ページ数
    intervalBlockscout: 400,   // ミリ秒。リクエスト間隔（2.5回/秒＝150回/分。キーなしの上限300回/分の半分）
    intervalMempool: 600,      // ミリ秒。mempool.space は上限非公開のため控えめに
  };

  // ---------- ラベル判定 ----------
  const EXCHANGE_RE = new RegExp([
    'binance', 'coinbase', 'okx', 'okex', 'bybit', 'kraken', 'bitget', 'kucoin', 'huobi', '\\bhtx\\b', 'gate\\.io',
    'mexc', 'upbit', 'bithumb', 'bitfinex', 'gemini', 'crypto\\.com', 'bitstamp', 'poloniex', 'bitflyer', 'bitbank',
    'coincheck', 'gmo coin', 'zaif', 'sbi vc', 'rakuten', 'bitpoint', 'dmm bitcoin', 'bitmart', 'lbank', 'whitebit',
    'deribit', 'robinhood', 'bitvavo', 'bitso', 'coinone', 'korbit', 'indodax', 'wazirx', 'bitpanda', 'luno',
    'hitbtc', 'bittrex', '\\bftx\\b', 'exmo', 'bingx', 'phemex', 'coinex', 'ascendex', 'probit', 'btcturk', 'bitkub',
    'coins\\.ph', 'paxos', 'bitrue', 'xt\\.com', 'toobit', 'btse', 'blofin', 'weex', 'hashkey',
  ].join('|'), 'i');
  const MIXER_RE = /tornado|mixer|railgun|blender|sinbad|chipmixer|cryptomixer|wasabi|samourai|whirlpool|coinjoin|privacy pool|aztec/i;
  const BRIDGE_RE = /bridge|wormhole|stargate|across protocol|\bhop protocol\b|synapse|layerzero|celer|multichain|orbiter|thorchain|allbridge|debridge|rhino\.fi|socket/i;
  const DEX_RE = /\bdex\b|decentralized|swap|router|aggregator|1inch|exchange proxy|paraswap|cow protocol|uniswap|sushi|curve|balancer|pancake|kyber|odos|0x protocol|metamask swap|okx dex/i;
  const BAD_RE = /phish|scam|fake|hack|exploit|drainer|heist|attacker|fraud/i;

  const KNOWN_BTC = {
    '34xp4vRoCGJym3xR7yCVPFHoCNxv4Twseo': 'Binance（コールドウォレット）',
    '3M219KR5vEneNb47ewrPfWyb5jQ2DjxRP6': 'Binance（コールドウォレット）',
    'bc1qm34lsc65zpw79lxes69zkqmk6ee3ewf0j77s3h': 'Binance（ホットウォレット）',
    '3LYJfcfHPXYJreMsASk2jkn69LWEYKzexb': 'Binance（BTCB準備金）',
    'bc1ql49ydapnjafl5t2cp9zqpjwe6pdgmxy98859v2': 'Robinhood（コールドウォレット）',
    'bc1qgdjqv0av3q56jvd82tkdjpy7gdp9ut8tlqmgrpmv24sq90ecnvqqjwvw97': 'Bitfinex（コールドウォレット）',
    '1Ay8vMC7R1UbyCCZRVULMV7iQpHSAbguJP': 'Upbit（コールドウォレット）',
  };

  const STABLE_RE = /^(usdt|usdc|dai|usde|fdusd|tusd|pyusd|usdt0|usdc\.e|usd₮0?)$/i;

  // Blockscout のアドレス情報から、名前と種類を判定する
  function evmClassify(obj) {
    const tags = obj?.metadata?.tags || [];
    const named = tags.filter((t) => t.tagType === 'name').map((t) => t.name);
    const protocol = tags.filter((t) => t.tagType === 'protocol').map((t) => t.name);
    const generic = tags.filter((t) => t.tagType === 'generic').map((t) => String(t.name));
    const pub = (obj?.public_tags || []).map((t) => t.display_name || t.label || t.name).filter(Boolean);
    const all = [...named, ...pub, ...protocol, ...generic, obj?.is_contract ? obj?.name || '' : ''].join(' | ');
    const bad = BAD_RE.test(all);
    const label = bad ? '' : (named[0] || pub[0] || protocol[0] || (obj?.is_contract ? obj?.name || '' : ''));
    const isContract = !!obj?.is_contract;
    let kind = null;
    if (!bad) {
      if (MIXER_RE.test(all)) kind = 'mixer';
      else if (BRIDGE_RE.test(all)) kind = 'bridge';
      else if (DEX_RE.test(all)) kind = 'dex';
      else if (EXCHANGE_RE.test(all) || generic.some((g) => /exchange|hot wallet|cold wallet|\bcex\b/i.test(g))) kind = 'exchange';
      else if (label && isContract) kind = 'service';
    }
    return { label, kind, isContract, flagged: bad };
  }

  // ---------- ユーティリティ ----------
  class TraceError extends Error {}
  class TraceAbort extends Error {}
  // 無料APIの回数上限・一時的な不調：途中結果を返して、時間をおいて再開できる
  class TracePause extends TraceError {}
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const lower = (a) => String(a || '').toLowerCase();
  const short = (h) => (h && h.length > 16 ? `${h.slice(0, 8)}…${h.slice(-6)}` : h || '');
  const qs = (p) => Object.entries(p || {})
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  const toNum = (raw, dec) => Number(raw || 0) / 10 ** dec;

  // ---------- リクエスト（間隔をあけ、混雑時は待って再試行） ----------
  class Fetcher {
    constructor(log) {
      this.log = log;
      this.last = {};
      this.cache = new Map();
      this.calls = 0;
      this.stopped = false;
    }

    async get(url, host, interval, tries = 3) {
      if (this.cache.has(url)) return this.cache.get(url);
      for (let i = 1; ; i++) {
        if (this.stopped) throw new TraceAbort();
        const wait = (this.last[host] || 0) + interval - Date.now();
        if (wait > 0) await sleep(wait);
        this.last[host] = Date.now();
        this.calls++;
        let res;
        try {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 30000);
          try { res = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } }); } finally { clearTimeout(t); }
        } catch (_) {
          if (i >= tries) throw new TracePause(`${host} に接続できませんでした（通信の不調か、回数上限による遮断の可能性）`);
          await sleep(3000 * i);
          continue;
        }
        if ([400, 404, 422].includes(res.status)) { this.cache.set(url, null); return null; }
        if (res.status === 429 || res.status === 403 || res.status === 401 || res.status >= 500) {
          if (i >= tries) {
            throw new TracePause(res.status >= 500
              ? `${host} のサーバーが不調です（${res.status}）`
              : `${host} の無料APIの回数上限に達しました（${res.status}）`);
          }
          const ra = Number(res.headers.get('Retry-After'));
          const ms = ra > 0 ? Math.min(ra * 1000, 30000) : 4000 * 2 ** (i - 1);
          this.log?.('wait', `${host} が混雑しています（${res.status}）。${Math.round(ms / 1000)}秒待って再試行します`);
          await sleep(ms);
          continue;
        }
        if (!res.ok) throw new TraceError(`APIエラー（${host}・${res.status}）`);
        let json;
        try { json = await res.json(); } catch (_) {
          // ボット対策の確認画面（HTML）などが返った場合
          if (i >= tries) throw new TracePause(`${host} から想定外の応答がありました（混雑・アクセス制限の可能性）`);
          await sleep(2000 * i);
          continue;
        }
        this.cache.set(url, json);
        return json;
      }
    }
  }

  // ---------- 追跡結果（グラフ）の入れ物 ----------
  class Graph {
    constructor() {
      this.nodes = new Map();
      this.edges = new Map();
    }
    toJSON() { return { nodes: [...this.nodes.values()], edges: [...this.edges.values()] }; }
    static from(o) {
      const g = new Graph();
      for (const n of o.nodes) g.nodes.set(n.id, n);
      for (const e of o.edges) g.edges.set(`${e.from}>${e.to}`, e);
      return g;
    }
    node(id, init) {
      if (!this.nodes.has(id)) this.nodes.set(id, { id, inValue: 0, expanded: false, ...init });
      return this.nodes.get(id);
    }
    edge(from, to, value, info = {}) {
      const key = `${from}>${to}`;
      const e = this.edges.get(key) || { from, to, value: 0, txids: [], count: 0, time: info.time || null, assets: {}, swapped: false };
      e.value += value;
      e.count += info.count || 1;
      if (info.txid && !e.txids.includes(info.txid) && e.txids.length < 20) e.txids.push(info.txid);
      if (info.time && (!e.time || info.time < e.time)) e.time = info.time;
      for (const [sym, amt] of Object.entries(info.assets || {})) e.assets[sym] = (e.assets[sym] || 0) + amt;
      if (info.swapped) e.swapped = true;
      this.edges.set(key, e);
      this.nodes.get(to).inValue += value;
      return e;
    }
  }

  // 優先度つきキュー（追跡額の大きい順）
  class Queue {
    constructor(items = []) { this.items = items; }
    push(it) { this.items.push(it); this.items.sort((a, b) => b.value - a.value); }
    pop() { return this.items.shift(); }
    get size() { return this.items.length; }
  }

  /* =========================================================
   *  Ethereum
   * ========================================================= */

  class EvmSource {
    constructor(f, opt) {
      this.f = f;
      this.opt = opt;
      this.base = 'https://eth.blockscout.com/api/v2';   // 公開APIを利用者のブラウザ（IP）から直接呼ぶ
      this.rate = null;
      this.symbol = 'ETH';
    }
    url(path, params) {
      const q = qs(params);
      return `${this.base}${path}${q ? `?${q}` : ''}`;
    }
    get(path, params) {
      return this.f.get(this.url(path, params), 'Blockscout', this.opt.intervalBlockscout);
    }
    async price() {
      if (this.rate == null) this.rate = Number((await this.get('/stats'))?.coin_price || 0);
      return this.rate;
    }
    tokenRate(token) {
      const r = Number(token?.exchange_rate);
      if (r > 0) return r;
      return STABLE_RE.test(token?.symbol || '') ? 1 : 0;   // 価格のないトークン（偽トークン等）は0
    }

    // 新しい順の一覧から since 以降を集める。1ページ目が全部 since 以降で24時間以内なら高頻度
    async collect(path, params, since) {
      let page = { ...params };
      const out = [];
      let busy = false;
      for (let i = 0; i < this.opt.pages; i++) {
        const res = await this.get(path, page);
        const items = res?.items || [];
        let older = false;
        for (const it of items) {
          if (Date.parse(it.timestamp) >= since) out.push(it);
          else older = true;
        }
        if (i === 0 && items.length >= this.opt.busyCount && !older) {
          const span = Date.parse(items[0].timestamp) - Date.parse(items[items.length - 1].timestamp);
          if (span <= this.opt.busyMs) busy = true;
        }
        if (older || !res?.next_page_params || busy) break;
        page = { ...params, ...res.next_page_params };
      }
      return { items: out, busy };
    }

    async outflows(addr, since) {
      const rate = await this.price();
      const nat = await this.collect(`/addresses/${addr}/transactions`, { filter: 'from' }, since);
      const tok = await this.collect(`/addresses/${addr}/token-transfers`, { type: 'ERC-20', filter: 'from' }, since);
      const flows = [];
      for (const it of nat.items) {
        if (it.status === 'error' || !it.to?.hash || BigInt(it.value || '0') === 0n) continue;
        const amt = toNum(it.value, 18);
        flows.push({ to: it.to.hash, toObj: it.to, txid: it.hash, time: Date.parse(it.timestamp), sym: this.symbol, amt, value: amt * rate });
      }
      for (const it of tok.items) {
        if (lower(it.from?.hash) !== lower(addr) || !it.to?.hash) continue;
        const dec = Number(it.total?.decimals ?? it.token?.decimals ?? 18);
        const amt = toNum(it.total?.value, dec);
        const value = amt * this.tokenRate(it.token);
        if (value <= 0) continue;
        flows.push({ to: it.to.hash, toObj: it.to, txid: it.transaction_hash, time: Date.parse(it.timestamp), sym: it.token?.symbol || '?', amt, value });
      }
      flows.sort((a, b) => a.time - b.time);
      return { flows: flows.filter((x) => lower(x.to) !== lower(addr)), busy: nat.busy || tok.busy };
    }

    async start(addr, txid) {
      const tx = await this.get(`/transactions/${txid}`);
      if (!tx) throw new TraceError('トランザクションが見つかりませんでした');
      const time = Date.parse(tx.timestamp);
      if (lower(tx.to?.hash) === lower(addr) && BigInt(tx.value || '0') > 0n) {
        const amt = toNum(tx.value, 18);
        return { from: tx.from.hash, fromObj: tx.from, toObj: tx.to, value: amt * (await this.price()), time, txid: tx.hash, assets: { ETH: amt } };
      }
      const res = await this.get(`/transactions/${txid}/token-transfers`, { type: 'ERC-20' });
      const hits = (res?.items || []).filter((t) => lower(t.to?.hash) === lower(addr)).map((t) => {
        const amt = toNum(t.total?.value, Number(t.total?.decimals ?? t.token?.decimals ?? 18));
        return { t, amt, value: amt * this.tokenRate(t.token) };
      }).filter((h) => h.value > 0).sort((a, b) => b.value - a.value);
      if (!hits.length) throw new TraceError('このトランザクションに、入力した送金先アドレスへの送金が見つかりませんでした');
      const h = hits[0];
      return { from: h.t.from.hash, fromObj: h.t.from, toObj: h.t.to, value: h.value, time, txid: tx.hash, assets: { [h.t.token?.symbol || '?']: h.amt } };
    }
  }

  async function traceEvm(src, addr, txid, opt, log, resume) {
    let g, total, q, steps, sourceId, startId;
    if (resume) {
      g = Graph.from(resume.graph);
      ({ total, steps, sourceId, startId } = resume);
      q = new Queue(resume.queue);
      src.rate = resume.rate;
      log('info', `前回の続きから再開します（STEP ${steps} まで調査済み・残り ${q.size} 件）`);
    } else {
      g = new Graph();
      const st = await src.start(addr, txid);
      total = st.value;
      if (!(total > 0)) throw new TraceError('送金額をドル換算できませんでした（価格の分からないトークン）');
      log('info', `開始: ${short(addr)} が受け取った ${fmtAssets(st.assets)}（約$${fmtUsd(total)}）を追跡します`);
      const source = g.node(`a:${lower(st.from)}`, { kind: 'source', addr: st.from, label: evmClassify(st.fromObj).label, depth: 0 });
      const c0 = evmClassify(st.toObj);
      const startNode = g.node(`a:${lower(addr)}`, { kind: 'start', addr: st.toObj.hash, label: c0.label, depth: 1 });
      g.edge(source.id, startNode.id, total, { txid: st.txid, time: st.time, assets: st.assets });
      sourceId = source.id;
      startId = startNode.id;
      q = new Queue();
      steps = 0;
      if (c0.kind === 'exchange' || c0.kind === 'mixer' || c0.kind === 'bridge') {
        startNode.kind = c0.kind;
        log('hit', `入力したアドレス自体が ${kindName(c0.kind)}（${c0.label}）です`);
      } else {
        q.push({ id: startNode.id, addr: st.toObj.hash, value: total, since: st.time, depth: 1, sym: Object.keys(st.assets)[0] });
      }
    }
    const minBranch = total * opt.branchPct / 100;

    let stopReason = 'done';
    let pauseMessage = '';
    while (q.size) {
      if (steps >= opt.maxSteps) { stopReason = 'steps'; break; }
      if (src.f.stopped) { stopReason = 'user'; break; }
      const it = q.pop();
      const node = g.nodes.get(it.id);
      steps++;
      log('step', `[${steps}/${opt.maxSteps}] ${short(it.addr)} を調査（追跡額 約$${fmtUsd(it.value)}）`, { steps });

      let out;
      try {
        out = await src.outflows(it.addr, it.since);
      } catch (e) {
        if (e instanceof TraceAbort) { stopReason = 'user'; q.push(it); steps--; break; }
        if (e instanceof TracePause) { stopReason = 'quota'; pauseMessage = e.message; q.push(it); steps--; break; }
        throw e;
      }
      node.expanded = true;
      if (out.busy) {
        node.kind = 'hub';
        node.note = '送金が非常に多いアドレス（サービス・取引所の可能性）';
        log('hit', `${short(it.addr)} は高頻度アドレス（サービスの可能性）のため、ここで止めます`);
        continue;
      }

      // FIFO 割り当て
      let remaining = it.value;
      const alloc = new Map();
      let contractSkipped = { value: 0, obj: null };
      for (const fl of out.flows) {
        if (remaining <= it.value * 0.005) break;
        const c = evmClassify(fl.toObj);
        if (fl.toObj.is_contract && !['exchange', 'mixer', 'bridge'].includes(c.kind)) {
          // スワップ・DeFi 等のコントラクト呼び出し：お金はアドレスに残る（別トークンで戻る）とみなす
          if (fl.value > contractSkipped.value) contractSkipped = { value: fl.value, obj: fl.toObj, c };
          contractSkipped.total = (contractSkipped.total || 0) + fl.value;
          continue;
        }
        const take = Math.min(fl.value, remaining);
        remaining -= take;
        const k = lower(fl.to);
        const a = alloc.get(k) || { to: fl.to, toObj: fl.toObj, c, value: 0, count: 0, txid: fl.txid, time: fl.time, assets: {}, maxFlow: 0 };
        a.value += take;
        a.count++;
        a.assets[fl.sym] = (a.assets[fl.sym] || 0) + fl.amt * (take / fl.value);
        if (take > a.maxFlow) { a.maxFlow = take; a.txid = fl.txid; }
        alloc.set(k, a);
      }

      const branches = [...alloc.values()].sort((a, b) => b.value - a.value);
      let dust = { value: 0, count: 0 };
      let made = 0;
      for (const b of branches) {
        if (b.value < minBranch) { dust.value += b.value; dust.count += b.count; continue; }
        const id = `a:${lower(b.to)}`;
        const existed = g.nodes.has(id);
        const swapped = Object.keys(b.assets).some((s) => s !== it.sym);
        const n = g.node(id, { kind: 'addr', addr: b.to, label: b.c.label, depth: it.depth + 1 });
        g.edge(node.id, id, b.value, { txid: b.txid, time: b.time, count: b.count, assets: b.assets, swapped });
        made++;
        if (b.c.kind === 'exchange' || b.c.kind === 'mixer' || b.c.kind === 'bridge') {
          n.kind = b.c.kind;
          log('hit', `${kindName(b.c.kind)}に到達: ${b.c.label || short(b.to)}（約$${fmtUsd(b.value)}）`);
          continue;
        }
        if (existed && n.expanded) {
          log('info', `${short(b.to)} は追跡済みのルートに合流（約$${fmtUsd(b.value)}）`);
          n.merged = (n.merged || 0) + b.value;
          continue;
        }
        if (b.c.label && !n.label) n.label = b.c.label;
        const qi = q.items.find((x) => x.id === id);
        if (qi) { qi.value += b.value; qi.since = Math.min(qi.since, b.time); q.items.sort((x, y) => y.value - x.value); }
        else q.push({ id, addr: b.to, value: b.value, since: b.time, depth: it.depth + 1, sym: Object.keys(b.assets)[0] });
      }
      if (dust.value > 0) {
        const id = `dust:${node.id}`;
        g.node(id, { kind: 'dust', label: `少額分散 ${dust.count}件`, depth: it.depth + 1 });
        g.edge(node.id, id, dust.value, { count: dust.count });
      }
      // 送り出されずに残った分
      if (remaining >= minBranch) {
        if (contractSkipped.total >= minBranch) {
          const cv = Math.min(remaining, contractSkipped.total);
          const id = `contract:${lower(contractSkipped.obj.hash)}`;
          g.node(id, { kind: 'contract', addr: contractSkipped.obj.hash, label: contractSkipped.c.label || 'コントラクト（DeFi・スワップ等）', depth: it.depth + 1 });
          g.edge(node.id, id, cv, {});
          remaining -= cv;
          log('info', `${short(it.addr)} からコントラクトへ（約$${fmtUsd(cv)}・${contractSkipped.c.label || 'DeFi/スワップ等'}）`);
        }
        if (remaining >= minBranch) {
          const id = `rest:${node.id}`;
          g.node(id, { kind: 'rest', label: '残留（未移動）', depth: it.depth + 1 });
          g.edge(node.id, id, remaining, {});
        }
      }
      if (made > 1) log('branch', `${short(it.addr)} から ${made} 方向に分岐`);
    }

    // 再開用の状態（未追跡の印を付ける前に保存）
    const state = q.size ? JSON.parse(JSON.stringify({ asset: 'eth', graph: g, queue: q.items, steps, total, rate: src.rate, sourceId, startId })) : null;
    // 展開しきれなかったもの
    for (const it of q.items) {
      const n = g.nodes.get(it.id);
      if (!n.expanded) { n.kind = 'limit'; n.note = '未追跡（ステップ上限・中断）'; }
    }
    return finish(g, { total, unit: 'usd', steps, calls: src.f.calls, stopReason, pauseMessage, state, startId, sourceId });
  }

  /* =========================================================
   *  Bitcoin
   * ========================================================= */

  class BtcSource {
    constructor(f, opt) {
      this.f = f;
      this.opt = opt;
      this.apis = [['https://mempool.space/api', 'mempool.space'], ['https://blockstream.info/api', 'blockstream.info']];
      this.statsCache = new Map();
      this.usd = null;
    }
    async get(path) {
      let err;
      for (const [base, host] of this.apis) {
        try { return await this.f.get(base + path, host, this.opt.intervalMempool, 3); } catch (e) {
          if (e instanceof TraceAbort) throw e;
          err = e;
        }
      }
      throw err;
    }
    async price() {
      if (this.usd == null) {
        try { this.usd = Number((await this.f.get('https://mempool.space/api/v1/prices', 'mempool.space', this.opt.intervalMempool, 2))?.USD || 0); } catch (e) {
          if (e instanceof TraceAbort) throw e;
          this.usd = 0;
        }
      }
      return this.usd;
    }
    async tx(txid) {
      const t = await this.get(`/tx/${txid}`);
      if (!t) return null;
      return {
        txid: t.txid,
        time: t.status?.block_time ? t.status.block_time * 1000 : null,
        vin: t.vin.map((v) => ({ addr: v.prevout?.scriptpubkey_address, value: v.prevout?.value || 0 })),
        vout: t.vout.map((o) => ({ addr: o.scriptpubkey_address, value: o.value })),
      };
    }
    async outspends(txid) { return (await this.get(`/tx/${txid}/outspends`)) || []; }
    async stats(addr) {
      if (!this.statsCache.has(addr)) this.statsCache.set(addr, (await this.get(`/address/${addr}`))?.chain_stats || null);
      return this.statsCache.get(addr);
    }
  }

  async function traceBtc(src, addr, txid, opt, log, resume) {
    let g, total, q, steps, sourceId, startId, usd, hubChecked;
    if (resume) {
      g = Graph.from(resume.graph);
      ({ total, steps, sourceId, startId, usd } = resume);
      q = new Queue(resume.queue);
      hubChecked = new Set(resume.hubChecked || []);
      src.usd = usd;
      log('info', `前回の続きから再開します（STEP ${steps} まで調査済み・残り ${q.size} 件）`);
    } else {
      g = new Graph();
      const t0 = await src.tx(txid);
      if (!t0) throw new TraceError('トランザクションが見つかりませんでした');
      const outs = t0.vout.map((o, i) => ({ ...o, i })).filter((o) => o.addr === addr);
      if (!outs.length) throw new TraceError('このトランザクションに、入力した送金先アドレスへの出力が見つかりませんでした');
      total = outs.reduce((s, o) => s + o.value, 0);
      usd = await src.price();
      log('info', `開始: ${short(addr)} が受け取った ${(total / 1e8).toFixed(8)} BTC を追跡します`);
      const sender = t0.vin[0]?.addr || '(不明)';
      const source = g.node(`a:${sender}`, { kind: 'source', addr: sender, label: KNOWN_BTC[sender] || '', depth: 0 });
      const startNode = g.node(`a:${addr}`, { kind: 'start', addr, label: KNOWN_BTC[addr] || '', depth: 1 });
      g.edge(source.id, startNode.id, total, { txid, time: t0.time, assets: { BTC: total / 1e8 } });
      sourceId = source.id;
      startId = startNode.id;
      q = new Queue();
      steps = 0;
      hubChecked = new Set();
      if (KNOWN_BTC[addr]) { startNode.kind = 'exchange'; log('hit', `入力したアドレス自体が取引所（${KNOWN_BTC[addr]}）です`); }
      else for (const o of outs) q.push({ id: startNode.id, addr, txid, vout: o.i, value: o.value, depth: 1 });
    }
    const minBranch = total * opt.branchPct / 100;

    let stopReason = 'done';
    let pauseMessage = '';
    while (q.size) {
      if (steps >= opt.maxSteps) { stopReason = 'steps'; break; }
      if (src.f.stopped) { stopReason = 'user'; break; }
      const it = q.pop();
      const node = g.nodes.get(it.id);
      steps++;
      log('step', `[${steps}/${opt.maxSteps}] ${short(it.addr)} の出力を調査（追跡額 ${(it.value / 1e8).toFixed(6)} BTC）`, { steps });

      try {
        // 大口アドレス判定（入力したアドレス以外、1アドレス1回）
        if (it.depth >= 2 && !hubChecked.has(it.addr)) {
          hubChecked.add(it.addr);
          const s = await src.stats(it.addr);
          if (s && (s.tx_count >= opt.hubTxCount || s.funded_txo_sum >= opt.hubBtc * 1e8)) {
            node.kind = 'hub';
            node.note = `累計入金 ${(s.funded_txo_sum / 1e8).toFixed(2)} BTC・取引 ${s.tx_count.toLocaleString()} 件`;
            node.expanded = true;
            log('hit', `${short(it.addr)} は大口アドレス（${node.note}）のため、ここで止めます`);
            continue;
          }
        }
        const os = await src.outspends(it.txid);
        const sp = os[it.vout];
        node.expanded = true;
        if (!sp?.spent) {
          const id = `rest:${node.id}`;
          g.node(id, { kind: 'rest', label: '残留（未使用）', depth: it.depth + 1 });
          g.edge(node.id, id, it.value, {});
          continue;
        }
        const nx = await src.tx(sp.txid);
        if (!nx) continue;
        const inTotal = nx.vin.reduce((s, v) => s + v.value, 0) || it.value;
        const share = Math.min(1, it.value / inTotal);

        // CoinJoin（同額の出力が多数・入力も多数）
        const freq = {};
        for (const o of nx.vout) freq[o.value] = (freq[o.value] || 0) + 1;
        const maxEq = Math.max(0, ...Object.values(freq));
        if (maxEq >= opt.coinjoinEqual && nx.vin.length >= opt.coinjoinEqual) {
          const id = `mix:${nx.txid}`;
          g.node(id, { kind: 'mixer', label: `CoinJoin（推定・同額出力${maxEq}件）`, depth: it.depth + 1, txid: nx.txid });
          g.edge(node.id, id, it.value, { txid: nx.txid, time: nx.time });
          log('hit', `ミキシング（CoinJoin 推定）に入りました（${(it.value / 1e8).toFixed(6)} BTC）`);
          continue;
        }
        // 入金集約（入力多数・出力少数）
        if (nx.vin.length >= opt.consolidationInputs && nx.vout.length <= 3) {
          const best = nx.vout.reduce((m, o) => (o.value > m.value ? o : m));
          const id = `a:${best.addr}`;
          const n = g.node(id, { kind: 'service', addr: best.addr, label: KNOWN_BTC[best.addr] || `入金集約（入力${nx.vin.length}件）`, depth: it.depth + 1 });
          if (KNOWN_BTC[best.addr]) n.kind = 'exchange';
          g.edge(node.id, id, it.value, { txid: nx.txid, time: nx.time });
          log('hit', `入力 ${nx.vin.length} 件の集約取引に入りました（取引所・サービスの可能性）`);
          continue;
        }
        // 按分して各出力へ
        let dust = { value: 0, count: 0 };
        let made = 0;
        nx.vout.forEach((o, i) => {
          if (!o.addr || o.value <= 0) return;
          const v = o.value * share;
          if (v < minBranch) { dust.value += v; dust.count++; return; }
          const id = `a:${o.addr}`;
          const existed = g.nodes.has(id);
          const n = g.node(id, { kind: 'addr', addr: o.addr, label: KNOWN_BTC[o.addr] || '', depth: it.depth + 1 });
          if (id !== node.id) g.edge(node.id, id, v, { txid: nx.txid, time: nx.time, assets: { BTC: v / 1e8 } });
          made++;
          if (KNOWN_BTC[o.addr]) {
            n.kind = 'exchange';
            log('hit', `取引所に到達: ${KNOWN_BTC[o.addr]}（${(v / 1e8).toFixed(6)} BTC）`);
            return;
          }
          if (existed && n.kind !== 'addr' && n.kind !== 'start') return;
          q.push({ id, addr: o.addr, txid: nx.txid, vout: i, value: v, depth: it.depth + 1 });
        });
        if (dust.value > 0) {
          const id = `dust:${node.id}`;
          g.node(id, { kind: 'dust', label: `少額分散 ${dust.count}件`, depth: it.depth + 1 });
          g.edge(node.id, id, dust.value, { count: dust.count });
        }
        if (share < 0.95) log('info', `他の資金と合流（追跡分は入力の ${(share * 100).toFixed(1)}%）。按分して追跡します`);
        if (made > 1) log('branch', `${short(it.addr)} から ${made} 方向に分岐`);
      } catch (e) {
        if (e instanceof TraceAbort) { stopReason = 'user'; q.push(it); steps--; break; }
        if (e instanceof TracePause) {
          stopReason = 'quota'; pauseMessage = e.message; q.push(it); steps--;
          hubChecked.delete(it.addr);   // 再開時にもう一度確かめる（グラフは API 応答がそろうまで変更していない）
          break;
        }
        throw e;
      }
    }
    const state = q.size ? JSON.parse(JSON.stringify({ asset: 'btc', graph: g, queue: q.items, steps, total, usd, sourceId, startId, hubChecked: [...hubChecked] })) : null;
    for (const it of q.items) {
      const n = g.nodes.get(it.id);
      const id = `limit:${it.id}`;
      g.node(id, { kind: 'limit', label: '未追跡（ステップ上限・中断）', depth: (n.depth || 0) + 1 });
      g.edge(it.id, id, it.value, {});
    }
    return finish(g, { total, unit: 'btc', usdPerBtc: usd, steps, calls: src.f.calls, stopReason, pauseMessage, state, startId, sourceId });
  }

  /* =========================================================
   *  集計
   * ========================================================= */

  const TERMINAL = ['exchange', 'mixer', 'bridge', 'service', 'hub', 'contract', 'rest', 'dust', 'limit'];

  function kindName(k) {
    return {
      exchange: '取引所', mixer: 'ミキシング', bridge: 'ブリッジ（他チェーンへ）', service: 'サービス', hub: '高頻度・大口アドレス',
      contract: 'コントラクト（DeFi等）', rest: '残留（未移動）', dust: '少額分散', limit: '未追跡', merged: '追跡済みルートへ合流',
    }[k] || k;
  }

  function finish(g, meta) {
    const nodes = [...g.nodes.values()];
    const edges = [...g.edges.values()];
    // 行き先の集計：終点ノードへ入った額
    const groups = new Map();
    for (const n of nodes) {
      let kind = n.kind;
      let value = n.inValue;
      if (!TERMINAL.includes(kind)) {
        if (n.merged) { kind = 'merged'; value = n.merged; } else continue;
      }
      // 取引所はウォレットごとではなく会社ごとにまとめる（例: Binance: Hot Wallet 14 → Binance）
      const entity = kind === 'exchange' ? exchangeEntity(n.label) : (n.label || short(n.addr));
      const name = kind === 'exchange' || kind === 'mixer' || kind === 'bridge' || kind === 'service'
        ? `${kindName(kind)}：${entity}` : kindName(kind);
      const gkey = `${kind}|${name}`;
      const gr = groups.get(gkey) || { kind, name, value: 0, nodes: [] };
      gr.value += value;
      gr.nodes.push(n.id);
      groups.set(gkey, gr);
    }
    const summary = [...groups.values()].sort((a, b) => b.value - a.value).map((s) => ({ ...s, pct: (s.value / meta.total) * 100 }));
    // 種類ごとの合計
    const catOf = (k) => (['service', 'contract', 'hub'].includes(k) ? 'service' : k);
    const cats = {};
    for (const s of summary) cats[catOf(s.kind)] = (cats[catOf(s.kind)] || 0) + s.pct;
    const categories = Object.entries(cats).sort((a, b) => b[1] - a[1])
      .map(([k, p]) => ({ kind: k, name: k === 'service' ? 'サービス・コントラクト・大口' : kindName(k), pct: p }));
    // 主要ルート：もっとも大きい「到達先」（取引所・ミキシング等を優先）までの最大流パス
    const priority = ['exchange', 'mixer', 'bridge', 'service', 'hub', 'contract'];
    const goal = summary.find((s) => priority.includes(s.kind)) || summary[0] || null;
    let mainPath = [];
    if (goal) {
      const target = goal.nodes.map((id) => g.nodes.get(id)).sort((a, b) => b.inValue - a.inValue)[0];
      mainPath = bestPath(edges, meta.sourceId, target.id);
    }
    return { ...meta, nodes, edges, summary, categories, goal, mainPath };
  }

  // 根から目的ノードまで、通る金額の最小値が最大になる道（ボトルネック最大パス）
  function bestPath(edges, from, to) {
    const out = new Map();
    for (const e of edges) { if (!out.has(e.from)) out.set(e.from, []); out.get(e.from).push(e); }
    const best = new Map([[from, { cap: Infinity, prev: null }]]);
    const stack = [from];
    let guard = 0;
    while (stack.length && guard++ < 20000) {
      const u = stack.pop();
      for (const e of out.get(u) || []) {
        const cap = Math.min(best.get(u).cap, e.value);
        if (!best.has(e.to) || best.get(e.to).cap < cap) { best.set(e.to, { cap, prev: u }); stack.push(e.to); }
      }
    }
    if (!best.has(to)) return [];
    const path = [to];
    let cur = to;
    while (best.get(cur).prev && path.length < 500) { cur = best.get(cur).prev; path.unshift(cur); }
    return path;
  }

  function exchangeEntity(label) {
    const base = String(label || '').split(/[:：(（]/)[0].replace(/\s+\d+$/, '').trim();
    return base || label || '取引所';
  }

  function fmtUsd(v) { return Math.round(v).toLocaleString('en-US'); }
  function fmtAssets(a) { return Object.entries(a).map(([s, v]) => `${v.toLocaleString('en-US', { maximumFractionDigits: 6 })} ${s}`).join(' + '); }

  /* ---------- 公開 ---------- */

  // resume: 途中で止まったときに返した state を渡すと、その続きから追跡する
  async function trace({ asset, addr, txid, options = {}, onLog = () => {}, fetcher, resume = null }) {
    const opt = { ...DEFAULTS, ...options };
    const f = fetcher || new Fetcher((kind, msg) => onLog(kind, msg));
    const log = (kind, msg, extra) => onLog(kind, msg, extra);
    if (asset === 'eth') return traceEvm(new EvmSource(f, opt), addr.trim(), txid.trim(), opt, log, resume);
    if (asset === 'btc') return traceBtc(new BtcSource(f, opt), addr.trim(), txid.trim().replace(/^0x/i, '').toLowerCase(), opt, log, resume);
    throw new TraceError('未対応の暗号資産です');
  }

  global.PlusEngine = { trace, Fetcher, TraceError, TraceAbort, TracePause, evmClassify, kindName, DEFAULTS, KNOWN_BTC, short };
})(typeof window !== 'undefined' ? window : globalThis);
