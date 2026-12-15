/*
 * 追跡結果のリンク（アドレス・トランザクション）
 *  - ふつうにクリック：OKLink（対応しているチェーン）で開く。OKLink が無いチェーンはそのチェーンの代表的なエクスプローラー
 *  - 右クリック（スマホは長押し）：ほかのエクスプローラーを選べるメニュー（ID のコピーも）
 * 使い方：XLink.html(kind, chain, id, text) で <a> を作る。kind は 'tx' か 'address'、chain は eth / btc / trx / xrp
 */
(function (global) {
  'use strict';

  // 先頭が既定（クリックで開く）。OKLink があるチェーンは OKLink を先頭に
  const SITES = {
    eth: [
      ['OKLink', (k, id) => `https://www.oklink.com/eth/${k === 'tx' ? 'tx' : 'address'}/${id}`],
      ['Blockscout', (k, id) => `https://eth.blockscout.com/${k === 'tx' ? 'tx' : 'address'}/${id}`],
      ['Etherscan', (k, id) => `https://etherscan.io/${k === 'tx' ? 'tx' : 'address'}/${id}`],
    ],
    btc: [
      ['OKLink', (k, id) => `https://www.oklink.com/btc/${k === 'tx' ? 'tx' : 'address'}/${id}`],
      ['mempool.space', (k, id) => `https://mempool.space/${k === 'tx' ? 'tx' : 'address'}/${id}`],
      ['Blockstream', (k, id) => `https://blockstream.info/${k === 'tx' ? 'tx' : 'address'}/${id}`],
    ],
    trx: [
      ['OKLink', (k, id) => `https://www.oklink.com/trx/${k === 'tx' ? 'tx' : 'address'}/${id}`],
      ['TRONSCAN', (k, id) => `https://tronscan.org/#/${k === 'tx' ? 'transaction' : 'address'}/${id}`],
    ],
    xrp: [
      ['XRPSCAN', (k, id) => `https://xrpscan.com/${k === 'tx' ? 'tx' : 'account'}/${id}`],
      ['Bithomp', (k, id) => `https://bithomp.com/explorer/${id}`],
    ],
  };

  // アドレス・トランザクションIDの形からチェーンを判定（分からなければ fallback）
  function chainOf(id, fallback) {
    const a = String(id || '');
    if (/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a)) return 'trx';
    if (/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(a)) return 'xrp';
    if (/^(bc1[02-9ac-hj-np-z]{20,87}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/.test(a)) return 'btc';
    if (/^0x[0-9a-fA-F]{40}$/.test(a) || /^0x[0-9a-fA-F]{64}$/.test(a)) return 'eth';
    return fallback;
  }
  function sites(chain) { return SITES[chain] || []; }
  function url(kind, chain, id) {
    const s = sites(chain)[0];
    return s ? s[1](kind, id) : '';
  }
  function name(chain) {
    const s = sites(chain)[0];
    return s ? s[0] : '';
  }
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // <a> を作る（右クリックメニュー用の情報を data 属性に持たせる）
  function html(kind, chain, id, text, cls = '') {
    const u = url(kind, chain, id);
    if (!u) return esc(text);
    return `<a class="xl${cls ? ` ${cls}` : ''}" href="${esc(u)}" target="_blank" rel="noopener" data-xl="${esc(kind)}|${esc(chain)}|${esc(id)}" title="クリックで ${esc(name(chain))} を開く（右クリックでほかのサイト）">${esc(text)}</a>`;
  }
  // SVG 用（図の中のリンク）
  function svgAttrs(kind, chain, id) {
    const u = url(kind, chain, id);
    return u ? `href="${esc(u)}" target="_blank" data-xl="${esc(kind)}|${esc(chain)}|${esc(id)}"` : '';
  }

  // ---- 右クリックメニュー ----
  let menu = null;
  function close() { if (menu) { menu.remove(); menu = null; } }
  function open(x, y, kind, chain, id) {
    close();
    menu = document.createElement('div');
    menu.className = 'xl-menu';
    menu.setAttribute('role', 'menu');
    const label = kind === 'tx' ? 'トランザクション' : 'アドレス';
    const items = sites(chain).map(([n, f], i) => `<a role="menuitem" href="${esc(f(kind, id))}" target="_blank" rel="noopener">${esc(n)} で開く${i === 0 ? '<span>（既定）</span>' : ''}</a>`).join('');
    menu.innerHTML = `<div class="xl-head">${label}：${esc(id.length > 22 ? `${id.slice(0, 10)}…${id.slice(-8)}` : id)}</div>${items}`
      + `<button type="button" data-copy>${label === 'アドレス' ? 'アドレス' : 'ID'}をコピー</button>`;
    document.body.appendChild(menu);
    const r = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - r.width - 8)) + window.scrollX}px`;
    menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - r.height - 8)) + window.scrollY}px`;
    menu.addEventListener('click', (e) => {
      if (e.target.closest('[data-copy]')) {
        const done = () => { const b = menu?.querySelector('[data-copy]'); if (b) b.textContent = 'コピーしました'; setTimeout(close, 700); };
        (navigator.clipboard?.writeText(id) || Promise.reject()).then(done, () => { prompt('コピーしてください', id); close(); });
        return;
      }
      if (e.target.closest('a')) setTimeout(close, 0);
    });
  }
  document.addEventListener('contextmenu', (e) => {
    const a = e.target.closest?.('[data-xl]');
    if (!a) return;
    const [kind, chain, ...rest] = a.getAttribute('data-xl').split('|');
    const id = rest.join('|');
    if (!sites(chain).length) return;
    e.preventDefault();
    open(e.clientX, e.clientY, kind, chain, id);
  });
  document.addEventListener('click', (e) => { if (menu && !menu.contains(e.target)) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  window.addEventListener('scroll', close, { passive: true });

  global.XLink = { url, name, html, svgAttrs, chainOf, sites };
})(window);
