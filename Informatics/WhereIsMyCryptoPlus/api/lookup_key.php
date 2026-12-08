<?php
// 入力（暗号資産・アドレス・トランザクションID）を正規化して、索引のファイル名（ハッシュ）を作る。log.php と lookup.php で共通
function wimc_key($asset, $addr, $txid) {
    $asset = strtolower(trim((string)$asset));
    $addr = trim((string)$addr);
    $txid = strtolower(preg_replace('/^0x/i', '', trim((string)$txid)));
    if ($asset === '' || $asset === '-' || $addr === '' || $addr === '-' || $txid === '' || $txid === '-') return null;
    if (preg_match('/^0x/i', $addr)) $addr = strtolower($addr);   // Ethereum のアドレスは大文字小文字を区別しない
    return sha1("$asset\n$addr\n$txid");
}
