import Foundation

// 録音の置き場（2026-12-25）。話した分を失わないため、入力できるまで録音を消さない
// ・recording/ … 録音中・送っている途中の物。入力できたら消す
// ・unsent/   … 送れなかった物。メニューから送り直せる。新しい方から 20 件まで

struct Unsent {
    let url: URL
    let title: String // 例「12/25 15:32（50秒）」
}

enum Store {
    static let keep = 20
    static let recording = supportDir.appendingPathComponent("recording")
    static let unsent = supportDir.appendingPathComponent("unsent")

    static func newRecordingURL() -> URL {
        try? FileManager.default.createDirectory(at: recording, withIntermediateDirectories: true)
        let f = DateFormatter(); f.locale = Locale(identifier: "en_US_POSIX"); f.dateFormat = "yyyyMMdd-HHmmss"
        return recording.appendingPathComponent("\(f.string(from: Date()))-\(UUID().uuidString.prefix(4)).wav")
    }

    static func bytes(_ url: URL) -> Int { ((try? FileManager.default.attributesOfItem(atPath: url.path))?[.size] as? Int) ?? 0 }
    static func seconds(_ url: URL) -> Int { bytes(url) / 32000 }

    /// 送れなかった録音を残す。wav を渡す。残せたら true
    @discardableResult
    static func save(_ wav: URL) -> Bool {
        let fm = FileManager.default
        let secs = seconds(wav)
        do {
            try fm.createDirectory(at: unsent, withIntermediateDirectories: true)
            let base = wav.deletingPathExtension().lastPathComponent.prefix(15) // 日付と時刻
            var to = unsent.appendingPathComponent("\(base)_\(secs)s.wav")
            var n = 2
            while fm.fileExists(atPath: to.path) { to = unsent.appendingPathComponent("\(base)-\(n)_\(secs)s.wav"); n += 1 }
            try fm.moveItem(at: wav, to: to)
            zlog("録音を残した \(to.lastPathComponent)（メニューの波の印から送り直せる）")
        } catch {
            zlog("録音を残せなかった: \(error.localizedDescription)") // 元の場所（recording/）には残っている
            return false
        }
        for old in files().dropFirst(keep) { try? fm.removeItem(at: old) }
        return true
    }

    private static func files() -> [URL] {
        ((try? FileManager.default.contentsOfDirectory(at: unsent, includingPropertiesForKeys: nil)) ?? [])
            .filter { $0.pathExtension == "wav" }.sorted { $0.lastPathComponent > $1.lastPathComponent }
    }

    /// 新しい順
    static func list() -> [Unsent] {
        files().map { u in
            let n = Array(u.deletingPathExtension().lastPathComponent)
            guard n.count >= 15 else { return Unsent(url: u, title: String(n)) }
            let s = { (a: Int, b: Int) in String(n[a..<b]) }
            return Unsent(url: u, title: "\(Int(s(4, 6)) ?? 0)/\(Int(s(6, 8)) ?? 0) \(s(9, 11)):\(s(11, 13))（\(seconds(u))秒）")
        }
    }

    /// 起動した時：前に途中で止まった録音（固まった・電源が落ちた等）が残っていれば、送れなかった物に移す
    static func rescue() {
        let left = ((try? FileManager.default.contentsOfDirectory(at: recording, includingPropertiesForKeys: nil)) ?? [])
        for u in left {
            guard u.pathExtension == "wav", bytes(u) > 8000 else { // 約0.25秒未満は中身なし
                 try? FileManager.default.removeItem(at: u); continue }
            fixHeader(u)
            save(u)
        }
    }

    /// 閉じずに終わった WAV は、先頭に書く「長さ」が 0 のままなので、実際の長さに直す
    /// 直せなくても原本は残し、起動は続ける
    static func fixHeader(_ url: URL) {
        do {
            let h = try FileHandle(forUpdating: url)
            defer { try? h.close() }
            let size = Int(try h.seekToEnd())
            try h.seek(toOffset: 0)
            let head = [UInt8](try h.read(upToCount: min(size, 8192)) ?? Data())
            guard head.count > 12, Array(head[0..<4]) == Array("RIFF".utf8) else { return }
            func put(_ v: Int, at: Int) throws {
                try h.seek(toOffset: UInt64(at))
                try h.write(contentsOf: withUnsafeBytes(of: UInt32(truncatingIfNeeded: v).littleEndian) { Data($0) })
            }
            var o = 12
            while o + 8 <= head.count {
                let len = Int(head[o + 4]) | Int(head[o + 5]) << 8 | Int(head[o + 6]) << 16 | Int(head[o + 7]) << 24
                if Array(head[o..<(o + 4)]) == Array("data".utf8) {
                    if len != size - o - 8 { try put(size - o - 8, at: o + 4); try put(size - 8, at: 4) }
                    return
                }
                o += 8 + len + (len & 1)
            }
        } catch { zlog("途中で止まった録音の長さを直せなかった: \(error.localizedDescription)") }
    }
}
