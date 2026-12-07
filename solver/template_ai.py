"""四人将棋ダブルス 自作AI テンプレート（Python 標準ライブラリのみ）

    python solver/template_ai.py            # http://localhost:8787/move で待ち受け

サイトの「自分のAI」で「自作AI（HTTP）」を選び、URL に http://localhost:8787/move を入れると、
手番のたびに局面が POST されます。decide() を自分のアルゴリズムに書き換えてください。

リクエスト(JSON):
  seat        自分の席 0南 1西 2北 3東
  team        0先手(南北) 1後手(西東)
  ply         手数
  timeLimitMs この時間内に返す（超えるとパス）
  board       81要素。値 = 対局者*16 + 駒種（0空 1歩 2銀 3金 4飛 5王 6と 7成銀 8竜）、sq = y*9 + x
              x=0 が9筋(西側)、y=0 が一段目(北側)
  hands       hands[対局者] = [歩, 銀, 金, 飛]
  legalMoves  合法手のリスト（下の move と同じ形式）
レスポンス(JSON):
  {"move": {"from": {"x":4,"y":6} or null, "to": {"x":4,"y":5}, "drop": null or "P"/"S"/"G"/"R", "promote": false}}
  または {"pass": true}
"""
import json
import random
from http.server import BaseHTTPRequestHandler, HTTPServer

PORT = 8787


def decide(req):
    """ここを自分のアルゴリズムに置き換える。今はランダムな合法手（駒を取れる手を優先）。"""
    moves = req["legalMoves"]
    if not moves:
        return None
    board = req["board"]
    captures = [m for m in moves if m["from"] is not None and board[m["to"]["y"] * 9 + m["to"]["x"]] != 0]
    return random.choice(captures or moves)


class Handler(BaseHTTPRequestHandler):
    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        # https のサイトから localhost へアクセスするとき（Chrome）に必要
        self.send_header("Access-Control-Allow-Private-Network", "true")

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
        move = decide(req)
        body = json.dumps({"move": move} if move else {"pass": True}).encode()
        self.send_response(200)
        self._cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        print("ply", req["ply"], "seat", req["seat"], "->", move)


class Server(HTTPServer):
    # Windows では再利用を許すと使用中のポートに重ねて起動できてしまうため無効化
    allow_reuse_address = False


if __name__ == "__main__":
    server = Server(("localhost", PORT), Handler)
    print(f"自作AI サーバ起動: http://localhost:{PORT}/move", flush=True)
    server.serve_forever()
