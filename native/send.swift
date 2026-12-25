import Foundation

// サーバーへ送る所（2026-12-25 に作り直し）
// ・返事が来ない時は、つなぎ直してもう1本送り、先に来た方を使う（前は60秒待つだけだった）
// ・失敗した時は1回だけ自動で送り直す
// ・通信にかかった時間とサーバーの時間を分けて記録に残す

struct Reply {
    var json: [String: Any]?
    var status = 0        // 0 = つながらなかった
    var timing = ""       // 記録に書く内訳
    /// 中身のある返事か（ok:true で text が空でない）
    var text: String? {
        guard status == 200, (json?["ok"] as? Bool) == true,
              let t = (json?["text"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { return nil }
        return t
    }
    /// サーバーには届いたが、声を聞き取れなかった
    var notHeard: Bool { status == 502 || (status == 200 && text == nil) }
    /// 送り直しても同じになる（合言葉が違う・大きすぎる）
    var hopeless: Bool { [400, 401, 403, 413].contains(status) }
}

/// 1回の通信の時間の内訳を受け取る
final class Metrics: NSObject, URLSessionTaskDelegate {
    var m: URLSessionTaskMetrics?
    func urlSession(_ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) { m = metrics }
}

enum Sender {
    private enum Event { case reply(Reply), slow, giveUp }

    /// - resendAfter: この秒数たっても返事が無ければ、もう1本送る
    /// - limit: 全部であきらめるまでの秒数
    static func call(_ path: String, _ body: [String: Any], name: String, resendAfter: Double, limit: Double) async -> Reply {
        guard let data = try? JSONSerialization.data(withJSONObject: body) else { return Reply() }
        let t0 = Date()
        let left = { max(1, limit - Date().timeIntervalSince(t0)) }
        return await withTaskGroup(of: Event.self) { g in
            g.addTask { .reply(await one(path, data, fresh: false, limit: limit)) }
            g.addTask { try? await Task.sleep(nanoseconds: UInt64(resendAfter * 1e9)); return .slow }
            g.addTask { try? await Task.sleep(nanoseconds: UInt64(limit * 1e9)); return .giveUp }
            var sent = 1, back = 0
            var last = Reply()
            for await ev in g {
                switch ev {
                case .giveUp:
                    zlog("\(name)：\(Int(limit))秒たっても返事が無いので、あきらめる")
                    g.cancelAll()
                    return last
                case .slow:
                    guard sent == 1 else { continue }
                    sent = 2
                    zlog("\(name)：\(Int(resendAfter))秒たっても返事が無いので、つなぎ直してもう1本送る")
                    g.addTask { .reply(await one(path, data, fresh: true, limit: left())) }
                case .reply(let r):
                    if r.text != nil {
                        zlog("\(name)の内訳 \(r.timing)\(sent == 2 ? "・送り直しあり" : "")")
                        g.cancelAll()
                        return r
                    }
                    back += 1
                    // 「聞き取れなかった」は、あとから来た通信の失敗で上書きしない
                    if !(last.notHeard && r.status == 0) { last = r }
                    zlog(r.status == 0 ? "通信失敗 \(path) \(r.timing)"
                         : "サーバーが断った \(path) status=\(r.status)（401なら合言葉が合っていない・502なら聞き取れなかった）")
                    if r.hopeless { g.cancelAll(); return r }
                    if sent == 1 {
                        sent = 2
                        zlog("\(name)：自動で1回送り直す")
                        g.addTask {
                            try? await Task.sleep(nanoseconds: 1_000_000_000)
                            return .reply(await one(path, data, fresh: true, limit: left()))
                        }
                    } else if back == sent {
                        g.cancelAll()
                        return last
                    }
                }
            }
            return last
        }
    }

    /// 1本送る。fresh なら、止まっているかもしれないつながりを使い回さず、新しくつなぐ
    private static func one(_ path: String, _ data: Data, fresh: Bool, limit: Double) async -> Reply {
        guard let u = URL(string: API + path) else { return Reply() }
        let conf = URLSessionConfiguration.ephemeral
        conf.timeoutIntervalForRequest = limit
        conf.timeoutIntervalForResource = limit
        conf.waitsForConnectivity = false
        let session = fresh ? URLSession(configuration: conf) : shared
        defer { if fresh { session.finishTasksAndInvalidate() } }
        var req = URLRequest(url: u)
        req.httpMethod = "POST"
        req.timeoutInterval = limit
        req.setValue("application/json", forHTTPHeaderField: "content-type")
        // workers.dev は一部のUAを弾くのでブラウザ相当のUAを名乗る
        req.setValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ZukiVoice/1.0", forHTTPHeaderField: "User-Agent")
        if let k = appKey() { req.setValue(k, forHTTPHeaderField: "x-app-key") }
        req.httpBody = data
        let t0 = Date()
        let watch = Metrics()
        var r = Reply()
        do {
            let (d, resp) = try await session.data(for: req, delegate: watch)
            let http = resp as? HTTPURLResponse
            r.status = http?.statusCode ?? 0
            r.json = try? JSONSerialization.jsonObject(with: d) as? [String: Any]
            r.timing = split(Date().timeIntervalSince(t0), http, watch.m)
        } catch {
            r.timing = "\(sec(Date().timeIntervalSince(t0)))秒 \((error as NSError).domain) \((error as NSError).code)"
        }
        return r
    }

    private static let shared: URLSession = {
        let c = URLSessionConfiguration.default
        c.waitsForConnectivity = false
        c.urlCache = nil
        return URLSession(configuration: c)
    }()

    private static func sec(_ v: Double) -> String { String(format: "%.1f", max(0, v)) }

    /// 全部の時間を、サーバーの時間（サーバーが x-zv-ms で知らせた分）と、それ以外＝通信に分ける。
    /// サーバーが知らせない時は、つなぐ・送る・返事待ち（サーバーの時間も入る）・受け取る に分けて書く
    private static func split(_ all: Double, _ http: HTTPURLResponse?, _ m: URLSessionTaskMetrics?) -> String {
        if let v = http?.value(forHTTPHeaderField: "x-zv-ms"), let ms = Double(v) {
            return "全部\(sec(all))秒＝通信\(sec(all - ms / 1000))秒＋サーバー\(sec(ms / 1000))秒"
        }
        guard let t = m?.transactionMetrics.last else { return "全部\(sec(all))秒" }
        let gap = { (a: Date?, b: Date?) -> Double in a.flatMap { x in b.map { $0.timeIntervalSince(x) } } ?? 0 }
        return "全部\(sec(all))秒＝つなぐ\(sec(gap(t.domainLookupStartDate ?? t.connectStartDate, t.connectEndDate)))・送る\(sec(gap(t.requestStartDate, t.requestEndDate)))"
            + "・返事待ち\(sec(gap(t.requestEndDate, t.responseStartDate)))（サーバーの時間を含む）・受け取る\(sec(gap(t.responseStartDate, t.responseEndDate)))"
    }
}
