<?php
/**
 * 過去の調査の検索（レンタルサーバー用）
 *
 * 同じ入力（暗号資産・送金先アドレス・トランザクションID）の調査がログにあれば、
 * そのときの結果JSON（logs/json/<unixtime>.json）を新しい順に最大3件返します。
 * ページはこれを使って、APIを呼ばずに結果を再現します。
 * 返すJSONからは、調査した人のIPを取り除きます。
 *
 * 索引: logs/index/<入力のハッシュ>.txt（JSONのファイル名を1行ずつ）。
 * 索引ができる前の古いログは、logs/log.csv を読んで探し、見つかれば索引を作ります。
 */

$LOG_DIR = __DIR__ . '/../logs';   // log.php と同じ場所にしてください
$LOOKUP = true;                     // false にすると過去の結果を使わない（毎回APIで調べる）

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
function respond($code, $obj) { http_response_code($code); echo json_encode($obj, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES); exit; }

require __DIR__ . '/lookup_key.php';

if ($_SERVER['REQUEST_METHOD'] !== 'POST') respond(405, ['ok' => false, 'error' => 'POST only']);
if (!$LOOKUP) respond(200, ['ok' => true, 'hits' => []]);
$len = (int)($_SERVER['CONTENT_LENGTH'] ?? 0);
if ($len <= 0 || $len > 4096) respond(413, ['ok' => false]);
$data = json_decode(file_get_contents('php://input'), true);
if (!is_array($data)) respond(400, ['ok' => false]);
$key = wimc_key($data['asset'] ?? '', $data['address'] ?? '', $data['txid'] ?? '');
if ($key === null) respond(200, ['ok' => true, 'hits' => []]);

$jdir = $LOG_DIR . '/json';
$idir = $LOG_DIR . '/index';
$ifile = "$idir/$key.txt";
$names = [];
if (is_file($ifile)) {
    $names = array_values(array_filter(array_map('trim', file($ifile)), fn($n) => preg_match('/^\d+(-\d+)?\.json$/', $n)));
} elseif (is_file("$LOG_DIR/log.csv")) {
    // 索引がない（古いログ）→ CSV から同じ入力の行を探す
    $fp = fopen("$LOG_DIR/log.csv", 'r');
    while (($row = fgetcsv($fp)) !== false) {
        if (count($row) < 5 || !ctype_digit((string)$row[0])) continue;
        $un = fn($v) => ($v !== '' && $v[0] === "'") ? substr($v, 1) : $v;
        if (wimc_key($un($row[2]), $un($row[3]), $un($row[4])) !== $key) continue;
        if (($row[9] ?? '-') !== '-') continue;   // 過去ログからの再現の行（JSONなし）
        foreach (glob("$jdir/{$row[0]}*.json") ?: [] as $p) if (preg_match("/^{$row[0]}(-\\d+)?\\.json$/", basename($p))) $names[] = basename($p);
    }
    fclose($fp);
    $names = array_values(array_unique($names));
    if ($names && (is_dir($idir) || @mkdir($idir, 0755, true))) @file_put_contents($ifile, implode("\n", $names) . "\n", LOCK_EX);
}

$hits = [];
foreach (array_reverse($names) as $n) {
    $p = "$jdir/$n";
    if (!is_file($p) || filesize($p) > 4 * 1024 * 1024) continue;
    $j = json_decode(file_get_contents($p), true);
    if (!is_array($j)) continue;
    $in = $j['input'] ?? [];
    if (wimc_key($in['asset'] ?? '', $in['addr'] ?? '', $in['txid'] ?? '') !== $key) continue;   // 念のため中身も照合
    unset($j['ip']);
    $hits[] = ['time' => (int)($j['savedAt'] ?? 0), 'json' => $j];
    if (count($hits) >= 3) break;
}
respond(200, ['ok' => true, 'hits' => $hits]);
