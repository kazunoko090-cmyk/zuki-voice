// Zuki Voice — macOS ネイティブのピル（fn で録音 → もう一度 fn で確定 → 元の場所に貼り付け）
//
// ・Karabiner の fn 単体タップが Darwin 通知 "com.kazunoko090.zukivoice.toggle" を送ってくる
// ・ピルは右下に浮かぶ小さなパネル。前のアプリからフォーカスを奪わない（だから貼り付け先がずれない）
// ・録音は Mac 内蔵マイクを直接指定（連係カメラの iPhone マイクを拾わない）
// ・文字起こし／整形はサーバー（Cloudflare Worker）の /api/transcribe と /api/polish を使う
// ・個人辞書は ~/Library/Application Support/ZukiVoice/dict.json（無ければ初期語彙で作る）

import AppKit
import AVFoundation
import CoreAudio
import AudioToolbox
import ServiceManagement

#if !TESTING // 試し用（tools/test-native.sh）では、送り先・置き場所・貼り付けを testing.swift の物に替える
let API = "https://zuki-voice.kazunoko090.workers.dev"
let toggleNote = "com.kazunoko090.zukivoice.toggle"
let supportDir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    .appendingPathComponent("ZukiVoice")
let logURL = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/ZukiVoice.log")
let board = NSPasteboard.general
func micStatus() -> AVAuthorizationStatus { AVCaptureDevice.authorizationStatus(for: .audio) }
func canPaste() -> Bool { AXIsProcessTrusted() }
#endif
let maxRecordSeconds: TimeInterval = 300
/// 録音の準備・片付けがこの秒数で終わらなければ、固まったと見て起動し直す（ふだんは1秒以内）
let stuckSeconds: TimeInterval = 3

// 動作の記録（~/Library/Logs/ZukiVoice.log）。うまく動かないときの手がかり用
// 誤変換を直すときに「何と聞き取られたか」を見たいので直近は残すが、
// 話した内容が溜まり続けないよう、64KB を超えたら新しい方の 300 行だけにする
let logMaxBytes = 64 * 1024
let logKeepLines = 300

func trimLog() {
    guard let attrs = try? FileManager.default.attributesOfItem(atPath: logURL.path),
          let size = attrs[.size] as? Int, size > logMaxBytes,
          let text = try? String(contentsOf: logURL, encoding: .utf8) else { return }
    let kept = text.split(separator: "\n", omittingEmptySubsequences: true).suffix(logKeepLines).joined(separator: "\n") + "\n"
    try? kept.write(to: logURL, atomically: true, encoding: .utf8)
}

private let logLock = NSLock()
func zlog(_ msg: String) {
    logLock.lock(); defer { logLock.unlock() } // 録音の準備や送信は別の流れから書くため
    let f = DateFormatter(); f.dateFormat = "yyyy-MM-dd HH:mm:ss"
    let line = "\(f.string(from: Date()))  \(msg)\n"
    if let h = try? FileHandle(forWritingTo: logURL) { h.seekToEndOfFile(); h.write(line.data(using: .utf8)!); try? h.close() }
    else { try? line.data(using: .utf8)!.write(to: logURL) }
    trimLog()
}

// サーバーの合言葉。~/Library/Application Support/ZukiVoice/key に1行で置く（無ければ送らない）
func appKey() -> String? {
    guard let s = try? String(contentsOf: supportDir.appendingPathComponent("key"), encoding: .utf8) else { return nil }
    let k = s.trimmingCharacters(in: .whitespacesAndNewlines)
    return k.isEmpty ? nil : k
}

// MARK: - 個人辞書

