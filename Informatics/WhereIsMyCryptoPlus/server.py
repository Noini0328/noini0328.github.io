#!/usr/bin/env python3
"""Where is my crypto — Plus  ローカル試験用サーバー（ログ保存つき）

使い方:
    python3 server.py                       # http://127.0.0.1:8000/ で起動（自分のPCからだけ）
    python3 server.py 8080                  # ポートを指定
    python3 server.py --host 0.0.0.0        # 他の端末からもアクセスできるようにする（サーバー設置用）
    python3 server.py --no-open             # ブラウザを自動で開かない
    python3 server.py --trust-proxy         # nginx などの後ろに置くとき（X-Forwarded-For のIPを記録）
    python3 server.py --no-log              # ログを保存しない
    python3 server.py --log-dir /var/oreno  # ログの保存先を変える（既定: このフォルダの logs/）

ローカル試験用です（本番はレンタルサーバーにそのまま置きます）。
ブロックチェーンのAPIは、ページ（ブラウザ）から直接呼びます。APIキーは使いません。
api/log.php と同じ形式で logs/log.csv に1行ずつ記録します（無い値は "-"）:
    日時(unixtime), 接続元IP, 暗号資産, 送金先アドレス, トランザクションID,
    到達結果, 到達STEP数, 到達先アドレス, 到達先情報, 過去ログから再現(元の日時unixtime)
api/lookup.php と同じく、同じ入力の過去の結果（logs/json）を返します。

Python 3.7 以上・標準ライブラリのみで動きます。Ctrl+C で停止。
"""

import argparse
import hashlib
import hmac
import csv
import io
import time
import functools
import http.server
import json
import os
import re
import sys
import threading
import webbrowser

HERE = os.path.dirname(os.path.abspath(__file__))
MAX_BODY = 4 * 1024 * 1024        # 受け付けるログの最大サイズ（詳細JSON込み）
HEADER = ["日時(unixtime)", "接続元IP", "暗号資産", "送金先アドレス", "トランザクションID",
          "到達結果", "到達STEP数", "到達先アドレス", "到達先情報", "過去ログから再現(元unixtime)"]

CONFIG = {"log_dir": os.path.join(HERE, "logs"), "logging": True, "trust_proxy": False}
LOCK = threading.Lock()

# 外から見えてはいけないパス（ログ・サーバー本体・隠しファイル）
BLOCKED = re.compile(r"^/(logs(/|$)|api(/|$)|server\.py$|README\.md$|\.)", re.I)


def wimc_key(asset, addr, txid):
    """入力を正規化して索引のハッシュを作る（api/lookup_key.php と同じ）"""
    asset = str(asset or "").strip().lower()
    addr = str(addr or "").strip()
    txid = re.sub(r"^0x", "", str(txid or "").strip(), flags=re.I).lower()
    if asset in ("", "-") or addr in ("", "-") or txid in ("", "-"):
        return None
    if addr[:2].lower() == "0x":
        addr = addr.lower()
    return hashlib.sha1(f"{asset}\n{addr}\n{txid}".encode("utf-8")).hexdigest()


def cell(value, n=200):
    """ブラウザから来た値は信用しない：文字列化・改行除去・長さ制限・空なら "-"（api/log.php と同じ）"""
    if value is None or isinstance(value, (dict, list)):
        return "-"
    text = " ".join(str(value).split())[:n]
    if text == "":
        return "-"
    if text != "-" and text[0] in "=+-@":
        text = "'" + text   # 表計算ソフトで数式として動かないように
    return text


