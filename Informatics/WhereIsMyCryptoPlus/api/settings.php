<?php
/**
 * Where is my crypto — Plus  設定変更パスワードの確認
 *
 * POST {"password": "..."} を受け取り、settings_auth.php の PBKDF2 ハッシュと照合します。
 * 総当たりを防ぐため、同じIPからの失敗は15分間に5回までにしています。
 */

$MAX_FAILS = 5;
$WINDOW = 900;   // 秒
$STATE_DIR = __DIR__ . '/../logs/auth';   // logs/ はブラウザから見えない

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

function respond($code, $obj, $headers = []) {
    http_response_code($code);
    foreach ($headers as $h) header($h);
    echo json_encode($obj, JSON_UNESCAPED_UNICODE);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') respond(405, ['ok' => false]);
$auth = include __DIR__ . '/settings_auth.php';
if (!is_array($auth) || empty($auth['hash'])) respond(503, ['ok' => false, 'error' => 'not configured']);

$len = (int)($_SERVER['CONTENT_LENGTH'] ?? 0);
if ($len <= 0 || $len > 2048) respond(400, ['ok' => false]);
$data = json_decode(file_get_contents('php://input'), true);
$pw = is_array($data) && is_string($data['password'] ?? null) ? $data['password'] : '';
if ($pw === '' || strlen($pw) > 200) respond(400, ['ok' => false]);

// 失敗回数（IPごと）
if (!is_dir($STATE_DIR)) @mkdir($STATE_DIR, 0755, true);
$file = $STATE_DIR . '/' . sha1($_SERVER['REMOTE_ADDR'] ?? 'unknown') . '.json';
$fp = @fopen($file, 'c+');
if (!$fp) respond(500, ['ok' => false]);
flock($fp, LOCK_EX);
$st = json_decode(stream_get_contents($fp), true) ?: ['start' => time(), 'fails' => 0];
if (time() - $st['start'] >= $WINDOW) $st = ['start' => time(), 'fails' => 0];
if ($st['fails'] >= $MAX_FAILS) {
    flock($fp, LOCK_UN); fclose($fp);
    $wait = $WINDOW - (time() - $st['start']);
    respond(429, ['ok' => false, 'error' => 'too many attempts', 'retry' => $wait], ["Retry-After: $wait"]);
}

$calc = hash_pbkdf2('sha256', $pw, hex2bin($auth['salt']), (int)$auth['iterations']);
$ok = hash_equals($auth['hash'], $calc);
$st['fails'] = $ok ? 0 : $st['fails'] + 1;
ftruncate($fp, 0); rewind($fp); fwrite($fp, json_encode($st));
flock($fp, LOCK_UN); fclose($fp);

if (!$ok) {
    usleep(800000);   // 失敗時は少し待たせる
    respond(401, ['ok' => false, 'left' => max(0, $MAX_FAILS - $st['fails'])]);
}
respond(200, ['ok' => true]);