let seedDict: [[String: String]] = [
    ["r": "Zuki Voice", "w": "ずきぼいす"], ["r": "JOOM", "w": "じゅーむ"], ["r": "Shopee", "w": "しょっぴー"],
    ["r": "eBay", "w": "いーべい"], ["r": "クーパン", "w": "Coupang"], ["r": "チャットワーク"], ["r": "クラウドワークス"],
    ["r": "Cloudflare", "w": "クラウドフレア"], ["r": "駿河屋"], ["r": "オークファン"], ["r": "一番くじ"], ["r": "遊戯王"], ["r": "ポケカ"],
    ["r": "Wise", "w": "ワイズ、YS"], ["r": "絵", "w": "A", "ctx": "を追加|を1枚|を一枚|を2枚|を二枚|を何枚|を入れ|を差し替|の差し替|を描|を貼|を変え|をもう少し|をもっと|を作って|を消して"],
    ["r": "上記", "w": "蒸気", "ctx": "の件|の内容|の通り|のとおり|適用|で問題|でお願い|を参照|に記載|記載|をご確認|を確認"],
    ["r": "サンキューカード"], ["r": "サンキュー", "w": "探究、探求", "ctx": "カード"],
    ["r": "備考", "w": "美行、びこう"],
    ["r": "クロムイン", "w": "ChromeWin、Chrome Win、ChromeIn、Chrome In、クロームイン"],
    ["r": "HIROGETE", "w": "広げて、ひろげて、Hirogete", "ctx": "に|の|で|と|が|を|へ|は"],
    ["r": "住所", "w": "重症、じゅうしょ"],
    ["r": "ペイオニア", "w": "ピヨニア、ピオニア、ペイヨニア、Payonia、Payoneer"],
    ["r": "Catawiki", "w": "片駅、カタウィキ、かたうぃき、カタエキ、catawiki"],
    ["r": "ASIN", "w": "親指、アシン、エーシン", "ctx": "0|1|2|3|4|5|6|7|8|9|０|１|２|３|４|５|６|７|８|９|一覧|コード|番号|で検索|を調べ|を取得|を貼|を登録|を抜き出|ごと|で照合"],
]

func loadDict() -> [[String: String]] {
    let url = supportDir.appendingPathComponent("dict.json")
    if let d = try? Data(contentsOf: url),
       let arr = try? JSONSerialization.jsonObject(with: d) as? [[String: String]] {
        return arr
    }
    try? FileManager.default.createDirectory(at: supportDir, withIntermediateDirectories: true)
    if let d = try? JSONSerialization.data(withJSONObject: seedDict, options: [.prettyPrinted, .withoutEscapingSlashes]) {
        try? d.write(to: url)
    }
    return seedDict
}

// MARK: - 内蔵マイクを探す

func builtInInputDevice() -> AudioDeviceID? {
    var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices,
                                          mScope: kAudioObjectPropertyScopeGlobal,
                                          mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr else { return nil }
    var ids = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &ids) == noErr else { return nil }
    for id in ids {
        var sAddr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreams,
                                               mScope: kAudioDevicePropertyScopeInput,
                                               mElement: kAudioObjectPropertyElementMain)
        var sSize: UInt32 = 0
        AudioObjectGetPropertyDataSize(id, &sAddr, 0, nil, &sSize)
        if sSize == 0 { continue }
        var tAddr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyTransportType,
                                               mScope: kAudioObjectPropertyScopeGlobal,
                                               mElement: kAudioObjectPropertyElementMain)
        var t: UInt32 = 0
        var tSize = UInt32(MemoryLayout<UInt32>.size)
        if AudioObjectGetPropertyData(id, &tAddr, 0, nil, &tSize, &t) == noErr, t == kAudioDeviceTransportTypeBuiltIn {
            return id
        }
    }
    return nil
}

// MARK: - 録音（16kHz モノラル WAV に変換しながら書く）

enum RecError: Error { case noInput }

#if !TESTING
final class Recorder {
    private let engine = AVAudioEngine()
    private var file: AVAudioFile?
    private var converter: AVAudioConverter?
    private let fileLock = NSLock() // 止める時に、書いている途中の最後のひとかけらを待つため
    private(set) var url: URL
    var onLevel: ((Float) -> Void)?
    var peak: Float = 0