class Handler(http.server.SimpleHTTPRequestHandler):
    # .js などを正しい Content-Type で返す
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".html": "text/html; charset=utf-8",
        "": "text/plain; charset=utf-8",  # LICENSE など拡張子なし
    }

    def end_headers(self):
        # 編集してすぐ確認できるようにキャッシュさせない
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def _blocked(self):
        path = self.path.split("?", 1)[0]
        return bool(BLOCKED.match(path))

    def do_GET(self):
        if self._blocked():
            self.send_error(404)
            return
        super().do_GET()

    def do_HEAD(self):
        if self._blocked():
            self.send_error(404)
            return
        super().do_HEAD()

    def client_ip(self):
        if CONFIG["trust_proxy"]:
            fwd = self.headers.get("X-Forwarded-For", "")
            if fwd:
                return fwd.split(",")[0].strip()[:64]
            real = self.headers.get("X-Real-IP", "")
            if real:
                return real.strip()[:64]
        return self.client_address[0]

    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    # ---- api/settings.php と同じ：設定変更パスワードの確認 ----
    AUTH_FAILS = {}

    def settings_auth(self):
        try:
            src = open(os.path.join(HERE, "api", "settings_auth.php"), encoding="utf-8").read()
            salt = re.search(r"'salt'\s*=>\s*'([0-9a-f]+)'", src).group(1)
            digest = re.search(r"'hash'\s*=>\s*'([0-9a-f]+)'", src).group(1)
            iters = int(re.search(r"'iterations'\s*=>\s*(\d+)", src).group(1))
        except Exception:
            self._json(503, {"ok": False, "error": "not configured"})
            return
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > 2048:
            self._json(400, {"ok": False})
            return
        try:
            pw = json.loads(self.rfile.read(length).decode("utf-8")).get("password", "")
        except Exception:
            pw = ""
        if not isinstance(pw, str) or not pw or len(pw) > 200:
            self._json(400, {"ok": False})
            return
        ip = self.client_ip()
        start, fails = self.AUTH_FAILS.get(ip, (time.time(), 0))
        if time.time() - start >= 900:
            start, fails = time.time(), 0
        if fails >= 5:
            self._json(429, {"ok": False, "error": "too many attempts", "retry": int(900 - (time.time() - start))})
            return
        calc = hashlib.pbkdf2_hmac("sha256", pw.encode("utf-8"), bytes.fromhex(salt), iters).hex()
        ok = hmac.compare_digest(calc, digest)
        self.AUTH_FAILS[ip] = (start, 0 if ok else fails + 1)
        if not ok:
            time.sleep(0.8)
            self._json(401, {"ok": False, "left": max(0, 5 - fails - 1)})
            return
        self._json(200, {"ok": True})

    # ---- api/lookup.php と同じ：同じ入力の過去の結果 ----
    def lookup(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > 4096:
            self._json(413, {"ok": False})
            return
        try:
            data = json.loads(self.rfile.read(length).decode("utf-8"))
            key = wimc_key(data.get("asset"), data.get("address"), data.get("txid"))
        except Exception:
            self._json(400, {"ok": False})
            return
        if not key or not CONFIG["logging"]:
            self._json(200, {"ok": True, "hits": []})
            return
        jdir = os.path.join(CONFIG["log_dir"], "json")
        idir = os.path.join(CONFIG["log_dir"], "index")
        ifile = os.path.join(idir, key + ".txt")
        names = []
        if os.path.exists(ifile):
            names = [n.strip() for n in open(ifile, encoding="utf-8") if re.match(r"^\d+(-\d+)?\.json$", n.strip())]
        elif os.path.exists(os.path.join(CONFIG["log_dir"], "log.csv")):
            un = lambda v: v[1:] if v.startswith("'") else v
            with open(os.path.join(CONFIG["log_dir"], "log.csv"), encoding="utf-8-sig", newline="") as f:
                for row in csv.reader(f):
                    if len(row) < 5 or not row[0].isdigit() or wimc_key(un(row[2]), un(row[3]), un(row[4])) != key:
                        continue
                    if len(row) > 9 and row[9] != "-":
                        continue
                    for n in sorted(os.listdir(jdir)) if os.path.isdir(jdir) else []:
                        if re.match(rf"^{row[0]}(-\d+)?\.json$", n) and n not in names:
                            names.append(n)
            if names:
                os.makedirs(idir, exist_ok=True)
                with open(ifile, "w", encoding="utf-8") as f:
                    f.write("\n".join(names) + "\n")
        hits = []
        for n in reversed(names):
            p = os.path.join(jdir, n)
            if not os.path.exists(p) or os.path.getsize(p) > MAX_BODY:
                continue
            try:
                j = json.load(open(p, encoding="utf-8"))
            except Exception:
                continue
            inp = j.get("input") or {}
            if wimc_key(inp.get("asset"), inp.get("addr"), inp.get("txid")) != key:
                continue
            j.pop("ip", None)
            hits.append({"time": int(j.get("savedAt") or 0), "json": j})
            if len(hits) >= 3:
                break
        self._json(200, {"ok": True, "hits": hits})

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        if path.endswith("/api/settings.php"):
            self.settings_auth()
            return
        if path.endswith("/api/lookup.php"):
            self.lookup()
            return
        # レンタルサーバー用の api/log.php と同じ場所で受け付ける
        if not path.endswith("/api/log.php"):
            self.send_error(404)
            return
        if not CONFIG["logging"]:
            self._json(200, {"ok": True, "logging": False})
            return

        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BODY:
            self._json(413, {"ok": False, "error": "too large"})
            return
        try:
            data = json.loads(self.rfile.read(length).decode("utf-8"))
            if not isinstance(data, dict):
                raise ValueError("not an object")
        except Exception:
            self._json(400, {"ok": False, "error": "bad json"})
            return

        now = int(time.time())
        row = [
            now,
            cell(self.client_ip(), 64),
            cell(data.get("asset"), 20),
            cell(data.get("address"), 120),
            cell(data.get("txid"), 120),
            cell(data.get("result"), 40),
            cell(data.get("steps"), 4),
            cell(data.get("goal_address"), 120),
            cell(data.get("goal_info"), 200),
            str(data["cached_from"]) if str(data.get("cached_from", "")).isdigit() else "-",
        ]
        cached = row[9] != "-"
        os.makedirs(CONFIG["log_dir"], exist_ok=True)
        path_csv = os.path.join(CONFIG["log_dir"], "log.csv")
        with LOCK:
            new_file = not os.path.exists(path_csv) or os.path.getsize(path_csv) == 0
            buf = io.StringIO()
            writer = csv.writer(buf, lineterminator="\n")
            if new_file:
                writer.writerow(HEADER)
            writer.writerow(row)
            with open(path_csv, "a", encoding="utf-8-sig" if new_file else "utf-8", newline="") as f:
                f.write(buf.getvalue())

            # 詳細JSON（CSVの行と同じ unixtime の名前で保存）— api/log.php と同じ
            json_name = None
            rj = data.get("result_json")
            if not cached and isinstance(rj, dict) and rj.get("format") in ("where-is-my-crypto", "where-is-my-crypto-plus"):
                jdir = os.path.join(CONFIG["log_dir"], "json")
                os.makedirs(jdir, exist_ok=True)
                rj["savedAt"] = now
                rj["ip"] = self.client_ip()
                name = f"{now}.json"
                i = 2
                while os.path.exists(os.path.join(jdir, name)) and i < 1000:
                    name = f"{now}-{i}.json"
                    i += 1
                with open(os.path.join(jdir, name), "w", encoding="utf-8") as f:
                    json.dump(rj, f, ensure_ascii=False)
                json_name = name
                key = wimc_key(data.get("asset"), data.get("address"), data.get("txid"))
                if key and rj.get("result"):
                    idir = os.path.join(CONFIG["log_dir"], "index")
                    os.makedirs(idir, exist_ok=True)
                    with open(os.path.join(idir, key + ".txt"), "a", encoding="utf-8") as f:
                        f.write(name + "\n")

        self._json(200, {"ok": True, "time": now, "json": json_name})


def main():
    parser = argparse.ArgumentParser(description="Where is my crypto — Plus ローカル試験用サーバー")
    parser.add_argument("port", nargs="?", type=int, default=8000, help="ポート番号（既定: 8000）")
    parser.add_argument("--host", default="127.0.0.1", help="待ち受けるアドレス（既定: 127.0.0.1。サーバー設置時は 0.0.0.0）")
    parser.add_argument("--no-open", action="store_true", help="ブラウザを自動で開かない")
    parser.add_argument("--no-log", action="store_true", help="調査ログを保存しない")
    parser.add_argument("--log-dir", default=CONFIG["log_dir"], help="ログの保存先（既定: このフォルダの logs/）")
    parser.add_argument("--trust-proxy", action="store_true", help="X-Forwarded-For のIPを記録する（リバースプロキシの後ろに置くとき）")
    args = parser.parse_args()

    CONFIG.update(log_dir=os.path.abspath(args.log_dir), logging=not args.no_log, trust_proxy=args.trust_proxy)

    handler = functools.partial(Handler, directory=HERE)
    try:
        httpd = http.server.ThreadingHTTPServer((args.host, args.port), handler)
    except OSError as e:
        sys.exit(f"ポート {args.port} を使えませんでした（{e}）。別の番号を指定してください: python3 server.py 8080")

    shown = "127.0.0.1" if args.host in ("0.0.0.0", "::") else args.host
    url = f"http://{shown}:{args.port}/"
    print(f"Where is my crypto — Plus → {url}")
    print(f"調査ログ: {CONFIG['log_dir'] if CONFIG['logging'] else '保存しない'}")
    print("停止するには Ctrl+C")
    if not args.no_open:
        threading.Timer(0.5, lambda: webbrowser.open(url)).start()

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n停止しました")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
