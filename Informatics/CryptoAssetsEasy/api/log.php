<?php
/**
 * 俺の暗号資産、どこ行った？ — 調査ログの保存（レンタルサーバー用）
 *
 * 1回の調査ごとに logs/log.csv に1行追記します（無い値は "-"）。
 *   日時(unixtime), 接続元IP, 暗号資産, 送金先アドレス, トランザクションID,
 *   到達結果, 到達STEP数, 到達先アドレス, 到達先情報
 *
 * PHP 7.4 以上で動きます（さくらのレンタルサーバ等）。
 */

// ===== 設定 =====
// ログの保存先。公開フォルダの外に置くとより安全です（例: '/home/アカウント名/oreno-logs'）。
// 既定は公開フォルダ内の logs/（logs/.htaccess でブラウザから見えないようにしています）。
$LOG_DIR = __DIR__ . '/../logs';
$LOGGING = true;          // false にするとログを保存しない
$MAX_BODY = 16 * 1024;    // 受け付ける最大サイズ（入力値と結果だけなので小さくてよい）
// ================

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

function respond($code, $obj) {
    http_response_code($code);
    echo json_encode($obj, JSON_UNESCAPED_UNICODE);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') respond(405, ['ok' => false, 'error' => 'POST only']);
if (!$LOGGING) respond(200, ['ok' => true, 'logging' => false]);

$len = (int)($_SERVER['CONTENT_LENGTH'] ?? 0);
if ($len <= 0 || $len > $MAX_BODY) respond(413, ['ok' => false, 'error' => 'too large']);

$data = json_decode(file_get_contents('php://input'), true);
if (!is_array($data)) respond(400, ['ok' => false, 'error' => 'bad json']);

// ブラウザから来た値は信用しない：文字列化・改行除去・長さ制限・空なら "-"
// 表計算ソフトで数式として動かないよう、= + - @ で始まる値は先頭に ' を付ける（"-" そのものは除く）
function cell($v, $n = 200) {
    if (is_array($v) || is_object($v) || $v === null) return '-';
    $s = trim(preg_replace('/[\r\n\t]+/', ' ', (string)$v));
    $s = mb_substr($s, 0, $n, 'UTF-8');
    if ($s === '') return '-';
    if ($s !== '-' && preg_match('/^[=+\-@]/', $s)) $s = "'" . $s;
    return $s;
}

$row = [
    time(),                                   // 日時（unixtime）
    cell($_SERVER['REMOTE_ADDR'] ?? null, 64),// 接続元IP
    cell($data['asset'] ?? null, 20),         // 暗号資産
    cell($data['address'] ?? null, 120),      // 送金先アドレス
    cell($data['txid'] ?? null, 120),         // トランザクションID
    cell($data['result'] ?? null, 40),        // 到達結果
    cell($data['steps'] ?? null, 4),          // 到達STEP数
    cell($data['goal_address'] ?? null, 120), // 到達先アドレス
    cell($data['goal_info'] ?? null, 200),    // 到達先情報
];

if (!is_dir($LOG_DIR) && !@mkdir($LOG_DIR, 0755, true)) respond(500, ['ok' => false, 'error' => 'cannot create log dir']);

$file = $LOG_DIR . '/log.csv';
$fp = @fopen($file, 'a');
if (!$fp) respond(500, ['ok' => false, 'error' => 'cannot write log']);
flock($fp, LOCK_EX);
clearstatcache(true, $file);
if (filesize($file) === 0) {
    // 新しいファイルなら、Excel で文字化けしないよう BOM と見出し行を書く
    fwrite($fp, "\xEF\xBB\xBF");
    fputcsv($fp, ['日時(unixtime)', '接続元IP', '暗号資産', '送金先アドレス', 'トランザクションID', '到達結果', '到達STEP数', '到達先アドレス', '到達先情報']);
}
fputcsv($fp, $row);
fflush($fp);
flock($fp, LOCK_UN);
fclose($fp);

respond(200, ['ok' => true]);