    init() { url = Store.newRecordingURL() }

    func start() throws {
        let input = engine.inputNode
        if let dev = builtInInputDevice(), let au = input.audioUnit {
            var d = dev
            AudioUnitSetProperty(au, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0,
                                 &d, UInt32(MemoryLayout<AudioDeviceID>.size))
        }
        let inFmt = input.inputFormat(forBus: 0)
        zlog("入力: device=\(builtInInputDevice().map { String($0) } ?? "既定") format=\(inFmt)")
        guard inFmt.channelCount > 0, inFmt.sampleRate > 0 else { throw RecError.noInput }

        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 16000, AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false,
        ]
        let f = try AVAudioFile(forWriting: url, settings: settings, commonFormat: .pcmFormatFloat32, interleaved: false)
        file = f
        let outFmt = f.processingFormat
        converter = AVAudioConverter(from: inFmt, to: outFmt)

        input.installTap(onBus: 0, bufferSize: 2048, format: inFmt) { [weak self] buf, _ in
            self?.handle(buf, outFmt: outFmt)
        }
        engine.prepare()
        try engine.start()
    }

    private func handle(_ buf: AVAudioPCMBuffer, outFmt: AVAudioFormat) {
        if let ch = buf.floatChannelData?[0] {
            let n = Int(buf.frameLength)
            var sum: Float = 0
            for i in 0..<n { sum += ch[i] * ch[i] }
            let level = min(1, sqrt(sum / Float(max(n, 1))) * 14)
            if level > peak { peak = level }
            DispatchQueue.main.async { self.onLevel?(level) }
        }
        fileLock.lock(); defer { fileLock.unlock() }
        guard let conv = converter, let file = file else { return }
        let cap = AVAudioFrameCount(Double(buf.frameLength) * outFmt.sampleRate / buf.format.sampleRate) + 64
        guard let out = AVAudioPCMBuffer(pcmFormat: outFmt, frameCapacity: cap) else { return }
        var fed = false
        var err: NSError?
        conv.convert(to: out, error: &err) { _, status in
            if fed { status.pointee = .noDataNow; return nil }
            fed = true
            status.pointee = .haveData
            return buf
        }
        if out.frameLength > 0 { try? file.write(from: out) }
    }

    func stop() {
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        fileLock.lock(); defer { fileLock.unlock() }
        file = nil // ここでWAVが閉じられる
        converter = nil
    }

    func discard() {
        stop()
        try? FileManager.default.removeItem(at: url)
    }
}
#endif

// MARK: - ピルの部品

final class PillPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

final class WaveView: NSView {
    private var levels = [Float](repeating: 0, count: 14)
    func push(_ l: Float) { levels.removeFirst(); levels.append(l); needsDisplay = true }
    func reset() { levels = levels.map { _ in 0 }; needsDisplay = true }
    override func draw(_ dirtyRect: NSRect) {
        NSColor.white.setFill()
        let n = levels.count
        let bw = bounds.width / CGFloat(n)
        for i in 0..<n {
            let h = max(2.5, CGFloat(levels[i]) * bounds.height)
            let r = NSRect(x: CGFloat(i) * bw + bw * 0.3, y: (bounds.height - h) / 2, width: bw * 0.4, height: h)
            NSBezierPath(roundedRect: r, xRadius: bw * 0.2, yRadius: bw * 0.2).fill()
        }
    }
}

final class CircleButton: NSView {
    enum Kind { case cancel, ok }
    let kind: Kind
    var action: (() -> Void)?
    var enabled = true { didSet { alphaValue = enabled ? 1 : 0.4 } }

