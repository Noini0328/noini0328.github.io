#!/usr/bin/env python3
"""俺の暗号資産、どこ行った？ — ローカル確認用の簡易サーバー

使い方:
    python3 server.py            # http://127.0.0.1:8000/ で起動
    python3 server.py 8080       # ポートを指定
    python3 server.py --no-open  # ブラウザを自動で開かない

Python 3.7 以上・標準ライブラリのみで動きます。Ctrl+C で停止。
"""

import argparse
import functools
import http.server
import os
import sys
import threading
import webbrowser

HERE = os.path.dirname(os.path.abspath(__file__))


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


def main():
    parser = argparse.ArgumentParser(description="ローカル確認用サーバー")
    parser.add_argument("port", nargs="?", type=int, default=8000, help="ポート番号（既定: 8000）")
    parser.add_argument("--no-open", action="store_true", help="ブラウザを自動で開かない")
    args = parser.parse_args()

    handler = functools.partial(Handler, directory=HERE)
    try:
        httpd = http.server.ThreadingHTTPServer(("127.0.0.1", args.port), handler)
    except OSError as e:
        sys.exit(f"ポート {args.port} を使えませんでした（{e}）。別の番号を指定してください: python3 server.py 8080")

    url = f"http://127.0.0.1:{args.port}/"
    print(f"俺の暗号資産、どこ行った？ → {url}")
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
