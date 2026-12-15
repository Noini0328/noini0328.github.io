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
    pages: 4,                  // Ethereum / XRP: 1アドレスで読む一覧の最大ページ数
    swapLookups: 4,
    ascPage: 100,
    afPages: 4,
    bridgeMatchHours: 12,      // ブリッジ：届け先チェーンで入金を探す時間（送金から何時間以内）
    bridgeViewHours: [24, 48], // ブリッジ：届け先への入金の様子を描く期間（送金の何時間前〜何時間後）                // Advanced Filters: 1つの期間で読む最大ページ数（超えたら期間を半分に分ける）              // Ethereum: 受け取った後の取引を古い順に読むときの1ページの件数
    blockscoutTries: 6,        // Blockscout の再試行回数（待ち時間を 5→10→20→40→60秒と延ばす）            // Ethereum: 1アドレスあたり、スワップの行き先を調べる取引の上限
    intervalXrp: 400,
    intervalTron: 1500,        // ミリ秒。TronGrid（キーなしは回数制限がきびしいため、ゆっくり呼ぶ）
    tronTries: 8,              // TronGrid の再試行回数（待ち時間を 10→20→40→60…秒と延ばしていく）          // ミリ秒。XRP Ledger 公開サーバーへのリクエスト間隔
    xrpHubXrp: 5_000_000,      // XRP: 残高がこれ以上なら「大口アドレス」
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
  // 登録不要のインスタント交換サービス（ここで別通貨・別チェーンに替えられることが多い）
  const INSTANT_RE = /changenow|fixedfloat|fixed float|sideshift|simpleswap|exolix|stealthex|changelly|letsexchange|swapzone|godex|trocador|swapuz|quickex|ff\.io/i;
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

  // Ethereum の主要トークン（偽トークン対策：記号ではなくコントラクトのアドレスで判定）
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
  // Advanced Filters で読むトークン（本物のコントラクトだけ。上限20件。native＝ETH）
  const AF_TOKENS = ['native', WETH, ...ETH_STABLES,
    '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599',   // WBTC
    '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf',   // cbBTC
    '0xae7ab96520de3a18e5e111b5eaab095312d7fe84',   // stETH
    '0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0',   // wstETH
    '0x514910771af9ca656af840dff83e8264ecf986ca',   // LINK
    '0x1f9840a85d5af5bf1d1762f925bdaddc4201f984',   // UNI
  ].slice(0, 20);
  const AF_WINDOWS = [1, 7, 30, 180, 3650];          // 日数。受け取り時刻からこの順に期間を広げて読む
  // ゼロアドレス・焼却アドレス（WETH を ETH に戻すときなどに「ここへの移動」として記録される。行き先ではない）
  const NULL_ADDRS = new Set(['0x0000000000000000000000000000000000000000', '0x000000000000000000000000000000000000dead']);
  const SPOOF_RE = /[^\x20-\x7e]/;   // 記号に見えない文字が混ざったトークン（ET\uFFF0H 等）は偽物

  const STOP_KINDS = ['exchange', 'mixer', 'bridge', 'swapsvc'];   // ここに着いたら追跡を止める種類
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
      else if (INSTANT_RE.test(all)) kind = 'swapsvc';
      else if (DEX_RE.test(all)) kind = 'dex';
      else if (EXCHANGE_RE.test(all) || generic.some((g) => /exchange|hot wallet|cold wallet|\bcex\b/i.test(g))) kind = 'exchange';
      else if (label && isContract) kind = 'service';
    }
    return { label, kind, isContract, flagged: bad };
  }

  // ---------- ユーティリティ ----------
  class TraceError extends Error {
    constructor(message, info) { super(message); this.info = info || {}; }
  }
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
      this.slow = {};   // 回数上限に当たったホストは、以降の間隔を広げる（倍率）
    }

    // init: { method: 'POST', body } を渡すと POST（XRP Ledger の JSON-RPC 用）
    // backoff: 再試行の待ち時間 { base: 最初の待ち(ms), max: 上限(ms), slowMax: 間隔を広げる倍率の上限 }
    async get(url, host, interval, tries = 3, init = null, backoff = null) {
      const bo = { base: 4000, max: 30000, slowMax: 1, ...(backoff || {}) };
      const backoffMs = (i) => Math.min(bo.base * 2 ** (i - 1), bo.max);
      const slower = () => {
        if (bo.slowMax <= 1) return;
        const f = Math.min((this.slow[host] || 1) * 1.5, bo.slowMax);
        if (f > (this.slow[host] || 1)) {
          this.slow[host] = f;
          this.log?.('wait', `${host} の回数制限に当たったため、以降の呼び出し間隔を約${(interval * f / 1000).toFixed(1)}秒に広げます`);
        }
      };
      const key = init?.body ? `${url}#${init.body}` : url;
      if (this.cache.has(key)) return this.cache.get(key);
      for (let i = 1; ; i++) {
        if (this.stopped) throw new TraceAbort();
        const wait = (this.last[host] || 0) + interval * (this.slow[host] || 1) - Date.now();
        if (wait > 0) await sleep(wait);
        this.last[host] = Date.now();
        this.calls++;
        let res;
        try {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 30000);
          const opts = init ? { method: init.method || 'POST', body: init.body, headers: { Accept: 'application/json', 'Content-Type': 'application/json' } } : { headers: { Accept: 'application/json' } };
          try { res = await fetch(url, { ...opts, signal: ctrl.signal }); } finally { clearTimeout(t); }
        } catch (_) {
          if (i >= tries) throw new TracePause(`${host} に接続できませんでした（通信の不調か、回数上限による遮断の可能性）`);
          const ms = bo.slowMax > 1 ? backoffMs(i) : 3000 * i;
          slower();
          if (bo.slowMax > 1) this.log?.('wait', `${host} に接続できませんでした（回数制限の可能性）。${Math.round(ms / 1000)}秒待って再試行します（${i}/${tries - 1}回目）`);
          await sleep(ms);
          continue;
        }
        if ([400, 404, 422].includes(res.status)) { this.cache.set(key, null); return null; }
        if (res.status === 429 || res.status === 403 || res.status === 401 || res.status >= 500) {
          if (i >= tries) {
            throw new TracePause(res.status >= 500
              ? `${host} のサーバーが不調です（${res.status}）`
              : `${host} の無料APIの回数上限に達しました（${res.status}）`);
          }
          const ra = Number(res.headers.get('Retry-After'));
          const ms = Math.max(ra > 0 ? Math.min(ra * 1000, bo.max) : 0, backoffMs(i));
          if (res.status !== 401 && res.status < 500) slower();
          this.log?.('wait', `${host} が混雑しています（${res.status}）。${Math.round(ms / 1000)}秒待って再試行します${bo.slowMax > 1 ? `（${i}/${tries - 1}回目）` : ''}`);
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
        this.cache.set(key, json);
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
      if (info.time && (!e.time2 || info.time > e.time2)) e.time2 = info.time;   // 何回かに分けた送金の最後の時刻
      for (const [sym, amt] of Object.entries(info.assets || {})) e.assets[sym] = (e.assets[sym] || 0) + amt;
      if (info.swapped) e.swapped = true;
      if (info.bridged) { e.bridged = true; e.note = info.note || e.note; }   // ブリッジでチェーンをまたいだ推定の線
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
      return this.f.get(this.url(path, params), 'Blockscout', this.opt.intervalBlockscout, this.opt.blockscoutTries, null, { base: 5000, max: 60000, slowMax: 3 });
    }
    async price() {
      if (this.rate == null) this.rate = Number((await this.get('/stats'))?.coin_price || 0);
      return this.rate;
    }
    tokenRate(token) {
      const addr = lower(token?.address_hash || token?.address || '');
      if (SPOOF_RE.test(token?.symbol || '')) return 0;
      const r = Number(token?.exchange_rate);
      if (r > 0) return r;
      if (addr === WETH) return this.rate || 0;
      return ETH_STABLES.has(addr) ? 1 : 0;   // 価格のないトークン（偽トークン等）は0。記号だけ「USDT」の偽物も0
    }

    /* ---- 受け取った後の取引を「古い順」に読む（Blockscout の Etherscan 互換API） ----
     * 新しい順の一覧だと、取引の多いアドレスでは受け取った時点まで遡れない。
     * 受け取ったブロックから古い順に読み、追跡額が出ていった時点で読むのをやめる。 */
    async ascList(action, addr, block, page) {
      const url = `https://eth.blockscout.com/api?module=account&action=${action}&address=${addr}&startblock=${block}&endblock=999999999&sort=asc&page=${page}&offset=${this.opt.ascPage}`;
      const r = await this.f.get(url, 'Blockscout', this.opt.intervalBlockscout, this.opt.blockscoutTries, null, { base: 5000, max: 60000, slowMax: 3 });
      if (!r) return null;
      if (Array.isArray(r.result)) return r.result;
      if (/no (transactions|token transfers|records)/i.test(r.message || '')) return [];
      return null;   // 想定外の応答 → 新しい順の一覧で代替
    }
    async tokenInfo(contract) {
      if (contract === WETH) return { address_hash: WETH, symbol: 'WETH', exchange_rate: String(await this.price()) };
      if (ETH_STABLES.has(contract)) return { address_hash: contract, exchange_rate: '1' };
      try { return (await this.get(`/tokens/${contract}`)) || null; } catch (e) { if (e instanceof TraceAbort) throw e; return null; }
    }
    // 送り先のラベル・コントラクトかどうかを、その送金の取引から読む（アドレスのページは巨大なアドレスで遅いため）
    async resolveTo(fl) {
      try {
        if (fl.sym === this.symbol && !fl.token) {
          const tx = await this.get(`/transactions/${fl.txid}`);
          if (tx?.to && lower(tx.to.hash) === lower(fl.to)) return tx.to;
        } else {
          const tt = await this.get(`/transactions/${fl.txid}/token-transfers`, { type: 'ERC-20' });
          const hit = (tt?.items || []).find((t) => lower(t.to?.hash) === lower(fl.to));
          if (hit) return hit.to;
        }
      } catch (e) { if (e instanceof TraceAbort || e instanceof TracePause) throw e; }
      return null;
    }

    /* ---- Advanced Filters：「このアドレスから」「受け取った後の期間」「本物のトークン」「金額0以外」に
     *      サーバー側で絞って読む。入金や偽トークンのゴミを読まずに済む。期間は 1日→7日→30日… と広げる ---- */
    async afPage(addr, fromMs, toMs, next) {
      const params = {
        from_address_hashes_to_include: addr,
        age_from: new Date(fromMs).toISOString(),
        age_to: new Date(toMs).toISOString(),
        // contract_interaction：ブリッジ・スワップ等のコントラクトに ETH を付けて送る取引（これを含めないと見落とす）
        transaction_types: 'coin_transfer,contract_interaction,ERC-20',
        token_contract_address_hashes_to_include: AF_TOKENS.join(','),
        amount_from: '0.000001',
        ...(next || {}),
      };
      // 重い条件で失敗したら長く粘らず、通常の一覧に切り替える（再試行は1回だけ）
      const r = await this.f.get(this.url('/advanced-filters', params), 'Blockscout', this.opt.intervalBlockscout, 2, null, { base: 5000, max: 10000, slowMax: 3 });
      if (!r || !Array.isArray(r.items)) return null;
      return r;
    }
    // 1つの期間を読む。ページが多すぎる期間は半分に分け、古い側から読む（FIFO のため古い順が必要）
    async afWindow(addr, a, b, depth, out) {
      let next = null;
      const items = [];
      for (let i = 0; i < this.opt.afPages; i++) {
        const r = await this.afPage(addr, a, b, next);
        if (!r) return false;
        items.push(...r.items);
        next = r.next_page_params || null;
        if (!next) break;
      }
      if (next && depth < 5 && b - a > 3600e3) {
        const mid = Math.floor((a + b) / 2);
        if (!(await this.afWindow(addr, a, mid, depth + 1, out))) return false;
        return this.afWindow(addr, mid + 1, b, depth + 1, out);
      }
      out.push(...items);
      return true;
    }
    async outflowsAF(addr, since, want) {
      const rate = await this.price();
      const A = lower(addr);
      const flows = [];
      const seen = new Set();
      const now = Date.now();
      let start = since - 60e3;
      let sum = 0;
      let busy = false;
      for (const days of AF_WINDOWS) {
        if (start > now) break;
        const end = Math.min(since + days * 864e5, now + 60e3);
        const raw = [];
        if (!(await this.afWindow(addr, start, end, 0, raw))) return null;
        const got = [];
        for (const it of raw) {
          const key = `${it.hash}:${it.token_transfer_index ?? ''}:${it.internal_transaction_index ?? ''}:${it.token_transfer_batch_index ?? ''}`;
          if (seen.has(key)) continue;
          seen.add(key);
          if (it.status && it.status !== 'success' && it.status !== 'ok') continue;
          if (lower(it.from?.hash) !== A || !it.to?.hash || lower(it.to.hash) === A || NULL_ADDRS.has(lower(it.to.hash))) continue;
          const time = Date.parse(it.timestamp);
          const block = Number(it.block_number || 0);
          if (it.token) {
            const amt = toNum(it.total?.value, Number(it.total?.decimals ?? it.token?.decimals ?? 18));
            let r = this.tokenRate(it.token);
            if (!r) r = this.tokenRate(await this.tokenInfo(lower(it.token.address_hash || it.token.address || '')));
            if (amt * r > 0) got.push({ to: it.to.hash, toObj: it.to, txid: it.hash, time, block, sym: it.token.symbol || '?', amt, value: amt * r });
          } else {
            const amt = toNum(it.value, 18);
            if (amt > 0) got.push({ to: it.to.hash, toObj: it.to, txid: it.hash, time, block, sym: this.symbol, amt, value: amt * rate });
          }
        }
        got.sort((x, y) => x.block - y.block || x.time - y.time);
        flows.push(...got);
        // 受け取ってから24時間で50件以上送り出していれば高頻度（取引所・サービスの可能性）
        if (days === 1 && got.length >= this.opt.busyCount) { busy = true; break; }
        // 出ていった額：ふつうの送金と、取引所・ブリッジ等（止まる先）のコントラクトへの送金。スワップ等は数えない（お金はアドレスに残る扱い）
        sum += got.filter((f) => !f.toObj?.is_contract || STOP_KINDS.includes(evmClassify(f.toObj).kind)).reduce((x, f) => x + f.value, 0);
        if (sum >= want * 0.995) break;
        start = end + 1;
      }
      return { flows, busy };
    }
    async outflowsAsc(addr, block, want, minBranch) {
      const rate = await this.price();
      const A = lower(addr);
      const nat = [], tok = [];
      const more = { txlist: true, tokentx: true };
      const page = { txlist: 1, tokentx: 1 };
      const last = { txlist: Infinity, tokentx: Infinity };
      const prices = new Map();
      let lookups = 0;
      let flows = [];
      const build = async () => {
        const out = [];
        for (const t of nat) {
          if (lower(t.from) !== A || !t.to || lower(t.to) === A || t.isError === '1' || t.txreceipt_status === '0' || BigInt(t.value || '0') === 0n) continue;
          const amt = toNum(t.value, 18);
          out.push({ to: t.to, txid: t.hash, time: Number(t.timeStamp) * 1000, block: Number(t.blockNumber), sym: this.symbol, amt, value: amt * rate, call: t.input && t.input !== '0x' });
        }
        for (const t of tok) {
          if (lower(t.from) !== A || !t.to || lower(t.to) === A) continue;
          const c = lower(t.contractAddress);
          if (SPOOF_RE.test(t.tokenSymbol || '')) continue;
          if (!prices.has(c)) {
            if (!ETH_STABLES.has(c) && c !== WETH && lookups >= 6) { prices.set(c, 0); continue; }
            if (!ETH_STABLES.has(c) && c !== WETH) lookups++;
            prices.set(c, this.tokenRate(await this.tokenInfo(c)));
          }
          const amt = toNum(t.value, Number(t.tokenDecimal || 18));
          const value = amt * prices.get(c);
          if (value > 0) out.push({ to: t.to, txid: t.hash, time: Number(t.timeStamp) * 1000, block: Number(t.blockNumber), sym: t.tokenSymbol || '?', amt, value, token: c });
        }
        return out.sort((a, b) => a.block - b.block || a.time - b.time);
      };
      for (let i = 0; i < this.opt.pages; i++) {
        for (const action of ['txlist', 'tokentx']) {
          if (!more[action]) continue;
          const r = await this.ascList(action, addr, block, page[action]++);
          if (r == null) return null;
          (action === 'txlist' ? nat : tok).push(...r);
          more[action] = r.length >= this.opt.ascPage;
          last[action] = r.length ? Number(r[r.length - 1].timeStamp) * 1000 : last[action];
        }
        flows = await build();
        // まだ読み終えていない一覧がある間は、その読み終えた時刻までの送金だけを確定として数える
        const horizon = Math.min(more.txlist ? last.txlist : Infinity, more.tokentx ? last.tokentx : Infinity);
        const sure = flows.filter((f) => f.time <= horizon).reduce((x, f) => x + f.value, 0);
        if (sure >= want * 0.995 || (!more.txlist && !more.tokentx)) break;
      }
      // 受け取ってから24時間で50件以上送り出していれば高頻度（取引所・サービスの可能性）
      const t0 = flows.length ? flows[0].time : 0;
      const busy = flows.filter((f) => f.time - t0 <= this.opt.busyMs).length >= this.opt.busyCount;
      // FIFO の範囲に入る大きめの送り先だけ、ラベル・コントラクトかどうかを調べる
      let rem = want;
      const agg = new Map();
      for (const f of flows) {
        if (rem <= want * 0.005) break;
        const k = lower(f.to);
        const a = agg.get(k) || { value: 0, f };
        a.value += f.value;
        if (f.value > a.f.value) a.f = f;
        agg.set(k, a);
        if (!f.call) rem -= Math.min(f.value, rem);
      }
      const objs = new Map();
      for (const [k, a] of [...agg.entries()].sort((x, y) => y[1].value - x[1].value).slice(0, 8)) {
        if (busy || a.value < minBranch * 0.5) continue;
        const o = await this.resolveTo(a.f);
        if (o) objs.set(k, o);
      }
      for (const f of flows) f.toObj = objs.get(lower(f.to)) || { hash: f.to, is_contract: !!f.call && !f.token, metadata: null };
      return { flows, busy };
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

    // スワップ取引の中で、出てきたトークン（USDT等）や ETH が「別のアドレス」に送られていれば、その送り先を返す
    async swapOutputs(txid, addr) {
      const rate = await this.price();
      const out = [];
      const stopKind = (obj) => STOP_KINDS.includes(evmClassify(obj).kind);
      let back = '';   // スワップの結果がこのアドレスに戻ってきた（その通貨）
      const tt = await this.get(`/transactions/${txid}/token-transfers`, { type: 'ERC-20' });
      for (const t of tt?.items || []) {
        const to = t.to?.hash, from = t.from?.hash;
        if (to && lower(to) === lower(addr) && lower(from) !== lower(addr)) { back ||= t.token?.symbol || '?'; continue; }
        // WETH をゼロアドレスへ＝ETH に戻す処理（ETH は呼び出したアドレスに返る）
        if (to && NULL_ADDRS.has(lower(to))) { if (/^WETH$/i.test(t.token?.symbol || '')) back ||= 'ETH'; continue; }
        if (!to || lower(to) === lower(addr) || lower(from) === lower(addr)) continue;
        if (!t.from?.is_contract) continue;                       // プール・ルーターから出たものだけ
        if (t.to.is_contract && !stopKind(t.to)) continue;          // コントラクト間の受け渡しは除く
        const dec = Number(t.total?.decimals ?? t.token?.decimals ?? 18);
        const amt = toNum(t.total?.value, dec);
        const value = amt * this.tokenRate(t.token);
        if (value > 0) out.push({ to, toObj: t.to, sym: t.token?.symbol || '?', amt, value });
      }
      const it = await this.get(`/transactions/${txid}/internal-transactions`);
      for (const x of it?.items || []) {
        const to = x.to?.hash;
        if (to && lower(to) === lower(addr) && x.success !== false && BigInt(x.value || '0') > 0n) { back ||= this.symbol; continue; }
        if (!to || NULL_ADDRS.has(lower(to)) || lower(to) === lower(addr) || x.success === false || BigInt(x.value || '0') === 0n) continue;
        if (x.to.is_contract && !stopKind(x.to)) continue;
        const amt = toNum(x.value, 18);
        out.push({ to, toObj: x.to, sym: this.symbol, amt, value: amt * rate });
      }
      out.back = back;
      return out;
    }

    // コントラクト宛ての送金（スワップ等）のうち、出力が別アドレスへ送られたものを、その送り先への送金に置き換える
    async expandSwaps(addr, flows, log) {
      const result = [];
      const seen = new Set();
      let lookups = 0;
      for (const fl of flows) {
        const c = evmClassify(fl.toObj);
        if (!fl.toObj.is_contract || STOP_KINDS.includes(c.kind)) { result.push(fl); continue; }
        if (seen.has(fl.txid)) continue;                            // 同じスワップ取引の2本目以降（二重計上しない）
        if (lookups >= this.opt.swapLookups) { result.push(fl); continue; }
        lookups++;
        const outs = await this.swapOutputs(fl.txid, addr);
        if (!outs.length) {                                          // 出力が自分に戻る普通のスワップ
          if (outs.back) fl.swapBack = outs.back;
          result.push(fl);
          continue;
        }
        seen.add(fl.txid);
        const sum = outs.reduce((s, o) => s + o.value, 0);
        const inTx = flows.filter((x) => x.txid === fl.txid).reduce((s, x) => s + x.value, 0);
        const scale = sum > inTx * 1.1 ? (inTx * 1.1) / sum : 1;    // 入れた額より大きくはしない（他人の資金の混入対策）
        for (const o of outs) result.push({ ...o, txid: fl.txid, time: fl.time, value: o.value * scale, amt: o.amt * scale, viaSwap: true });
        log?.('info', `スワップして別アドレスへ送金：${outs.map((o) => `${short(o.to)}（${o.sym}）`).join('、')}`);
      }
      return result;
    }

    async outflows(addr, since, block, want, minBranch) {
      if (!this.afBroken && since > 0) {
        let r = null;
        try {
          r = await this.outflowsAF(addr, since, want);
          if (!r) this.afBroken = true;   // 使えない（404・400等）→ 以降は古い順の一覧で
        } catch (e) {
          if (!(e instanceof TracePause)) throw e;   // 一時的な失敗 → このアドレスだけ通常の一覧で
        }
        if (r) return r;
        this.f.log?.('wait', 'Blockscout の絞り込み検索（Advanced Filters）で読めなかったため、通常の一覧で読みます');
      }
      if (block > 0 && !this.ascBroken) {
        const r = await this.outflowsAsc(addr, block, want, minBranch);
        if (r) return r;
        this.ascBroken = true;   // 古い順の一覧が使えない → 以降は新しい順の一覧で
      }
      const rate = await this.price();
      const nat = await this.collect(`/addresses/${addr}/transactions`, { filter: 'from' }, since);
      const tok = await this.collect(`/addresses/${addr}/token-transfers`, { type: 'ERC-20', filter: 'from' }, since);
      const flows = [];
      for (const it of nat.items) {
        if (it.status === 'error' || !it.to?.hash || BigInt(it.value || '0') === 0n) continue;
        const amt = toNum(it.value, 18);
        flows.push({ to: it.to.hash, toObj: it.to, txid: it.hash, time: Date.parse(it.timestamp), block: Number(it.block_number ?? it.block ?? 0), sym: this.symbol, amt, value: amt * rate });
      }
      for (const it of tok.items) {
        if (lower(it.from?.hash) !== lower(addr) || !it.to?.hash) continue;
        const dec = Number(it.total?.decimals ?? it.token?.decimals ?? 18);
        const amt = toNum(it.total?.value, dec);
        const value = amt * this.tokenRate(it.token);
        if (value <= 0) continue;
        flows.push({ to: it.to.hash, toObj: it.to, txid: it.transaction_hash, time: Date.parse(it.timestamp), block: Number(it.block_number ?? it.block ?? 0), sym: it.token?.symbol || '?', amt, value });
      }
      flows.sort((a, b) => a.time - b.time);
      return { flows: flows.filter((x) => lower(x.to) !== lower(addr)), busy: nat.busy || tok.busy };
    }

    async start(addr, txid) {
      const tx = await this.get(`/transactions/${txid}`);
      if (!tx) {
        throw new TraceError('このトランザクションは Ethereum 上に見つかりませんでした。BNB Chain（BSC）・Base・Polygon・Arbitrum など、別のチェーンの取引の可能性があります（このサイトは Ethereum 本体のみ対応）。下の「どのチェーンか確認」で調べられます', { notFound: true });
      }
      const time = Date.parse(tx.timestamp);
      const block = Number(tx.block_number ?? tx.block ?? 0);
      if (lower(tx.to?.hash) === lower(addr) && BigInt(tx.value || '0') > 0n) {
        const amt = toNum(tx.value, 18);
        return { from: tx.from.hash, fromObj: tx.from, toObj: tx.to, value: amt * (await this.price()), time, block, txid: tx.hash, assets: { ETH: amt } };
      }
      const res = await this.get(`/transactions/${txid}/token-transfers`, { type: 'ERC-20' });
      const hits = (res?.items || []).filter((t) => lower(t.to?.hash) === lower(addr)).map((t) => {
        const amt = toNum(t.total?.value, Number(t.total?.decimals ?? t.token?.decimals ?? 18));
        return { t, amt, value: amt * this.tokenRate(t.token) };
      }).filter((h) => h.value > 0).sort((a, b) => b.value - a.value);
      if (!hits.length) {
        if (lower(tx.from?.hash) === lower(addr)) throw new TraceError('このトランザクションは、入力したアドレス「から」の送金です。送金先（受け取った側）のアドレスを入力してください');
        throw new TraceError('このトランザクションに、入力した送金先アドレスへの送金が見つかりませんでした（価格の分からないトークン・偽トークンは対象外です）');
      }
      const h = hits[0];
      return { from: h.t.from.hash, fromObj: h.t.from, toObj: h.t.to, value: h.value, time, block, txid: tx.hash, assets: { [h.t.token?.symbol || '?']: h.amt } };
    }
  }

  async function traceEvm(src, addr, txid, opt, log, resume) {
    let g, total, q, steps, sourceId, startId;
    const tron = new TronSource(src.f, opt);   // ブリッジで Tron に渡ったあとの追跡用
    let bridges = [];                          // ブリッジの届け先への入金の様子（結果の最後に図示）
    if (resume) {
      g = Graph.from(resume.graph);
      ({ total, steps, sourceId, startId } = resume);
      q = new Queue(resume.queue);
      src.rate = resume.rate;
      if (resume.tronRate != null) tron.rate = resume.tronRate;
      bridges = Array.isArray(resume.bridges) ? resume.bridges : [];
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
      if (STOP_KINDS.includes(c0.kind)) {
        startNode.kind = c0.kind;
        log('hit', `入力したアドレス自体が ${kindName(c0.kind)}（${c0.label}）です`);
      } else {
        q.push({ id: startNode.id, addr: st.toObj.hash, value: total, since: st.time, block: st.block, depth: 1, sym: Object.keys(st.assets)[0] });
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
      // ブリッジの先を調べる・Tron に渡ったあとのアドレスを調べる
      if (it.kind === 'bridge' || it.chain === 'trx') {
        log('step', it.kind === 'bridge'
          ? `[${steps}/${opt.maxSteps}] ブリッジ（${node.label || short(it.addr)}）の届け先を調査（約$${fmtUsd(it.value)}）`
          : `[${steps}/${opt.maxSteps}] Tron ${short(it.addr)} を調査（追跡額 約$${fmtUsd(it.value)}）`, { steps });
        try {
          if (it.kind === 'bridge') await bridgeStep(src, tron, g, q, it, node, log, bridges);
          else await tronExpand(tron, g, q, it, node, minBranch, log);
        } catch (e) {
          if (e instanceof TraceAbort) { stopReason = 'user'; q.push(it); steps--; break; }
          if (e instanceof TracePause) { stopReason = 'quota'; pauseMessage = e.message; q.push(it); steps--; break; }
          throw e;
        }
        continue;
      }
      log('step', `[${steps}/${opt.maxSteps}] ${short(it.addr)} を調査（追跡額 約$${fmtUsd(it.value)}）`, { steps });

      let out;
      try {
        out = await src.outflows(it.addr, it.since, it.block, it.value, minBranch);
        if (!out.busy) out.flows = await src.expandSwaps(it.addr, out.flows, log);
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
        if (fl.toObj.is_contract && !STOP_KINDS.includes(c.kind)) {
          // スワップ・DeFi 等のコントラクト呼び出し：お金はアドレスに残る（別トークンで戻る）とみなす
          if (fl.value > contractSkipped.value) contractSkipped = { value: fl.value, obj: fl.toObj, c, total: contractSkipped.total, back: contractSkipped.back, fl };
          if (fl.swapBack) contractSkipped.back = contractSkipped.back || fl.swapBack;
          contractSkipped.total = (contractSkipped.total || 0) + fl.value;
          continue;
        }
        const take = Math.min(fl.value, remaining);
        remaining -= take;
        const k = lower(fl.to);
        const a = alloc.get(k) || { to: fl.to, toObj: fl.toObj, c, value: 0, count: 0, txid: fl.txid, time: fl.time, block: fl.block || 0, assets: {}, maxFlow: 0, flows: [] };
        a.value += take;
        a.count++;
        a.flows.push({ txid: fl.txid, take, time: fl.time });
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
        if (STOP_KINDS.includes(b.c.kind)) {
          log('hit', `${kindName(b.c.kind)}に到達: ${b.c.label || short(b.to)}（約$${fmtUsd(b.value)}）`);
          if (b.c.kind === 'bridge') {
            // ブリッジ：送金ごとに「届け先を読む」調査をキューに入れる（大きい順に最大3件・残りはまとめて止める）
            n.kind = 'bridgehop';
            if (!n.label) n.label = b.c.label;
            const fs = b.flows.sort((x, y) => y.take - x.take);
            for (const f of fs.slice(0, 3)) q.push({ kind: 'bridge', id, addr: b.to, txid: f.txid, value: f.take, since: f.time, depth: it.depth + 1 });
            const restV = fs.slice(3).reduce((x, f) => x + f.take, 0);
            if (restV > 0) {
              const rid = `bend:${id}:rest`;
              g.node(rid, { kind: 'bridge', label: b.c.label, addr: b.to, note: 'ほかのブリッジ送金（未調査）', depth: it.depth + 2 });
              g.edge(id, rid, restV, {});
            }
          } else {
            n.kind = b.c.kind;
          }
          continue;
        }
        if (existed && n.expanded) {
          log('info', `${short(b.to)} は追跡済みのルートに合流（約$${fmtUsd(b.value)}）`);
          n.merged = (n.merged || 0) + b.value;
          continue;
        }
        if (b.c.label && !n.label) n.label = b.c.label;
        const qi = q.items.find((x) => x.id === id);
        if (qi) { qi.value += b.value; qi.since = Math.min(qi.since, b.time); if (b.block && (!qi.block || b.block < qi.block)) qi.block = b.block; q.items.sort((x, y) => y.value - x.value); }
        else q.push({ id, addr: b.to, value: b.value, since: b.time, block: b.block, depth: it.depth + 1, sym: Object.keys(b.assets)[0] });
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
          if (contractSkipped.back) {
            // スワップして、結果（ETH 等）がこのアドレスに戻った。その後このアドレスから出ていっていない
            const id = `swapback:${node.id}`;
            g.node(id, { kind: 'dex', addr: it.addr, label: `スワップで ${contractSkipped.back} に交換（このアドレスに戻り、その後は未移動）`, depth: it.depth + 1 });
            g.edge(node.id, id, cv, { swapped: true, txid: contractSkipped.fl?.txid, time: contractSkipped.fl?.time, assets: contractSkipped.fl ? { [contractSkipped.fl.sym]: contractSkipped.fl.amt } : {} });
            log('hit', `${short(it.addr)} で ${contractSkipped.back} にスワップ（${contractSkipped.c.label || 'DEX'}）。交換後の資金はこのアドレスに戻り、その後は動いていません（約$${fmtUsd(cv)}）`);
          } else {
            const id = `contract:${lower(contractSkipped.obj.hash)}`;
            g.node(id, { kind: 'contract', addr: contractSkipped.obj.hash, label: contractSkipped.c.label || 'コントラクト（DeFi・スワップ等）', depth: it.depth + 1 });
            g.edge(node.id, id, cv, { txid: contractSkipped.fl?.txid, time: contractSkipped.fl?.time, assets: contractSkipped.fl ? { [contractSkipped.fl.sym]: contractSkipped.fl.amt } : {} });
            log('info', `${short(it.addr)} からコントラクトへ（約$${fmtUsd(cv)}・${contractSkipped.c.label || 'DeFi/スワップ等'}）`);
          }
          remaining -= cv;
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
    const state = q.size ? JSON.parse(JSON.stringify({ asset: 'eth', graph: g, queue: q.items, steps, total, rate: src.rate, tronRate: tron.rate, bridges, sourceId, startId })) : null;
    // 展開しきれなかったもの
    for (const it of q.items) {
      const n = g.nodes.get(it.id);
      if (it.kind === 'bridge') {
        const id = `bend:${it.txid}`;
        g.node(id, { kind: 'bridge', label: n.label, addr: it.addr, note: '届け先は未調査（ステップ上限・中断）', depth: it.depth + 1 });
        g.edge(n.id, id, it.value, { txid: it.txid, time: it.since });
        continue;
      }
      if (!n.expanded) { n.kind = 'limit'; n.note = '未追跡（ステップ上限・中断）'; }
    }
    return finish(g, { total, unit: 'usd', steps, calls: src.f.calls, stopReason, pauseMessage, state, startId, sourceId, bridges });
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
   *  XRP（XRP Ledger）
   *  公開サーバー（xrplcluster.com、予備に s2.ripple.com）の JSON-RPC を利用者のブラウザから呼ぶ。
   *  名前は XRPSCAN の「よく知られたアカウント」一覧（CC BY-NC-SA 4.0）。
   *  取引所への入金は「宛先タグ」で利用者を区別するので、到達時に宛先タグも記録する。
   * ========================================================= */

  const RIPPLE_EPOCH = 946684800;   // XRP Ledger の日時（2000-01-01 起点の秒）→ unixtime

  function xrpCurrency(c) {
    if (!c) return '?';
    if (/^[0-9A-F]{40}$/i.test(c)) {   // 40桁の16進は文字列に戻す（例: RLUSD）
      const t = c.match(/../g).map((h) => String.fromCharCode(parseInt(h, 16))).join('').replace(/\0/g, '').trim();
      return t || c.slice(0, 8);
    }
    return c;
  }

  class XrpSource {
    constructor(f, opt) {
      this.f = f;
      this.opt = opt;
      this.servers = [['https://xrplcluster.com/', 'xrplcluster.com'], ['https://s2.ripple.com:51234/', 's2.ripple.com']];
      this.names = null;
    }
    async rpc(method, params) {
      let err;
      for (const [url, host] of this.servers) {
        try {
          const j = await this.f.get(url, host, this.opt.intervalXrp, 3, { method: 'POST', body: JSON.stringify({ method, params: [{ api_version: 1, ...params }] }) });
          const r = j?.result;
          if (!r) return null;
          if (r.status === 'error') {
            if (['slowDown', 'tooBusy', 'noNetwork', 'noCurrent', 'notSynced'].includes(r.error)) throw new TracePause(`${host} が混雑しています（${r.error}）`);
            return null;   // actNotFound・txnNotFound など
          }
          return r;
        } catch (e) {
          if (e instanceof TraceAbort) throw e;
          err = e;
        }
      }
      throw err;
    }
    // XRPSCAN の名前一覧（取れなければ名前なしで続ける）
    async loadNames(log) {
      if (this.names) return this.names;
      this.names = {};
      try {
        const list = await this.f.get('https://api.xrpscan.com/api/v1/names/well-known', 'XRPSCAN', 1000, 2);
        for (const n of Array.isArray(list) ? list : []) if (n?.account && n?.name) this.names[n.account] = String(n.name);
        log?.('info', `XRPSCAN の名前一覧を取得しました（${Object.keys(this.names).length}件）`);
      } catch (e) {
        if (e instanceof TraceAbort) throw e;
        log?.('wait', 'XRPSCAN の名前一覧を取得できませんでした（名前なしで続けます）');
      }
      return this.names;
    }
    classify(addr) {
      const name = this.names?.[addr] || '';
      if (!name || BAD_RE.test(name)) return { label: '', kind: null };
      if (MIXER_RE.test(name)) return { label: name, kind: 'mixer' };
      if (BRIDGE_RE.test(name)) return { label: name, kind: 'bridge' };
      if (INSTANT_RE.test(name)) return { label: name, kind: 'swapsvc' };
      if (EXCHANGE_RE.test(name) || /exchange|\bcex\b/i.test(name)) return { label: name, kind: 'exchange' };
      return { label: name, kind: 'service' };
    }
    // 取引で、このアカウントの XRP 残高がどれだけ減ったか（手数料を除く）
    static xrpSpent(tx, meta, addr) {
      for (const n of meta?.AffectedNodes || []) {
        const m = n.ModifiedNode;
        if (m?.LedgerEntryType === 'AccountRoot' && m.FinalFields?.Account === addr && m.PreviousFields?.Balance != null) {
          return Number(m.PreviousFields.Balance) - Number(m.FinalFields.Balance) - Number(tx.Fee || 0);
        }
      }
      return 0;
    }
    async start(addr, hash) {
      const r = await this.rpc('tx', { transaction: hash, binary: false });
      if (!r) throw new TraceError('トランザクションが見つかりませんでした');
      const tx = r.tx_json || r;
      const meta = r.meta || r.metaData;
      if (tx.TransactionType !== 'Payment' || tx.Destination !== addr) throw new TraceError('このトランザクションは、入力した送金先アドレスへの送金（Payment）ではありません');
      if (meta?.TransactionResult !== 'tesSUCCESS') throw new TraceError('このトランザクションは失敗した送金です');
      const d = meta.delivered_amount ?? meta.DeliveredAmount;
      if (typeof d !== 'string') throw new TraceError('XRP 以外（トークン）の送金には対応していません');
      return { from: tx.Account, value: Number(d), ledger: r.ledger_index || tx.ledger_index, time: ((tx.date ?? r.date) + RIPPLE_EPOCH) * 1000, txid: r.hash || tx.hash || hash, tag: tx.DestinationTag };
    }
    // sinceLedger 以降に、このアカウントから出ていった XRP（古い順）
    async outflows(addr, sinceLedger) {
      const flows = [];
      let marker;
      let busy = false;
      for (let i = 0; i < this.opt.pages; i++) {
        const r = await this.rpc('account_tx', { account: addr, ledger_index_min: sinceLedger, ledger_index_max: -1, forward: true, limit: 200, ...(marker ? { marker } : {}) });
        const txs = r?.transactions || [];
        const outs = [];
        for (const t of txs) {
          const tx = t.tx || t.tx_json;
          const meta = t.meta || t.metaData;
          if (!tx || tx.Account !== addr || meta?.TransactionResult !== 'tesSUCCESS') continue;
          const time = ((tx.date ?? t.date ?? 0) + RIPPLE_EPOCH) * 1000;
          const base = { txid: tx.hash || t.hash, time, ledger: tx.ledger_index ?? t.ledger_index };
          if (tx.TransactionType === 'Payment') {
            const d = meta.delivered_amount ?? meta.DeliveredAmount;
            if (typeof d === 'string') {
              if (tx.Destination !== addr) outs.push({ ...base, to: tx.Destination, tag: tx.DestinationTag, value: Number(d), sym: 'XRP', amt: Number(d) / 1e6 });
            } else {
              // XRP を払って別通貨（トークン）を届けた支払い＝ XRP Ledger の DEX での交換
              const spent = XrpSource.xrpSpent(tx, meta, addr);
              if (spent > 0) {
                const sym = xrpCurrency(d?.currency);
                if (tx.Destination === addr) outs.push({ ...base, dex: true, value: spent, sym, amt: spent / 1e6 });
                else outs.push({ ...base, to: tx.Destination, tag: tx.DestinationTag, value: spent, sym, amt: spent / 1e6, swapped: true });
              }
            }
          } else if (['OfferCreate', 'AMMDeposit', 'AMMCreate', 'CheckCreate', 'EscrowCreate'].includes(tx.TransactionType)) {
            const spent = XrpSource.xrpSpent(tx, meta, addr);
            if (spent > 0) outs.push({ ...base, dex: true, value: spent, sym: tx.TransactionType, amt: spent / 1e6 });
          }
        }
        // 1ページ（200件）が24時間以内に収まるほど活発なら「高頻度アドレス」
        if (i === 0 && txs.length >= 200) {
          const first = (txs[0].tx || txs[0].tx_json)?.date, last = (txs[txs.length - 1].tx || txs[txs.length - 1].tx_json)?.date;
          if (first != null && last != null && Math.abs(last - first) * 1000 <= this.opt.busyMs) busy = true;
        }
        flows.push(...outs);
        marker = r?.marker;
        if (!marker || busy) break;
      }
      return { flows, busy };
    }
  }

  async function traceXrp(src, addr, txid, opt, log, resume) {
    await src.loadNames(log);
    let g, total, q, steps, sourceId, startId;
    if (resume) {
      g = Graph.from(resume.graph);
      ({ total, steps, sourceId, startId } = resume);
      q = new Queue(resume.queue);
      log('info', `前回の続きから再開します（STEP ${steps} まで調査済み・残り ${q.size} 件）`);
    } else {
      g = new Graph();
      const st = await src.start(addr, txid);
      total = st.value;
      log('info', `開始: ${short(addr)} が受け取った ${(total / 1e6).toLocaleString('en-US', { maximumFractionDigits: 6 })} XRP を追跡します${st.tag != null ? `（宛先タグ ${st.tag}）` : ''}`);
      const c0 = src.classify(addr);
      const source = g.node(`a:${st.from}`, { kind: 'source', addr: st.from, label: src.classify(st.from).label, depth: 0 });
      const startNode = g.node(`a:${addr}`, { kind: 'start', addr, label: c0.label, depth: 1 });
      g.edge(source.id, startNode.id, total, { txid: st.txid, time: st.time, assets: { XRP: total / 1e6 } });
      sourceId = source.id;
      startId = startNode.id;
      q = new Queue();
      steps = 0;
      if (STOP_KINDS.includes(c0.kind)) {
        startNode.kind = c0.kind;
        if (st.tag != null) startNode.note = `宛先タグ ${st.tag}`;
        log('hit', `入力したアドレス自体が ${kindName(c0.kind)}（${c0.label}）です${st.tag != null ? `（宛先タグ ${st.tag}）` : ''}`);
      } else {
        q.push({ id: startNode.id, addr, value: total, since: st.ledger, time: st.time, depth: 1, sym: 'XRP' });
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
      log('step', `[${steps}/${opt.maxSteps}] ${short(it.addr)} を調査（追跡額 ${(it.value / 1e6).toLocaleString('en-US', { maximumFractionDigits: 2 })} XRP）`, { steps });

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
        node.note = '取引が非常に多いアカウント（サービス・取引所の可能性）';
        log('hit', `${short(it.addr)} は高頻度アカウント（サービスの可能性）のため、ここで止めます`);
        continue;
      }

      // FIFO 割り当て（受け取ったあとに出ていった順に、追跡額まで）
      let remaining = it.value;
      const alloc = new Map();
      let dexValue = 0;
      for (const fl of out.flows) {
        if (fl.ledger != null && fl.ledger < it.since) continue;
        if (remaining <= it.value * 0.005) break;
        const take = Math.min(fl.value, remaining);
        remaining -= take;
        if (fl.dex) { dexValue += take; continue; }
        const a = alloc.get(fl.to) || { to: fl.to, value: 0, count: 0, txid: fl.txid, time: fl.time, ledger: fl.ledger, assets: {}, maxFlow: 0, tags: new Set(), swapped: false };
        a.value += take;
        a.count++;
        a.assets[fl.sym] = (a.assets[fl.sym] || 0) + fl.amt * (take / fl.value);
        if (fl.tag != null) a.tags.add(fl.tag);
        if (fl.swapped) a.swapped = true;
        if (take > a.maxFlow) { a.maxFlow = take; a.txid = fl.txid; }
        alloc.set(fl.to, a);
      }

      let dust = { value: 0, count: 0 };
      let made = 0;
      for (const b of [...alloc.values()].sort((x, y) => y.value - x.value)) {
        if (b.value < minBranch) { dust.value += b.value; dust.count += b.count; continue; }
        const id = `a:${b.to}`;
        const existed = g.nodes.has(id);
        const c = src.classify(b.to);
        const n = g.node(id, { kind: 'addr', addr: b.to, label: c.label, depth: it.depth + 1 });
        g.edge(node.id, id, b.value, { txid: b.txid, time: b.time, count: b.count, assets: b.assets, swapped: b.swapped });
        made++;
        const tagText = b.tags.size ? `宛先タグ ${[...b.tags].slice(0, 5).join(', ')}${b.tags.size > 5 ? ' ほか' : ''}` : '';
        if (STOP_KINDS.includes(c.kind)) {
          n.kind = c.kind;
          if (tagText) n.note = n.note ? `${n.note}／${tagText}` : tagText;
          log('hit', `${kindName(c.kind)}に到達: ${c.label}（${(b.value / 1e6).toLocaleString('en-US', { maximumFractionDigits: 2 })} XRP${tagText ? `・${tagText}` : ''}）`);
          continue;
        }
        if (existed && n.expanded) {
          log('info', `${short(b.to)} は追跡済みのルートに合流`);
          n.merged = (n.merged || 0) + b.value;
          continue;
        }
        if (tagText && !n.note) n.note = tagText;
        const qi = q.items.find((x) => x.id === id);
        if (qi) { qi.value += b.value; qi.since = Math.min(qi.since, b.ledger); q.items.sort((x, y) => y.value - x.value); }
        else q.push({ id, addr: b.to, value: b.value, since: b.ledger, time: b.time, depth: it.depth + 1, sym: 'XRP' });
      }
      if (dust.value > 0) {
        const id = `dust:${node.id}`;
        g.node(id, { kind: 'dust', label: `少額分散 ${dust.count}件`, depth: it.depth + 1 });
        g.edge(node.id, id, dust.value, { count: dust.count });
      }
      if (dexValue >= minBranch) {
        const id = `dex:${node.id}`;
        g.node(id, { kind: 'dex', label: 'XRPL DEX', depth: it.depth + 1 });
        g.edge(node.id, id, dexValue, {});
        log('hit', `${short(it.addr)} が XRP Ledger の DEX で別通貨へ交換（${(dexValue / 1e6).toLocaleString('en-US', { maximumFractionDigits: 2 })} XRP）`);
      }
      if (remaining >= minBranch) {
        const id = `rest:${node.id}`;
        g.node(id, { kind: 'rest', label: '残留（未移動）', depth: it.depth + 1 });
        g.edge(node.id, id, remaining, {});
      }
      if (made > 1) log('branch', `${short(it.addr)} から ${made} 方向に分岐`);
    }

    const state = q.size ? JSON.parse(JSON.stringify({ asset: 'xrp', graph: g, queue: q.items, steps, total, sourceId, startId })) : null;
    for (const it of q.items) {
      const n = g.nodes.get(it.id);
      if (!n.expanded) { n.kind = 'limit'; n.note = '未追跡（ステップ上限・中断）'; }
    }
    return finish(g, { total, unit: 'xrp', steps, calls: src.f.calls, stopReason, pauseMessage, state, startId, sourceId });
  }


  /* =========================================================
   *  Tron（TRX と USDT 等の TRC-20 ステーブルコイン）
   *  TronGrid（api.trongrid.io）をキーなしで利用者のブラウザから呼ぶ。
   *  名前の公開APIはキーが必要なため、確認済みの少数のアドレスと「高頻度アドレス」の判定で止める。
   * ========================================================= */

  // ---- Base58Check（Tron のアドレス表記 T... ⇔ 16進 41...）。SHA-256 は小さな自前実装（http でも動くように）
  const SHA_K = new Uint32Array([0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);
  function sha256(bytes) {
    const l = bytes.length, n = ((l + 9 + 63) >> 6) << 6;
    const m = new Uint8Array(n); m.set(bytes); m[l] = 0x80;
    const dv = new DataView(m.buffer); dv.setUint32(n - 4, l * 8); dv.setUint32(n - 8, Math.floor(l / 0x20000000));
    const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
    const w = new Uint32Array(64);
    const r = (x, k) => (x >>> k) | (x << (32 - k));
    for (let o = 0; o < n; o += 64) {
      for (let i = 0; i < 16; i++) w[i] = dv.getUint32(o + i * 4);
      for (let i = 16; i < 64; i++) w[i] = (w[i - 16] + (r(w[i - 15], 7) ^ r(w[i - 15], 18) ^ (w[i - 15] >>> 3)) + w[i - 7] + (r(w[i - 2], 17) ^ r(w[i - 2], 19) ^ (w[i - 2] >>> 10))) >>> 0;
      let [a, b, c, d, e, f, g, hh] = h;
      for (let i = 0; i < 64; i++) {
        const t1 = (hh + (r(e, 6) ^ r(e, 11) ^ r(e, 25)) + ((e & f) ^ (~e & g)) + SHA_K[i] + w[i]) >>> 0;
        const t2 = ((r(a, 2) ^ r(a, 13) ^ r(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
        hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
    }
    const out = new Uint8Array(32); const ov = new DataView(out.buffer);
    h.forEach((x, i) => ov.setUint32(i * 4, x));
    return out;
  }
  const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  function tronAddr(hex) {   // '41' + 40桁 → T...
    if (!hex) return '';
    hex = String(hex).replace(/^0x/i, '');
    if (hex.length === 40) hex = '41' + hex;
    if (!/^41[0-9a-f]{40}$/i.test(hex)) return '';
    const b = Uint8Array.from(hex.match(/../g).map((x) => parseInt(x, 16)));
    const full = new Uint8Array(25); full.set(b); full.set(sha256(sha256(b)).slice(0, 4), 21);
    let x = BigInt('0x' + [...full].map((v) => v.toString(16).padStart(2, '0')).join(''));
    let str = '';
    while (x > 0n) { str = B58[Number(x % 58n)] + str; x /= 58n; }
    return str;
  }
  const TRON_RE = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;

  // ステーブルコイン（偽USDT対策のため、記号ではなくコントラクトのアドレスで判定）
  const TRON_STABLES = {
    TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t: { sym: 'USDT', dec: 6 },
    TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8: { sym: 'USDC', dec: 6 },
  };
  // TRONSCAN の公開ページで確認できた名前（少数。多くの取引所は「高頻度アドレス」として止まる）
  const KNOWN_TRON = {
    TNPdqto8HiuMzoG7Vv9wyyYhWzCojLeHAF: 'Binance-Cold 4',
    TGn1uvntAVntT1pG8o7qoKkbViiYfeg6Gj: 'HTX-Cold 4',
    TH7vVF9RTMXM9x7ZnPnbNcEph734hpu8cf: 'HTX-Cold 2',
    TRSXRWudzfzY4jH7AaMowdMNUXDkHisbcd: 'HTX-Cold 3',
    TFTWNgDBkQ5wQoP8RXpRznnHvAVV8x5jLu: 'HTX 4',
  };
  const TRANSFER_TOPIC = 'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

  class TronSource {
    constructor(f, opt) {
      this.f = f;
      this.opt = opt;
      this.base = 'https://api.trongrid.io';
      this.rate = null;
    }
    get(path, init) {
      const url = /^https?:/.test(path) ? path : this.base + path;
      return this.f.get(url, 'TronGrid', this.opt.intervalTron, this.opt.tronTries, init, { base: 10000, max: 60000, slowMax: 3 });
    }
    post(path, body) { return this.get(path, { method: 'POST', body: JSON.stringify(body) }); }
    classify(addr) {
      const name = KNOWN_TRON[addr];
      return name ? { label: name, kind: EXCHANGE_RE.test(name) ? 'exchange' : 'service' } : { label: '', kind: null };
    }
    // TRX のドル価格（Coinbase の公開価格。取れなければ TRX は金額0として扱い、USDT 等だけを追う）
    async price(log) {
      if (this.rate != null) return this.rate;
      try {
        const j = await this.f.get('https://api.coinbase.com/v2/prices/TRX-USD/spot', 'Coinbase', 1000, 2);
        this.rate = Number(j?.data?.amount) || 0;
      } catch (e) {
        if (e instanceof TraceAbort) throw e;
        this.rate = 0;
      }
      if (!this.rate) log?.('wait', 'TRX の価格を取得できませんでした（TRX の送金は金額0として扱い、USDT 等だけを追います）');
      return this.rate;
    }
    // 取引の中のステーブルコインの移動（Transfer イベント）
    static transfers(info) {
      const out = [];
      for (const lg of info?.log || []) {
        if (lg.topics?.[0] !== TRANSFER_TOPIC || lg.topics.length < 3) continue;
        const token = tronAddr(lg.address);
        const st = TRON_STABLES[token];
        if (!st) continue;
        out.push({ from: tronAddr(lg.topics[1].slice(24)), to: tronAddr(lg.topics[2].slice(24)), sym: st.sym, amt: toNum(BigInt('0x' + (lg.data || '0')).toString(), st.dec) });
      }
      return out;
    }
    async start(addr, txid, log) {
      const rate = await this.price(log);
      const tx = await this.post('/wallet/gettransactionbyid', { value: txid });
      if (!tx?.raw_data) throw new TraceError('トランザクションが見つかりませんでした');
      if (tx.ret?.[0]?.contractRet && tx.ret[0].contractRet !== 'SUCCESS') throw new TraceError('このトランザクションは失敗した取引です');
      const info = await this.post('/wallet/gettransactioninfobyid', { value: txid });
      const time = info?.blockTimeStamp || tx.raw_data.timestamp;
      const c = tx.raw_data.contract?.[0];
      const v = c?.parameter?.value || {};
      if (c?.type === 'TransferContract' && tronAddr(v.to_address) === addr) {
        const amt = Number(v.amount) / 1e6;
        return { from: tronAddr(v.owner_address), value: amt * rate, time, txid, assets: { TRX: amt } };
      }
      const hits = TronSource.transfers(info).filter((t) => t.to === addr).sort((a, b) => b.amt - a.amt);
      if (!hits.length) throw new TraceError('このトランザクションに、入力した送金先アドレスへの TRX・USDT・USDC の送金が見つかりませんでした（偽のUSDTは対象外です）');
      return { from: hits[0].from, value: hits[0].amt, time, txid, assets: { [hits[0].sym]: hits[0].amt } };
    }
    async list(kind, addr, since, dir, until = 0) {
      const items = [];
      let busy = false;
      let url = `/v1/accounts/${addr}/transactions${kind === 'trc20' ? '/trc20' : ''}?${dir}=true&only_confirmed=true&limit=200&order_by=block_timestamp,asc&min_timestamp=${Math.max(0, Math.floor(since))}${until ? `&max_timestamp=${Math.floor(until)}` : ''}`;
      for (let i = 0; i < this.opt.pages && url; i++) {
        const r = await this.get(url);
        const data = r?.data || [];
        items.push(...data);
        if (i === 0 && data.length >= 200 && Math.abs(data[data.length - 1].block_timestamp - data[0].block_timestamp) <= this.opt.busyMs) { busy = true; break; }
        url = data.length >= 200 ? r?.meta?.links?.next : null;
      }
      return { items, busy };
    }
    // 期間内にこのアドレスへ入ってきた TRX・USDT・USDC（ブリッジの到着を探す・入金の様子を描くため）
    async inflows(addr, from, to) {
      const rate = await this.price();
      const tok = await this.list('trc20', addr, from, 'only_to', to);
      const nat = await this.list('trx', addr, from, 'only_to', to);
      const out = [];
      for (const t of tok.items) {
        const st = TRON_STABLES[t.token_info?.address];
        if (!st || t.to !== addr || t.type !== 'Transfer') continue;
        const amt = toNum(t.value, st.dec);
        if (amt > 0) out.push({ txid: t.transaction_id, time: t.block_timestamp, from: t.from, sym: st.sym, amt, usd: amt });
      }
      for (const t of nat.items) {
        const k = t.raw_data?.contract?.[0];
        const v = k?.parameter?.value || {};
        if (t.ret?.[0]?.contractRet !== 'SUCCESS' || k?.type !== 'TransferContract' || tronAddr(v.to_address) !== addr) continue;
        const amt = Number(v.amount) / 1e6;
        if (amt > 0) out.push({ txid: t.txID, time: t.block_timestamp, from: tronAddr(v.owner_address), sym: 'TRX', amt, usd: amt * rate });
      }
      return out.sort((a, b) => a.time - b.time);
    }
    async outflows(addr, since) {
      const rate = await this.price();
      const tok = await this.list('trc20', addr, since, 'only_from');
      const nat = tok.busy ? { items: [], busy: false } : await this.list('trx', addr, since, 'only_from');
      const flows = [];
      for (const t of tok.items) {
        const st = TRON_STABLES[t.token_info?.address];
        if (!st || t.from !== addr || !t.to || t.to === addr || t.type !== 'Transfer') continue;
        const amt = toNum(t.value, st.dec);
        if (amt > 0) flows.push({ to: t.to, txid: t.transaction_id, time: t.block_timestamp, sym: st.sym, amt, value: amt });
      }
      for (const t of nat.items) {
        if (t.ret?.[0]?.contractRet !== 'SUCCESS') continue;
        const c = t.raw_data?.contract?.[0];
        const v = c?.parameter?.value || {};
        if (tronAddr(v.owner_address) !== addr) continue;
        if (c.type === 'TransferContract') {
          const to = tronAddr(v.to_address);
          const amt = Number(v.amount) / 1e6;
          if (to && to !== addr && amt > 0) flows.push({ to, txid: t.txID, time: t.block_timestamp, sym: 'TRX', amt, value: amt * rate });
        } else if (c.type === 'TriggerSmartContract' && Number(v.call_value) > 0) {
          // TRX を払ってコントラクトを呼ぶ＝ SunSwap 等でのスワップ・DeFi
          const amt = Number(v.call_value) / 1e6;
          flows.push({ to: tronAddr(v.contract_address), contract: true, txid: t.txID, time: t.block_timestamp, sym: 'TRX', amt, value: amt * rate });
        }
      }
      flows.sort((a, b) => a.time - b.time);
      return { flows, busy: tok.busy || nat.busy };
    }
  }


  /* Tron の1アドレスを展開する（Tron 単独の追跡と、ブリッジで Tron に渡ったあとの追跡で共通）
   * it.budget：このチェーン上での実際の追跡額（ドル）。it.value：図の上の額（入力した送金に対する割合を保つため）
   * 両者が違う（ブリッジの手数料・価格の変動）ときは、図の額を budget に比例させる */
  async function tronExpand(src, g, q, it, node, minBranch, log) {
    const out = await src.outflows(it.addr, it.since);
    node.expanded = true;
    if (out.busy) {
      node.kind = 'hub';
      node.note = '取引が非常に多いアドレス（取引所のホットウォレット・サービスの可能性）';
      log('hit', `${short(it.addr)} は高頻度アドレス（取引所・サービスの可能性）のため、ここで止めます`);
      return;
    }
    const budget = it.budget > 0 ? it.budget : it.value;
    const scale = budget > 0 ? it.value / budget : 1;
    let remaining = budget;
    const alloc = new Map();
    const contract = { value: 0, addr: '' };
    for (const fl of out.flows) {
      if (fl.time < it.since) continue;
      if (remaining <= budget * 0.005) break;
      const take = Math.min(fl.value, remaining);
      if (take <= 0) continue;
      remaining -= take;
      if (fl.contract) { contract.value += take; contract.addr ||= fl.to; continue; }
      const a = alloc.get(fl.to) || { to: fl.to, value: 0, count: 0, txid: fl.txid, time: fl.time, assets: {}, maxFlow: 0 };
      a.value += take;
      a.count++;
      a.assets[fl.sym] = (a.assets[fl.sym] || 0) + fl.amt * (take / fl.value);
      if (take > a.maxFlow) { a.maxFlow = take; a.txid = fl.txid; }
      alloc.set(fl.to, a);
    }
    const dust = { value: 0, count: 0 };
    let made = 0;
    for (const b of [...alloc.values()].sort((x, y) => y.value - x.value)) {
      const v = b.value * scale;
      if (v < minBranch) { dust.value += v; dust.count += b.count; continue; }
      const id = `a:${b.to}`;
      const existed = g.nodes.has(id);
      const c = src.classify(b.to);
      const n = g.node(id, { kind: 'addr', addr: b.to, label: c.label, depth: it.depth + 1, chain: 'trx' });
      g.edge(node.id, id, v, { txid: b.txid, time: b.time, count: b.count, assets: b.assets });
      made++;
      if (c.kind) { n.kind = c.kind; log('hit', `${kindName(c.kind)}に到達: ${c.label}（約$${fmtUsd(b.value)}）`); continue; }
      if (existed && n.expanded) { log('info', `${short(b.to)} は追跡済みのルートに合流`); n.merged = (n.merged || 0) + v; continue; }
      const qi = q.items.find((x) => x.id === id);
      if (qi) { qi.value += v; qi.budget = (qi.budget || 0) + b.value; qi.since = Math.min(qi.since, b.time); q.items.sort((x, y) => y.value - x.value); }
      else q.push({ id, addr: b.to, value: v, budget: b.value, since: b.time, time: b.time, depth: it.depth + 1, chain: 'trx' });
    }
    if (dust.value > 0) {
      const id = `dust:${node.id}`;
      g.node(id, { kind: 'dust', label: `少額分散 ${dust.count}件`, depth: it.depth + 1 });
      g.edge(node.id, id, dust.value, { count: dust.count });
    }
    if (contract.value * scale >= minBranch) {
      const id = `contract:${contract.addr}`;
      g.node(id, { kind: 'contract', addr: contract.addr, label: 'コントラクト（SunSwap 等のスワップ・DeFi）', depth: it.depth + 1, chain: 'trx' });
      g.edge(node.id, id, contract.value * scale, {});
      log('info', `${short(it.addr)} から TRX でコントラクトへ（約$${fmtUsd(contract.value)}・スワップ等）`);
    }
    if (remaining * scale >= minBranch) {
      const id = `rest:${node.id}`;
      g.node(id, { kind: 'rest', label: '残留（未移動）', depth: it.depth + 1 });
      g.edge(node.id, id, remaining * scale, {});
    }
    if (made > 1) log('branch', `${short(it.addr)} から ${made} 方向に分岐`);
  }

  /* =========================================================
   *  ブリッジの先を追う（推定）
   *  一部のブリッジ（Bridgers 等）は、送金の記録（入力データ）に「届け先のチェーン・アドレス」が書かれる。
   *  それを読み、届け先チェーンで「送金の後・金額が近い」入金を探して、そこから追跡を続ける。
   *  いまの対応：届け先が Tron（USDT・TRX）のもの。それ以外は届け先の情報を表示して止める。
   * ========================================================= */
  const CHAIN_NAMES = { trx: 'Tron', btc: 'Bitcoin', xrp: 'XRP', eth: 'Ethereum', bsc: 'BNB Chain（BSC）', polygon: 'Polygon', arbitrum: 'Arbitrum', optimism: 'Optimism', base: 'Base', solana: 'Solana', avax: 'Avalanche' };
  function chainOfTag(tag) {
    const t = String(tag || '').toUpperCase();
    if (/TRON|TRX|TRC20/.test(t)) return 'trx';
    if (/BSC|BNB|BEP20|BEP-20/.test(t)) return 'bsc';
    if (/POLYGON|MATIC/.test(t)) return 'polygon';
    if (/ARB/.test(t)) return 'arbitrum';
    if (/OPTIMISM|^OP$/.test(t)) return 'optimism';
    if (/BASE/.test(t)) return 'base';
    if (/SOL/.test(t)) return 'solana';
    if (/AVAX|AVALANCHE/.test(t)) return 'avax';
    if (/BTC|BITCOIN/.test(t)) return 'btc';
    if (/XRP|RIPPLE/.test(t)) return 'xrp';
    if (/ETH|ERC20|ERC-20/.test(t)) return 'eth';
    return '';
  }
  function chainOfAddr(a) {
    if (TRON_RE.test(a)) return 'trx';
    if (/^(bc1[02-9ac-hj-np-z]{20,87}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/.test(a)) return 'btc';
    if (/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(a)) return 'xrp';
    if (/^0x[0-9a-fA-F]{40}$/.test(a)) return 'evm';
    return '';
  }
  // ブリッジ送金の入力データから届け先を読む（Blockscout の decoded_input）
  function decodeBridge(tx) {
    const params = tx?.decoded_input?.parameters || [];
    const strs = params.filter((p) => typeof p.value === 'string');
    const destP = strs.find((p) => /dest|receiver|recipient|^_?to$|toaddress|to_address/i.test(p.name || '') && chainOfAddr(p.value.trim()))
      || strs.find((p) => ['trx', 'btc', 'xrp'].includes(chainOfAddr(p.value.trim())));
    if (!destP) return null;
    const dest = destP.value.trim();
    const tokP = strs.find((p) => /totoken|to_token|tokenout|dsttoken|toasset|tocoin/i.test(p.name || ''));
    const tok = String(tokP?.value || '');
    const m = tok.match(/^\s*([A-Za-z0-9.$]+)\s*\(([^)]+)\)/);
    const sym = (m?.[1] || tok.split(/[|(]/)[0] || '').trim().toUpperCase();
    let chain = chainOfTag(m?.[2] || '') || chainOfTag(sym);
    const ac = chainOfAddr(dest);
    if (!chain || (ac && ac !== 'evm' && ac !== chain)) chain = ac === 'evm' ? (chain || 'evm') : ac;
    const minP = params.find((p) => /min.*(return|amount|out)/i.test(p.name || ''));
    const dec = chain === 'trx' && ['USDT', 'USDC', 'TRX'].includes(sym) ? 6 : null;
    const minAmt = minP && dec != null && /^\d+$/.test(String(minP.value)) ? Number(minP.value) / 10 ** dec : null;
    return { dest, chain, chainName: CHAIN_NAMES[chain] || (chain === 'evm' ? 'EVMチェーン（不明）' : chain || '不明'), sym, minAmt, method: tx?.decoded_input?.method_call?.split('(')[0] || tx?.method || '' };
  }

  // 1件のブリッジ送金を処理：届け先を読み、到着を探し、続きをキューに入れる。views に入金の様子を記録
  async function bridgeStep(src, tron, g, q, it, node, log, views) {
    const label = node.label || short(it.addr);
    const fail = (note) => {
      const id = `bend:${it.txid}`;
      g.node(id, { kind: 'bridge', label, addr: it.addr, note, depth: it.depth + 1 });
      g.edge(node.id, id, it.value, { txid: it.txid, time: it.since });
      log('hit', `ブリッジ（${label}）の先：${note}`);
    };
    const tx = await src.get(`/transactions/${it.txid}`);
    const info = tx && decodeBridge(tx);
    if (!info) { fail('届け先を送金の記録から読み取れませんでした（運営者への照会が必要）'); return; }
    const where = `届け先：${info.chainName} ${info.dest}${info.sym ? `（${info.sym}）` : ''}`;
    if (info.chain !== 'trx') { fail(`${where}（このチェーンの追跡は未対応）`); return; }
    // 送金時点のドル換算（Blockscout の当時の価格があれば使う）
    const hist = Number(tx.historic_exchange_rate || 0);
    const ethAmt = Number(BigInt(tx.value || '0')) / 1e18;
    const sentUsd = hist > 0 && ethAmt > 0 ? ethAmt * hist : it.value;
    const send = Date.parse(tx.timestamp) || it.since;
    const [h0, h1] = src.opt.bridgeViewHours;
    log('info', `ブリッジ（${label}）の送金記録から ${where} を読み取りました。届いた入金を探します`);
    const inflows = await tron.inflows(info.dest, send - h0 * 3600e3, Math.min(Date.now(), send + h1 * 3600e3));
    // 到着の候補：送金の後 bridgeMatchHours 以内。基準は最低受取額（記録にあれば）か、送金額のドル換算
    const expected = info.minAmt > 0 ? info.minAmt : sentUsd;
    const basis = info.minAmt > 0 ? 'amt' : 'usd';
    let best = null;
    for (const f of inflows) {
      if (f.time < send - 120e3 || f.time > send + src.opt.bridgeMatchHours * 3600e3) continue;
      if (info.minAmt > 0 && info.sym && f.sym !== info.sym) continue;
      const ratio = (basis === 'amt' ? f.amt : f.usd) / expected;
      if (!(ratio >= 0.75 && ratio <= 1.25)) continue;
      const score = Math.abs(Math.log(ratio)) * 8 + Math.max(0, f.time - send) / 3600e3;
      if (!best || score < best.score) best = { ...f, ratio, score };
    }
    const view = {
      bridge: label, bridgeAddr: it.addr, srcTx: it.txid, sendTime: send, chain: info.chain, chainName: info.chainName,
      dest: info.dest, sym: info.sym, minAmt: info.minAmt, sentUsd, from: send - h0 * 3600e3, to: Math.min(Date.now(), send + h1 * 3600e3),
      match: best ? { txid: best.txid, time: best.time, amt: best.amt, sym: best.sym, usd: best.usd, from: best.from, ratio: best.ratio, delayMin: Math.round((best.time - send) / 60e3) } : null,
      inflows: inflows.slice(0, 400).map((f) => ({ txid: f.txid, time: f.time, amt: f.amt, sym: f.sym, usd: f.usd, from: f.from })),
    };
    views.push(view);
    if (!best) { fail(`${where}（送金後${src.opt.bridgeMatchHours}時間以内に、金額の近い入金が見つかりませんでした）`); return; }
    const conf = Math.abs(Math.log(best.ratio)) < 0.06 && best.time - send < 3600e3 ? '高' : '中';
    const id = `a:${info.dest}`;
    const n = g.node(id, { kind: 'addr', addr: info.dest, label: '', depth: it.depth + 1, chain: 'trx' });
    n.note = `${label} 経由で Tron へ（推定・確度${conf}）`;
    g.edge(node.id, id, it.value, {
      txid: best.txid, time: best.time, assets: { [best.sym]: best.amt }, bridged: true,
      note: `推定：${view.match.delayMin}分後・${info.minAmt > 0 ? '最低受取額' : '送金額'}の${Math.round(best.ratio * 100)}%・確度${conf}`,
    });
    log('hit', `ブリッジの先（推定）：Tron ${short(info.dest)} に ${best.amt.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${best.sym} が ${view.match.delayMin} 分後に到着（確度${conf}）`);
    const similar = inflows.filter((f) => f.txid !== best.txid && f.usd >= best.usd * 0.5 && f.usd <= best.usd * 2).length;
    if (similar >= 2) log('wait', `この届け先には、前後の期間に似た金額の入金が他に ${similar} 件あります（複数の資金を集めるアドレスの可能性・結果の最後に図示）`);
    if (n.expanded) { n.merged = (n.merged || 0) + it.value; return; }
    const qi = q.items.find((x) => x.id === id);
    if (qi) { qi.value += it.value; qi.budget = (qi.budget || 0) + best.usd; qi.since = Math.min(qi.since, best.time); }
    else q.push({ id, addr: info.dest, value: it.value, budget: best.usd, since: best.time, time: best.time, depth: it.depth + 1, chain: 'trx' });
  }

  async function traceTron(src, addr, txid, opt, log, resume) {
    if (!TRON_RE.test(addr)) throw new TraceError('Tron のアドレス（T で始まる34文字）を入力してください');
    let g, total, q, steps, sourceId, startId;
    if (resume) {
      g = Graph.from(resume.graph);
      ({ total, steps, sourceId, startId } = resume);
      src.rate = resume.rate;
      q = new Queue(resume.queue);
      log('info', `前回の続きから再開します（STEP ${steps} まで調査済み・残り ${q.size} 件）`);
    } else {
      g = new Graph();
      const st = await src.start(addr, txid, log);
      total = st.value;
      if (!(total > 0)) throw new TraceError('金額をドル換算できませんでした（TRX の価格が取得できない状態です）');
      log('info', `開始: ${short(addr)} が受け取った ${Object.entries(st.assets).map(([k, v]) => `${v.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${k}`).join('')}（約$${fmtUsd(total)}）を追跡します`);
      const c0 = src.classify(addr);
      const source = g.node(`a:${st.from}`, { kind: 'source', addr: st.from, label: src.classify(st.from).label, depth: 0 });
      const startNode = g.node(`a:${addr}`, { kind: 'start', addr, label: c0.label, depth: 1 });
      g.edge(source.id, startNode.id, total, { txid: st.txid, time: st.time, assets: st.assets });
      sourceId = source.id;
      startId = startNode.id;
      q = new Queue();
      steps = 0;
      if (c0.kind === 'exchange') { startNode.kind = 'exchange'; log('hit', `入力したアドレス自体が取引所（${c0.label}）です`); }
      else q.push({ id: startNode.id, addr, value: total, since: st.time, time: st.time, depth: 1 });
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
      try {
        await tronExpand(src, g, q, it, node, minBranch, log);
      } catch (e) {
        if (e instanceof TraceAbort) { stopReason = 'user'; q.push(it); steps--; break; }
        if (e instanceof TracePause) { stopReason = 'quota'; pauseMessage = e.message; q.push(it); steps--; break; }
        throw e;
      }
    }
    const state = q.size ? JSON.parse(JSON.stringify({ asset: 'trx', graph: g, queue: q.items, steps, total, sourceId, startId, rate: src.rate })) : null;
    for (const it of q.items) {
      const n = g.nodes.get(it.id);
      if (!n.expanded) { n.kind = 'limit'; n.note = '未追跡（ステップ上限・中断）'; }
    }
    return finish(g, { total, unit: 'usd', steps, calls: src.f.calls, stopReason, pauseMessage, state, startId, sourceId });
  }


  /* =========================================================
   *  トランザクションIDだけから送金先を読む
   *  Ethereum（0x＋64桁）はそのまま。64桁の英数字は Bitcoin・Tron・XRP で同じ形なので、
   *  選択中のチェーン → ほかのチェーンの順に探す。
   *  返す候補：{ addr, sym, amt, usd, label, change(おつりの可能性), note }
   * ========================================================= */
  const RECIP = {
    async eth(f, opt, txid) {
      const src = new EvmSource(f, opt);
      const tx = await src.get(`/transactions/${txid}`);
      if (!tx || !tx.hash) return null;
      const rate = await src.price();
      const from = tx.from?.hash || '';
      const map = new Map();
      const add = (obj, sym, amt, usd) => {
        if (!obj?.hash || lower(obj.hash) === lower(from) || NULL_ADDRS.has(lower(obj.hash)) || !(usd > 0 || amt > 0)) return;
        const k = lower(obj.hash);
        const c = map.get(k) || { addr: obj.hash, label: evmClassify(obj).label || '', isContract: !!obj.is_contract, assets: {}, usd: 0 };
        c.assets[sym] = (c.assets[sym] || 0) + amt;
        c.usd += usd;
        map.set(k, c);
      };
      if (tx.status !== 'error' && BigInt(tx.value || '0') > 0n) { const amt = toNum(tx.value, 18); add(tx.to, 'ETH', amt, amt * rate); }
      const tt = await src.get(`/transactions/${txid}/token-transfers`, { type: 'ERC-20' });
      for (const t of tt?.items || []) {
        const r = src.tokenRate(t.token);
        if (!(r > 0)) continue;   // 価格のないトークン・偽トークンは候補にしない
        const amt = toNum(t.total?.value, Number(t.total?.decimals ?? t.token?.decimals ?? 18));
        add(t.to, t.token?.symbol || '?', amt, amt * r);
      }
      let cands = [...map.values()];
      if (cands.some((c) => !c.isContract)) cands = cands.filter((c) => !c.isContract);   // ルーター等のコントラクトは除く
      return { from, time: Date.parse(tx.timestamp) || null, candidates: cands.sort((a, b) => b.usd - a.usd) };
    },
    async trx(f, opt, txid) {
      const src = new TronSource(f, opt);
      const id = txid.toLowerCase();
      const tx = await src.post('/wallet/gettransactionbyid', { value: id });
      if (!tx?.raw_data) return null;
      const info = await src.post('/wallet/gettransactioninfobyid', { value: id });
      const rate = await src.price();
      const c = tx.raw_data.contract?.[0];
      const v = c?.parameter?.value || {};
      const from = tronAddr(v.owner_address);
      const map = new Map();
      const add = (addr, sym, amt, usd) => {
        if (!addr || addr === from) return;
        const x = map.get(addr) || { addr, label: KNOWN_TRON[addr] || '', assets: {}, usd: 0 };
        x.assets[sym] = (x.assets[sym] || 0) + amt;
        x.usd += usd;
        map.set(addr, x);
      };
      if (c?.type === 'TransferContract') { const amt = Number(v.amount) / 1e6; add(tronAddr(v.to_address), 'TRX', amt, amt * rate); }
      for (const t of TronSource.transfers(info)) add(t.to, t.sym, t.amt, t.amt);
      return { from, time: info?.blockTimeStamp || tx.raw_data.timestamp || null, candidates: [...map.values()].sort((a, b) => b.usd - a.usd) };
    },
    async xrp(f, opt, txid) {
      const src = new XrpSource(f, opt);
      const r = await src.rpc('tx', { transaction: txid.toUpperCase(), binary: false });
      if (!r) return null;
      const tx = r.tx_json || r;
      const meta = r.meta || r.metaData;
      if (tx.TransactionType !== 'Payment' || !tx.Destination) return { from: tx.Account, candidates: [] };
      await src.loadNames();
      const d = meta?.delivered_amount ?? meta?.DeliveredAmount;
      const isXrp = typeof d === 'string';
      const amt = isXrp ? Number(d) / 1e6 : Number(d?.value || 0);
      return { from: tx.Account, time: ((tx.date ?? r.date ?? 0) + 946684800) * 1000, candidates: [{ addr: tx.Destination, label: src.classify(tx.Destination).label, assets: { [isXrp ? 'XRP' : xrpCurrency(d?.currency)]: amt }, usd: 0, note: tx.DestinationTag != null ? `宛先タグ ${tx.DestinationTag}` : '' }] };
    },
    async btc(f, opt, txid) {
      const src = new BtcSource(f, opt);
      const t = await src.tx(txid.toLowerCase());
      if (!t) return null;
      const usd = await src.price();
      const ins = new Set(t.vin.map((v) => v.addr).filter(Boolean));
      const cands = t.vout.filter((o) => o.addr && o.value > 0).map((o) => {
        const btc = o.value / 1e8;
        const change = ins.has(o.addr);
        const round = !change && (o.value % 100000 === 0);   // 0.001 BTC 単位のきりのいい金額
        return { addr: o.addr, assets: { BTC: btc }, usd: btc * usd, change, note: change ? 'おつり（送り主のアドレスへ戻る）' : round ? 'きりのいい金額（送金先の可能性が高め）' : '' };
      });
      return { from: [...ins][0] || '', time: t.time, candidates: cands.sort((a, b) => (a.change - b.change) || (b.note.startsWith('きり') - a.note.startsWith('きり')) || b.usd - a.usd) };
    },
  };
  async function recipients({ asset, txid, fetcher, onLog }) {
    const f = fetcher || new Fetcher(onLog);
    const opt = { ...DEFAULTS };
    txid = String(txid || '').trim();
    const isEvm = /^0x[0-9a-fA-F]{64}$/.test(txid);
    if (!isEvm && !/^[0-9a-fA-F]{64}$/.test(txid)) throw new TraceError('トランザクションIDの形が正しくありません（0x で始まる66文字、または64文字の英数字）');
    const order = isEvm ? ['eth'] : [...new Set([asset, 'btc', 'trx', 'xrp'].filter((a) => ['btc', 'trx', 'xrp'].includes(a)))];
    for (const chain of order) {
      let r = null;
      try { r = await RECIP[chain](f, opt, txid); } catch (e) {
        if (e instanceof TraceAbort || e instanceof TracePause) throw e;
        r = null;   // そのチェーンには無い（形の違う ID 等）
      }
      if (r) {
        if (!r.candidates.length) throw new TraceError(`この取引（${chain === 'eth' ? 'Ethereum' : chain === 'btc' ? 'Bitcoin' : chain === 'trx' ? 'Tron' : 'XRP'}）からは、追跡できる送金先が読み取れませんでした（価格の分からないトークンのみ・送金以外の取引など）。送金先アドレスを入力してください`);
        return { asset: chain, calls: f.calls, ...r };
      }
    }
    throw new TraceError(isEvm
      ? 'このトランザクションは Ethereum 上に見つかりませんでした。BNB Chain（BSC）・Base・Polygon など、別のチェーンの取引の可能性があります（このサイトは Ethereum 本体のみ対応）'
      : 'このトランザクションは Bitcoin・Tron・XRP のどれにも見つかりませんでした。IDを確認してください', { notFound: isEvm });
  }

  /* =========================================================
   *  集計
   * ========================================================= */

  const TERMINAL = ['exchange', 'swapsvc', 'mixer', 'bridge', 'service', 'hub', 'contract', 'dex', 'rest', 'dust', 'limit'];

  function kindName(k) {
    return {
      exchange: '取引所', swapsvc: 'インスタント交換サービス', dex: 'DEXで別通貨へ交換', bridgehop: 'ブリッジ（別チェーンへ中継）', mixer: 'ミキシング', bridge: 'ブリッジ（他チェーンへ）', service: 'サービス', hub: '高頻度・大口アドレス',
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
      const name = ['exchange', 'swapsvc', 'mixer', 'bridge', 'service', 'dex'].includes(kind)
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
    const priority = ['exchange', 'swapsvc', 'mixer', 'bridge', 'service', 'hub', 'contract', 'dex'];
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
    if (asset === 'trx') return traceTron(new TronSource(f, opt), addr.trim(), txid.trim().replace(/^0x/i, '').toLowerCase(), opt, log, resume);
    if (asset === 'xrp') return traceXrp(new XrpSource(f, opt), addr.trim(), txid.trim().replace(/^0x/i, '').toUpperCase(), opt, log, resume);
    if (asset === 'btc') return traceBtc(new BtcSource(f, opt), addr.trim(), txid.trim().replace(/^0x/i, '').toLowerCase(), opt, log, resume);
    throw new TraceError('未対応の暗号資産です');
  }

  // 追跡の仕組みを変えたら上げる（過去ログの結果は、同じ版のものだけ再現に使う）
  const VERSION = '2026-12-15-amounts';
  global.PlusEngine = { VERSION, trace, recipients, tronAddr, Fetcher, TraceError, TraceAbort, TracePause, evmClassify, xrpCurrency, kindName, DEFAULTS, KNOWN_BTC, short };
})(typeof window !== 'undefined' ? window : globalThis);
