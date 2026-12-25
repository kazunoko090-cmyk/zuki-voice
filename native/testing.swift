#if TESTING
import AppKit
import AVFoundation

// 試し用だけの差し替え（tools/test-native.sh）。本物のアプリには入らない。
// 送り先は手元の偽サーバー、置き場所は ~/Library/Caches/ZVTest、貼り付けはファイルへ書くだけ、
// マイクは使わず、用意した音声を録音のふりで書く。

let testRoot = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Caches/ZVTest")
let API = "http://127.0.0.1:8791"
let toggleNote = "com.kazunoko090.zukivoice.test.toggle"
let supportDir = testRoot.appendingPathComponent("support")
let logURL = testRoot.appendingPathComponent("test.log")
let board = NSPasteboard(name: NSPasteboard.Name("ZVTest"))
func micStatus() -> AVAuthorizationStatus { .authorized }
func canPaste() -> Bool { true }
func testPaste() {
    let t = board.string(forType: .string) ?? ""
    try? t.write(to: testRoot.appendingPathComponent("pasted.txt"), atomically: true, encoding: .utf8)
}

/// name の数字ファイルが 1 以上なら 1 減らして true（固まりを何回起こすか）
func takeOne(_ name: String) -> Bool {
    let f = testRoot.appendingPathComponent(name)
    guard let n = (try? String(contentsOf: f, encoding: .utf8)).flatMap({ Int($0.trimmingCharacters(in: .whitespacesAndNewlines)) }), n > 0 else { return false }
    try? String(n - 1).write(to: f, atomically: true, encoding: .utf8)
    return true
}

final class Recorder {
    private(set) var url: URL
    var onLevel: ((Float) -> Void)?
    var peak: Float = 0
    private var file: AVAudioFile?
    private var timer: DispatchSourceTimer?

    init() { url = Store.newRecordingURL() }

    func start() throws {
        if takeOne("hang") { while true {} } // 本物と同じく、空回りして返ってこない
        let src = try AVAudioFile(forReading: testRoot.appendingPathComponent("voice.wav"))
        let f = try AVAudioFile(forWriting: url, settings: src.fileFormat.settings, commonFormat: .pcmFormatFloat32, interleaved: false)
        file = f
        let silent = FileManager.default.fileExists(atPath: testRoot.appendingPathComponent("silent").path)
        let t = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "fake.mic"))
        t.schedule(deadline: .now(), repeating: 0.02)
        t.setEventHandler { [weak self] in
            guard let self = self, let b = AVAudioPCMBuffer(pcmFormat: src.processingFormat, frameCapacity: 3200) else { return }
            try? src.read(into: b)
            if b.frameLength > 0 { try? self.file?.write(from: b) }
            self.peak = silent ? 0.01 : 0.6
            DispatchQueue.main.async { self.onLevel?(Float.random(in: 0.1...0.8)) }
        }
        t.resume()
        timer = t
    }

    func stop() {
        if takeOne("hangstop") { while true {} }
        timer?.cancel(); timer = nil
        Thread.sleep(forTimeInterval: 0.05)
        file = nil
    }

    func discard() { stop(); try? FileManager.default.removeItem(at: url) }
}
#endif
