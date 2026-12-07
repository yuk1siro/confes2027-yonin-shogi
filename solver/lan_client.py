"""四人将棋ダブルス LAN 対局クライアント — 通信と指し手の送信だけのテンプレート（Python 3.8 以上、標準ライブラリのみ）

    python lan_client.py --server http://192.168.0.10:8080 --seat 2 --name TeamA

    seat: 2=北（先手チームのアルゴリズム） 3=東（後手チームのアルゴリズム）

このファイル1つで動きます。思考部分は think() だけ。今はランダムな合法手（駒を取れる手を優先）を返します。

流れ
  1. GET  /api/state                   対局の状態を見て、席が空いていれば POST /api/cmd {t:'sit'} で着席
  2. GET  /api/turn?seat=..            自分の手番なら局面・持ち駒・合法手・残り時間が返る（0.1秒ごとに確認）
  3. POST /api/move {seat, ply, move}  指し手を送る。締切（1手10秒）までなら何度でも送り直せて、最後に送った手が適用される

局面(req)の形式
  seat, team(0先手 南北 / 1後手 西東), ply(手数), timeLeftMs(この手の残り時間), turn
  board  81要素。値 = 対局者*16 + 駒種（0空 1歩 2銀 3金 4飛 5王 6と 7成銀 8竜）、sq = y*9 + x
         x=0 が9筋（西側）、y=0 が一段目（北側）
  hands  hands[対局者] = [歩, 銀, 金, 飛]
  legalMoves  合法手のリスト（下の move と同じ形式）
指し手(move)の形式
  {"from": {"x":4,"y":6} or None, "to": {"x":4,"y":5}, "drop": None or "P"/"S"/"G"/"R", "promote": False}
  打つ手は from=None で drop に駒の種類
"""
import argparse
import json
import random
import time
import urllib.request

p = argparse.ArgumentParser()
p.add_argument("--server", default="http://localhost:8080")
p.add_argument("--seat", type=int, default=2)
p.add_argument("--name", default="MyAI")
args = p.parse_args()

SERVER = args.server.rstrip("/")
SEAT = args.seat
NAME = args.name
SAFETY_MS = 700        # 締切より少し前に打ち切る（通信の時間を見込む）
FINAL_AT_END = True    # 考え終わったら final:true で確定させる（練習用サーバの追加機能。対応しないサーバでは無視されるだけ）
CLIENT_ID = "ai-%d-%06x" % (SEAT, random.randrange(1 << 24))
SEAT_NAMES = ["南", "西", "北", "東"]


# ───────────────────────── 思考部分（ここを自分のアルゴリズムに置き換える） ─────────────────────────
def think(req, submit, time_up):
    """
    req      局面（上の形式）
    submit   submit(move, final=False) で指し手を送る。何度呼んでもよく、最後に送った手が採用される
    time_up  time_up() が True ならそろそろ打ち切る時間

    反復深化なら「深さ1の最善手を submit → 深さ2の最善手を submit → …」とすれば、
    時間切れになってもそれまでで一番深く読んだ手が指される。
    戻り値: 最終的な手（submit 済みなら None でよい）
    """
    moves = req["legalMoves"]
    if not moves:
        return None                       # 指せる手がない → 何も送らない（締切でパス）
    board = req["board"]
    captures = [m for m in moves if m["from"] is not None and board[m["to"]["y"] * 9 + m["to"]["x"]] != 0]

    submit(random.choice(moves))          # まず何か送っておく（保険）
    if time_up():
        return None
    return random.choice(captures or moves)
# ──────────────────────────────────────────────────────────────────────────────────


def api(path, body=None):
    url = SERVER + path
    if body is None:
        req = urllib.request.Request(url, headers={"Cache-Control": "no-store"})
    else:
        data = json.dumps({"clientId": CLIENT_ID, **body}).encode("utf-8")
        req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=3) as r:
        return json.loads(r.read().decode("utf-8"))


def ensure_seated():
    """席が空いていれば座る。座っていれば True"""
    snap = api("/api/state?clientId=" + CLIENT_ID)
    s = snap["seats"][SEAT]
    if s.get("owner") == CLIENT_ID:
        return True
    r = api("/api/cmd", {"msg": {"t": "sit", "seat": SEAT, "name": NAME}})
    if r.get("ok"):
        print(f"{SEAT_NAMES[SEAT]}に着席しました")
        return True
    print(f"着席できません（{r.get('error')}）。待機中…")
    return False


def play_turn(req):
    started = time.time()
    limit = ((req.get("timeLeftMs") or 10000) - SAFETY_MS) / 1000
    sent = 0

    def time_up():
        return time.time() - started >= limit

    def submit(move, final=False):
        nonlocal sent
        if time.time() - started >= limit + (SAFETY_MS - 100) / 1000:
            return {"ok": False, "error": "締切後なので送りません"}
        sent += 1
        try:
            return api("/api/move", {"seat": SEAT, "ply": req["ply"], "move": move, "final": final})
        except Exception as e:
            return {"ok": False, "error": str(e)}

    best = None
    try:
        best = think(req, submit, time_up)
    except Exception as e:
        print("think でエラー:", e)
    if best is not None:
        submit(best, final=FINAL_AT_END)  # None なら何もしない（最後に submit した手が締切で適用される）
    print(f"{req['ply']}手目: 送信{sent}回 {int((time.time() - started) * 1000)}ms")


def main():
    print(f"接続先 {SERVER} / {SEAT_NAMES[SEAT]} / {NAME}")
    seated, last_ply, last_phase = False, -1, ""
    while True:
        try:
            if not seated:
                seated = ensure_seated()
                if not seated:
                    time.sleep(1)
                    continue
            t = api(f"/api/turn?clientId={CLIENT_ID}&seat={SEAT}")
            if t.get("myTurn"):
                if t["ply"] != last_ply:
                    last_ply = t["ply"]
                    play_turn(t)
            else:
                if not t.get("seatOwner"):
                    seated = False        # 席を外された・サーバが再起動した → 座り直す
                if t.get("phase") != last_phase:
                    if t.get("phase") == "playing":
                        print("対局開始")
                        last_ply = -1
                    if t.get("phase") == "ended":
                        print("終局:", (t.get("result") or {}).get("reason", ""))
                    last_phase = t.get("phase")
        except Exception as e:
            print("サーバに接続できません。再試行…", e)
            seated = False
            time.sleep(1)
        time.sleep(0.1)


if __name__ == "__main__":
    main()
