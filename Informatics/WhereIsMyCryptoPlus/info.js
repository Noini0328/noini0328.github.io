'use strict';

/* 「本サイトについて」「免責事項」のポップアップ
 * data-open="モーダルのid" の要素で開き、data-close・背景クリック・Esc で閉じる */
(() => {
  const open = (id) => {
    const m = document.getElementById(id);
    if (!m) return;
    m.hidden = false;
    m.querySelector('[data-close]')?.focus();
  };
  const closeAll = () => document.querySelectorAll('.info-modal').forEach((m) => { m.hidden = true; });
  document.addEventListener('click', (e) => {
    const opener = e.target.closest('[data-open]');
    if (opener) { e.preventDefault(); open(opener.dataset.open); return; }
    if (e.target.closest('.info-modal [data-close]') || e.target.classList.contains('info-modal')) closeAll();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeAll(); });
})();