    init(frame: NSRect, kind: Kind) { self.kind = kind; super.init(frame: frame) }
    required init?(coder: NSCoder) { fatalError() }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) { if enabled { action?() } }

    override func draw(_ dirtyRect: NSRect) {
        let bg: NSColor = kind == .ok ? .white : NSColor(white: 0.23, alpha: 1)
        let fg: NSColor = kind == .ok ? .black : .white
        bg.setFill()
        NSBezierPath(ovalIn: bounds).fill()
        let p = NSBezierPath()
        let s = bounds.width
        p.lineWidth = s * 0.1
        p.lineCapStyle = .round
        p.lineJoinStyle = .round
        if kind == .cancel {
            p.move(to: NSPoint(x: s * 0.35, y: s * 0.35)); p.line(to: NSPoint(x: s * 0.65, y: s * 0.65))
            p.move(to: NSPoint(x: s * 0.65, y: s * 0.35)); p.line(to: NSPoint(x: s * 0.35, y: s * 0.65))
        } else {
            p.move(to: NSPoint(x: s * 0.3, y: s * 0.5))
            p.line(to: NSPoint(x: s * 0.44, y: s * 0.36))
            p.line(to: NSPoint(x: s * 0.7, y: s * 0.64))
        }
        fg.setStroke()
        p.stroke()
    }
}

// MARK: - アプリ本体

final class AppDelegate: NSObject, NSApplicationDelegate {
    enum State { case idle, preparing, recording, busy }

    let W: CGFloat = 136, H: CGFloat = 32
    var panel: PillPanel!
    var wave: WaveView!
    var label: NSTextField!
    var spinner: NSProgressIndicator!
    var okBtn: CircleButton!
    var xBtn: CircleButton!

    var state: State = .idle {
        didSet { // 使っている間は、Mac の省エネ（App Nap）で3秒・5秒の見張りが遅れないようにする
            if state == .idle { if let a = activity { ProcessInfo.processInfo.endActivity(a); activity = nil } }
            else if activity == nil { activity = ProcessInfo.processInfo.beginActivity(options: .userInitiatedAllowingIdleSystemSleep, reason: "録音と入力") }
        }
    }
    var activity: NSObjectProtocol?
    var recorder: Recorder?
    var autoStop: Timer?
    // 録音の準備と片付けは、アプリの中心の流れ（画面・fn の合図）から外した所でやる。
    // Mac の音の仕組みがたまに返事をしなくなり（11/16〜12/25 に12回）、中心でやると fn ごと固まるため
    var recQueue = DispatchQueue(label: "zukivoice.recorder", qos: .userInitiated)
    var attempt = 0          // 何回目の準備か（前の準備の遅れた返事を捨てるため）
    var finishWhenReady = false
    var cancelWhenReady = false
    var tries = 0            // 固まって起動し直した回数
    var statusItem: NSStatusItem?

    func applicationDidFinishLaunching(_ n: Notification) {
        trimLog()
        buildPanel()
        _ = loadDict()
        Store.rescue()
        refreshMenu()
        registerToggle()
        let args = CommandLine.arguments
        if let i = args.firstIndex(of: "--tries"), i + 1 < args.count { tries = Int(args[i + 1]) ?? 0 }
        #if !TESTING
        // 貼り付け（⌘V を送る）にはアクセシビリティ許可が要る。未許可なら一度だけ案内が出る
        let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        _ = AXIsProcessTrustedWithOptions(opts)
        if #available(macOS 13.0, *) { try? SMAppService.mainApp.register() } // ログイン時に自動起動
        #endif
        if args.contains("--toggle") { toggle() }
        if args.contains("--again") { showError("もう一度fn") }
    }

    // fn（Karabiner）からの合図を受け取る
    func registerToggle() {
        let center = CFNotificationCenterGetDarwinNotifyCenter()
        CFNotificationCenterAddObserver(center, Unmanaged.passUnretained(self).toOpaque(), { _, observer, _, _, _ in
            guard let observer = observer else { return }
            let me = Unmanaged<AppDelegate>.fromOpaque(observer).takeUnretainedValue()
            DispatchQueue.main.async { me.toggle() }
        }, toggleNote as CFString, nil, .deliverImmediately)
        #if TESTING // メニューの1つ目の「送り直す」を押したことにする
        CFNotificationCenterAddObserver(center, Unmanaged.passUnretained(self).toOpaque(), { _, o, _, _, _ in
            guard let o = o else { return }
            let me = Unmanaged<AppDelegate>.fromOpaque(o).takeUnretainedValue()
            DispatchQueue.main.async { me.statusItem?.menu?.items.first { $0.submenu != nil }?.submenu?.performActionForItem(at: 0) }
        }, "com.kazunoko090.zukivoice.test.resend" as CFString, nil, .deliverImmediately)
        #endif
    }

