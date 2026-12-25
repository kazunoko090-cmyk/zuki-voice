#!/usr/bin/env python3
"""Mac アプリの試し用（native/.build/ZVTest.app）を動かして、固まり・通信切れ・待ちの直しを確かめる。
今入っている Zuki Voice・マイク・貼り付け・本番のサーバーには触らない。
  ./native/build.sh --test && python3 tools/test-native.py
"""
import json, os, re, shutil, signal, subprocess, sys, threading, time, base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP = f"{HERE}/native/.build/ZVTest.app"
EXE = f"{APP}/Contents/MacOS/ZVTest"
ROOT = os.path.expanduser("~/Library/Caches/ZVTest")
LOG = f"{ROOT}/test.log"
mode = {}; seen = []

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        kind = "t" if self.path.endswith("transcribe") else "p"
        seen.append((kind, time.time(), body))
        if mode.get("stall_" + kind, 0) > 0:      # 受け取ったまま返事をしない
            mode["stall_" + kind] -= 1
            time.sleep(60); return
        code = mode.get("code_" + kind, 200)
        time.sleep(0.4)
        out = {"ok": True, "text": "試しの文です" if kind == "t" else body["text"] + "。"} if code == 200 else {"ok": False, "error": "x"}
        d = json.dumps(out, ensure_ascii=False).encode()
        try:
            self.send_response(code); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(d)))
            if not mode.get("nohead"): self.send_header("x-zv-ms", "400")
            self.end_headers(); self.wfile.write(d)
        except (BrokenPipeError, ConnectionResetError): pass

srv = None
def up():
    global srv
    ThreadingHTTPServer.allow_reuse_address = True; ThreadingHTTPServer.daemon_threads = True
    srv = ThreadingHTTPServer(("127.0.0.1", 8791), H); threading.Thread(target=srv.serve_forever, daemon=True).start()
def down():
    global srv
    srv.shutdown(); srv.server_close(); srv = None

def pid():
    r = subprocess.run(["pgrep", "-f", EXE], capture_output=True, text=True).stdout.split()
    return int(r[0]) if r else None
def launch(): subprocess.run(["open", "-g", APP], check=True); wait(lambda: pid(), 5); time.sleep(0.8)
def quit_():
    subprocess.run(["pkill", "-9", "-f", EXE])
    wait(lambda: not pid(), 5)
def fn(): subprocess.run(["notifyutil", "-p", "com.kazunoko090.zukivoice.test.toggle"], check=True)
def log(): return open(LOG, encoding="utf-8").read() if os.path.exists(LOG) else ""
def pasted():
    p = f"{ROOT}/pasted.txt"; return open(p, encoding="utf-8").read() if os.path.exists(p) else None
def files(d):
    p = f"{ROOT}/support/{d}"; return sorted(os.listdir(p)) if os.path.isdir(p) else []
def wait(f, sec):
    t = time.time()
    while time.time() - t < sec:
        if f(): return max(0.1, round(time.time() - t, 1))
        time.sleep(0.05)
    return None
def put(name, v): open(f"{ROOT}/{name}", "w").write(str(v))
def reset():
    quit_(); mode.clear(); seen.clear()
    for n in ("hang", "hangstop", "silent", "pasted.txt", "test.log"):
        if os.path.exists(f"{ROOT}/{n}"): os.remove(f"{ROOT}/{n}")
    shutil.rmtree(f"{ROOT}/support", ignore_errors=True); os.makedirs(f"{ROOT}/support")
    open(f"{ROOT}/support/key", "w").write("test")
def record(sec=1.0):
    fn(); assert wait(lambda: "録音開始" in log(), 8), "録音が始まらない"; time.sleep(sec); fn()

results = []
def check(name, ok, note=""):
    results.append(ok); print(("○" if ok else "×"), name, "|", note, flush=True)

def t_normal():
    reset(); launch(); record()
    w = wait(pasted, 8); l = log()
    a = seen[0][2]["audio"] if seen else ""
    check("ふつうに入力できる", pasted() == "試しの文です。" and not files("recording") and not files("unsent"), f"{w}秒・送ったのは{'m4a' if b'ftyp' in base64.b64decode(a[:64]) else 'ほか'}・録音は残らない")
    m = re.findall(r"内訳 (.+)", l); check("記録に通信とサーバーの時間が分かれて出る", len(m) == 2 and all("通信" in x and "サーバー0.4" in x for x in m), " / ".join(m))
    mode["nohead"] = 1; os.remove(f"{ROOT}/pasted.txt"); fn(); time.sleep(1); fn(); wait(pasted, 8)
    check("サーバーが時間を知らせない時の記録", "返事待ち" in log(), re.findall(r"内訳 (.+)", log())[-1])
def t_hang1():
    reset(); launch(); put("hang", 1); p = pid(); t = time.time(); fn()
    s = wait(lambda: "自分で起動し直す" in log(), 6); r = wait(lambda: "録音開始" in log(), 8); all_ = round(time.time() - t, 1)
    q = pid(); time.sleep(0.8); fn(); wait(pasted, 8)
    check("準備で固まる→3秒で自分で起動し直し、そのまま録音が始まる", bool(s and r and q != p and pasted() == "試しの文です。"), f"気づくまで{s}秒・録音が始まるまで合わせて{all_}秒・その後入力できた")
def t_hang2():
    reset(); launch(); put("hang", 2); fn()
    r = wait(lambda: log().count("自分で起動し直す") == 2, 12); time.sleep(2.0)
    n = log().count("録音開始"); fn(); ok = wait(lambda: log().count("録音開始") == n + 1, 5); time.sleep(0.5); fn(); wait(pasted, 8)
    check("2回続けて固まる→勝手に録音を始めず、fn で始められる", bool(r and n == 0 and ok and pasted()), f"2回目まで{r}秒")