    func buildPanel() {
        panel = PillPanel(contentRect: NSRect(x: 0, y: 0, width: W, height: H),
                          styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.level = .statusBar
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.hidesOnDeactivate = false
        panel.isFloatingPanel = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]

        let bg = NSView(frame: NSRect(x: 0, y: 0, width: W, height: H))
        bg.wantsLayer = true
        bg.layer?.backgroundColor = NSColor.black.cgColor
        bg.layer?.cornerRadius = H / 2
        bg.layer?.borderWidth = 0.5
        bg.layer?.borderColor = NSColor(white: 1, alpha: 0.2).cgColor
        panel.contentView = bg

        let b: CGFloat = 24, pad: CGFloat = 4
        xBtn = CircleButton(frame: NSRect(x: pad, y: pad, width: b, height: b), kind: .cancel)
        xBtn.action = { [weak self] in self?.cancel() }
        okBtn = CircleButton(frame: NSRect(x: W - pad - b, y: pad, width: b, height: b), kind: .ok)
        okBtn.action = { [weak self] in self?.finish() }

        let midX = pad + b + 6, midW = W - 2 * (pad + b + 6)
        wave = WaveView(frame: NSRect(x: midX, y: (H - 14) / 2, width: midW, height: 14))

        label = NSTextField(labelWithString: "")
        label.font = .systemFont(ofSize: 10.5, weight: .medium)
        label.textColor = NSColor(white: 0.7, alpha: 1)
        label.alignment = .center
        label.frame = NSRect(x: midX - 4, y: (H - 14) / 2 - 1, width: midW + 8, height: 14)

        spinner = NSProgressIndicator(frame: NSRect(x: (W - 14) / 2, y: (H - 14) / 2, width: 14, height: 14))
        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.appearance = NSAppearance(named: .darkAqua)
        spinner.isDisplayedWhenStopped = false

        [xBtn, okBtn, wave, label, spinner].forEach { bg.addSubview($0!) }
    }

    func showPanel() {
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first { NSMouseInRect(mouse, $0.frame, false) } ?? NSScreen.main
        if let vf = screen?.visibleFrame {
            panel.setFrameOrigin(NSPoint(x: vf.maxX - W - 18, y: vf.minY + 18))
        }
        #if !TESTING // 試し用は画面に出さない（2026-12-25 試しのピルが出て、ずくに「バグってる」と見えたため）
        panel.alphaValue = 1
        panel.orderFrontRegardless()
        #endif
    }

    func hidePanel(after delay: TimeInterval = 0) {
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self = self, self.state == .idle else { return }
            self.panel.orderOut(nil)
        }
    }

    func say(_ text: String) {
        wave.isHidden = true
        spinner.stopAnimation(nil)
        label.stringValue = text
        label.isHidden = false
    }

    // MARK: 操作

    func toggle() {
        zlog("合図を受信 state=\(state)")
        switch state {
        case .idle: startRecording()
        case .preparing: finishWhenReady = true // 準備が終わったら、すぐ止める
        case .recording: finish()
        case .busy: break
        }
    }

    func startRecording() {
        zlog("マイク許可=\(micStatus().rawValue)（0未確認 1制限 2拒否 3許可）")
        switch micStatus() {
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .audio) { ok in
                DispatchQueue.main.async { if ok { self.startRecording() } }
            }
            return
        case .denied, .restricted:
            showError("マイク不可")
            return
        default: break
        }

        state = .preparing
        attempt += 1
        finishWhenReady = false; cancelWhenReady = false
        let me = attempt
        recQueue.async {
            let rec = Recorder()
            rec.onLevel = { [weak self] l in self?.wave.push(l) }
            var failed: Error?
            do { try rec.start() } catch { failed = error }
            DispatchQueue.main.async { self.prepared(me, rec, failed) }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) {
            guard self.state == .preparing, self.attempt == me, !self.cancelWhenReady else { return }
            self.okBtn.enabled = false; self.xBtn.enabled = true
            self.showPanel(); self.say("準備中")
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + stuckSeconds) {
            guard self.state == .preparing, self.attempt == me else { return }
            // 1回目は、起動し直してそのまま録音を始める。2回続いたら、始めずに知らせる
            let goOn = self.tries < 1 && !self.cancelWhenReady && !self.finishWhenReady
            zlog("録音の準備が\(Int(stuckSeconds))秒で終わらないので、自分で起動し直す（\(self.tries + 1)回目\(goOn ? "・そのまま録音を始める" : "")）")
            self.relaunch(goOn ? ["--toggle", "--tries", String(self.tries + 1)] : self.cancelWhenReady ? [] : ["--again"])
        }
    }

    /// 録音の準備が終わった（main で呼ぶ）
    func prepared(_ me: Int, _ rec: Recorder, _ failed: Error?) {
        guard state == .preparing, attempt == me else { return }
        tries = 0
        if let e = failed {
            zlog("録音開始に失敗: \(e)")
            try? FileManager.default.removeItem(at: rec.url)
            showError("マイク不可")
            return
        }
        zlog("録音開始")
        recorder = rec
        state = .recording
        if cancelWhenReady { cancel(); return }
        wave.reset(); wave.isHidden = false
        label.isHidden = true
        spinner.stopAnimation(nil)
        okBtn.enabled = true; xBtn.enabled = true
        showPanel()
        autoStop = Timer.scheduledTimer(withTimeInterval: maxRecordSeconds, repeats: false) { [weak self] _ in self?.finish() }
        if finishWhenReady { finish() }
    }

    /// 自分を終わらせて、もう一度起動する。固まった流れが残っていると普通には終われないので、すぐに抜ける
    func relaunch(_ args: [String]) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/sh")
        // 前の自分が消えるのを待ってから開く。開けなければ少し待って開き直す（見張り役が先に開いていれば何もしない）
        p.arguments = ["-c", """
            app="$1"; exe="$2"; old="$3"; shift 3
            while kill -0 "$old" 2>/dev/null; do sleep 0.05; done
            for i in 1 2 3 4 5 6; do
              /usr/bin/open -g "$app" --args "$@"
              sleep 0.5
              /usr/bin/pgrep -f "$exe" >/dev/null && exit 0
            done
            """, "sh", Bundle.main.bundlePath, Bundle.main.executablePath ?? "", String(getpid())] + args
        do { try p.run() } catch { zlog("起動し直せなかった: \(error)（見張り役が起動する）") }
        _exit(0)
    }

    func cancel() {
        if state == .preparing { cancelWhenReady = true; panel.orderOut(nil); return }
        guard state == .recording, let rec = recorder else { return }
        autoStop?.invalidate()
        recorder = nil
        recQueue.async { rec.discard() }
        state = .idle
        hidePanel()
    }

    func finish() {
        guard state == .recording, let rec = recorder else { return }
        autoStop?.invalidate()
        recorder = nil
        state = .busy
        showBusy()
        var stopped = false
        recQueue.async {
            rec.stop()
            DispatchQueue.main.async {
                stopped = true
                zlog("録音停止 最大音量=\(String(format: "%.2f", rec.peak))（0.05未満なら無音）")
                self.send(rec.url, silent: rec.peak < 0.05, retry: false)
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + stuckSeconds) {
            guard !stopped else { return }
            // 録音のファイルは残っているので、起動した時に「送れなかった録音」に移る
            zlog("録音の片付けが\(Int(stuckSeconds))秒で終わらないので、自分で起動し直す")
            self.relaunch(["--again"])
        }
    }

    func showBusy() {
        okBtn.enabled = false; xBtn.enabled = false
        wave.isHidden = true; label.isHidden = true
        spinner.startAnimation(nil)
    }

    /// 録音を送り、入力まで進める。retry はメニューからの送り直し
    func send(_ url: URL, silent: Bool, retry: Bool) {
        Task {
            let r = await self.process(url)
            await MainActor.run {
                switch r {
                case .text(let t):
                    // 先に入力（またはコピー）して、録音はその後に消す
                    self.deliver(t, copyOnly: retry)
                    try? FileManager.default.removeItem(at: url)
                case .tooShort:
                    try? FileManager.default.removeItem(at: url)
                    self.showError("聞き取れず")
                case .notHeard where silent && !retry:
                    try? FileManager.default.removeItem(at: url) // 無音は残さない
                    self.showError("聞き取れず")
                case .notHeard, .failed:
                    let kept = retry || Store.save(url)
                    self.showError((r.isFailed ? "送れず" : "聞けず") + (kept ? "保存" : ""))
                }
                self.refreshMenu()
            }
        }
    }

    // MARK: 送れなかった録音のメニュー（ある時だけ、画面の上のメニューバーに出る）

    func refreshMenu() {
        let list = Store.list()
        if list.isEmpty {
            if let s = statusItem { NSStatusBar.system.removeStatusItem(s); statusItem = nil }
            return
        }
        let item = statusItem ?? NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusItem = item
        #if TESTING
        item.isVisible = false
        #endif
        item.button?.image = NSImage(systemSymbolName: "waveform.badge.exclamationmark", accessibilityDescription: "送れなかった録音")
            ?? NSImage(systemSymbolName: "waveform", accessibilityDescription: "送れなかった録音")
        item.button?.imagePosition = .imageLeading
        item.button?.title = " \(list.count)"
        let menu = NSMenu()
        menu.addItem(withTitle: "送れなかった録音（送り直すと、文がコピーされます）", action: nil, keyEquivalent: "")
        menu.addItem(.separator())
        for u in list {
            let row = NSMenuItem(title: u.title, action: nil, keyEquivalent: "")
            let sub = NSMenu()
            for (t, a) in [("送り直す", #selector(resend(_:))), ("消す", #selector(forget(_:)))] {
                let m = NSMenuItem(title: t, action: a, keyEquivalent: "")
                m.target = self
                m.representedObject = u.url
                sub.addItem(m)
            }
            row.submenu = sub
            menu.addItem(row)
        }
        item.menu = menu
    }

    @objc func resend(_ m: NSMenuItem) {
        guard state == .idle, let url = m.representedObject as? URL else { return }
        zlog("メニューから送り直す \(url.lastPathComponent)")
        state = .busy
        showPanel(); showBusy()
        send(url, silent: false, retry: true)
    }

    @objc func forget(_ m: NSMenuItem) {
        guard let url = m.representedObject as? URL else { return }
        try? FileManager.default.removeItem(at: url)
        zlog("メニューから消した \(url.lastPathComponent)")
        refreshMenu()
    }

    enum Outcome {
        case text(String), tooShort, notHeard, failed
        var isFailed: Bool { if case .failed = self { return true }; return false }
    }

    func process(_ url: URL) async -> Outcome {
        guard let data = try? Data(contentsOf: url) else { zlog("録音を読めない \(url.lastPathComponent)"); return .failed }
        zlog("録音サイズ \(data.count) bytes（約\(data.count / 32000)秒）")
        guard data.count > 8000 else { return .tooShort } // 約0.25秒未満は無音扱い
        let dict = loadDict()
        // 音量をそろえて AAC に圧縮してから送る（送る量が約1/7になり待ち時間が約半分）。失敗したら WAV のまま
        var upload = data
        if let m4a = compressForUpload(url), let d = try? Data(contentsOf: m4a), d.count > 0 {
            upload = d
            try? FileManager.default.removeItem(at: m4a)
        }
        zlog("送信 \(upload.count / 1024)KB（\(upload.count == data.count ? "WAVのまま" : "圧縮")）")
        let t0 = Date()
        // 短い録音は5秒、長い録音は10秒たっても返事が無ければ、もう1本送る。全部で45秒であきらめて録音を残す
        let t = await Sender.call("/api/transcribe", ["audio": upload.base64EncodedString(), "dict": dict], name: "文字起こし",
                                  resendAfter: data.count / 32000 < 30 ? 5 : 10, limit: 45)
        guard let raw = t.text else { zlog("文字起こし失敗"); return t.notHeard ? .notHeard : .failed }
        zlog("文字起こし（\(String(format: "%.1f", Date().timeIntervalSince(t0)))秒）: \(raw.prefix(40))")
        let p = await Sender.call("/api/polish", ["text": raw, "style": "clean", "dict": dict], name: "整え",
                                  resendAfter: min(10, 5 + Double(raw.count) / 100), limit: 25)
        if let out = p.text { return .text(out) }
        zlog("整えられなかったので、聞き取ったままの文を入れる")
        return .text(raw)
    }

    func deliver(_ text: String, copyOnly: Bool) {
        state = .idle
        zlog("完成 \(text.count)文字 / 貼り付け許可=\(canPaste())\(copyOnly ? "（送り直し・コピーだけ）" : "")")
        let pb = board
        if copyOnly { // メニューからの送り直しは、どこに入れるか分からないので、コピーして知らせる
            pb.clearContents()
            pb.setString(text, forType: .string)
            say("コピー済み ⌘V")
            hidePanel(after: 2.5)
            return
        }
        let saved = snapshotPasteboard(pb)
        pb.clearContents()
        pb.setString(text, forType: .string)
        if canPaste() {
            pasteCmdV()
            say("✓")
            hidePanel(after: 0.5)
            // 貼り付け先が読み終わるのを待ってから、もともとコピーしていたものに戻す。
            // その間に別の物がコピーされていたら（changeCount が変わったら）戻さない
            let mark = pb.changeCount
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) {
                guard pb.changeCount == mark else { return }
                self.restorePasteboard(pb, saved)
            }
        } else {
            say("コピー済み ⌘V")
            hidePanel(after: 1.6)
        }
    }

    // クリップボードの中身を種類ごとまるごと控える（文字・画像・ファイルなど）
    func snapshotPasteboard(_ pb: NSPasteboard) -> [[NSPasteboard.PasteboardType: Data]] {
        (pb.pasteboardItems ?? []).map { item in
            var m: [NSPasteboard.PasteboardType: Data] = [:]
            for t in item.types { if let d = item.data(forType: t) { m[t] = d } }
            return m
        }
    }

    func restorePasteboard(_ pb: NSPasteboard, _ saved: [[NSPasteboard.PasteboardType: Data]]) {
        pb.clearContents()
        if saved.isEmpty { return }
        let items: [NSPasteboardItem] = saved.map { m in
            let it = NSPasteboardItem()
            for (t, d) in m { it.setData(d, forType: t) }
            return it
        }
        pb.writeObjects(items)
    }

    func showError(_ msg: String) {
        state = .idle
        showPanel()
        say(msg)
        hidePanel(after: 1.4)
    }

    func pasteCmdV() {
        #if TESTING
        testPaste()
        #else
        let src = CGEventSource(stateID: .combinedSessionState)
        let down = CGEvent(keyboardEventSource: src, virtualKey: 9, keyDown: true) // 9 = V
        let up = CGEvent(keyboardEventSource: src, virtualKey: 9, keyDown: false)
        down?.flags = .maskCommand
        up?.flags = .maskCommand
        down?.post(tap: .cghidEventTap)
        up?.post(tap: .cghidEventTap)
        #endif
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