def t_alive():
    reset(); launch(); put("hang", 1); fn(); time.sleep(1); fn()
    ok = wait(lambda: "state=preparing" in log(), 0.5)
    check("固まっている間も fn の合図を受け取れる", ok is not None, "前は受け取れなかった"); wait(lambda: "自分で起動し直す" in log(), 6)
def t_hangstop():
    reset(); launch(); put("hangstop", 1); record(1.0)
    r = wait(lambda: files("unsent"), 10); d = subprocess.run(["afinfo", f"{ROOT}/support/unsent/{files('unsent')[0]}"], capture_output=True, text=True).stdout if files("unsent") else ""
    s = re.search(r"estimated duration: ([\d.]+)", d)
    check("止める時に固まる→起動し直し、録音は残る", bool(r and s and float(s.group(1)) > 3), f"{s and s.group(1)}秒分が残った")
def t_down():
    reset(); down(); launch(); record(); r = wait(lambda: files("unsent"), 10); l = log()
    kept = files("unsent"); check("通信が切れている→1回送り直し、だめなら録音を残す", bool(r and "自動で1回送り直す" in l and l.count("通信失敗") == 2 and pasted() is None), f"{r}秒で保存 {kept}")
    up(); subprocess.run(["notifyutil", "-p", "com.kazunoko090.zukivoice.test.resend"]); ok = wait(lambda: "コピーだけ" in log(), 8); time.sleep(0.3)
    check("つながった後、メニューから送り直せる", bool(ok) and not files("unsent") and pasted() is None, "文はコピーだけ（勝手に貼らない）・送れたら録音は消える")
def t_stall():
    reset(); launch(); mode["stall_t"] = 1; record(1.0); t = time.time(); w = wait(pasted, 20)
    k = [x[1] for x in seen if x[0] == "t"]
    check("文字起こしの返事が来ない（短い録音）→5秒で送り直す", bool(w and len(k) == 2 and 4.5 < k[1] - k[0] < 6 and w < 8), f"{round(k[1]-k[0],1)}秒後に送り直し・合わせて{w}秒で入力（前は60秒待って失敗）")
    os.remove(f"{ROOT}/pasted.txt"); seen.clear(); mode["stall_p"] = 1; fn(); time.sleep(1); fn(); w = wait(pasted, 20)
    check("整えの返事が来ない→5秒で送り直す", bool(w and w < 8), f"合わせて{w}秒で入力")
def t_stall_long():
    reset(); launch(); mode["stall_t"] = 1; record(4.5); w = wait(pasted, 25); k = [x[1] for x in seen if x[0] == "t"]
    check("返事が来ない（30秒より長い録音）→10秒で送り直す", bool(w and len(k) == 2 and 9.5 < k[1] - k[0] < 11), f"{[round(b-a,1) for a,b in zip(k,k[1:])]}秒後に送り直し・{w}秒で入力")
def t_codes():
    reset(); launch(); mode["code_t"] = 502; record(); wait(lambda: files("unsent"), 8); n = sum(x[0] == "t" for x in seen)
    check("声があるのに聞き取れなかった→録音を残す", len(files("unsent")) == 1 and n == 2, f"{n}回送った")
    reset(); put("silent", 1); launch(); mode["code_t"] = 502; record(); wait(lambda: "文字起こし失敗" in log(), 8); time.sleep(0.5)
    check("無音→録音を残さない", not files("unsent") and not files("recording"))
    reset(); launch(); mode["code_t"] = 401; record(); wait(lambda: files("unsent"), 8); n = sum(x[0] == "t" for x in seen)
    check("合言葉が違う→送り直さず、録音を残す", n == 1 and len(files("unsent")) == 1)
    reset(); launch(); mode["code_p"] = 500; record(); wait(pasted, 10)
    check("整えだけ失敗→聞き取ったままの文を入れる", pasted() == "試しの文です")
def t_kill():
    reset(); launch(); fn(); wait(lambda: "録音開始" in log(), 5); time.sleep(1.5); quit_(); launch()
    f = files("unsent"); subprocess.run(["notifyutil", "-p", "com.kazunoko090.zukivoice.test.resend"]); ok = wait(lambda: "コピーだけ" in log(), 8)
    check("録音中にアプリが落ちる→次に起動した時に残っていて、送り直せる", bool(f and ok), str(f))
def t_quick():
    reset(); launch(); fn(); fn(); time.sleep(2.5); n = log().count("録音停止")
    fn(); time.sleep(1); fn(); wait(pasted, 8)
    check("fn をすばやく2回→止まらず、次も使える", pasted() == "試しの文です。", f"録音停止 {n}回")

if __name__ == "__main__":
    os.makedirs(ROOT, exist_ok=True)
    if not os.path.exists(f"{ROOT}/voice.wav"):
        subprocess.run(["say", "-v", "Kyoko", "-o", f"{ROOT}/v.aiff", "これはズキボイスの試しです。" * 25], check=True)
        subprocess.run(["afconvert", "-f", "WAVE", "-d", "LEI16@16000", "-c", "1", f"{ROOT}/v.aiff", f"{ROOT}/voice.wav"], check=True)
    want = sys.argv[1:]
    up()
    try:
        for f in (t_normal, t_hang1, t_hang2, t_alive, t_hangstop, t_down, t_stall, t_stall_long, t_codes, t_kill, t_quick):
            if want and f.__name__ not in want: continue
            try: f()
            except Exception as e: check(f.__name__, False, repr(e)); print(log()[-1500:])
            if results and not results[-1]: print(log()[-1800:])
    finally:
        quit_()
    print(f"{sum(results)}/{len(results)}")
    sys.exit(0 if all(results) else 1)
