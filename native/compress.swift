import AVFoundation

/// 録音した WAV を、音量をそろえてから AAC（m4a・約32kbps）に圧縮する。
/// 送るデータが約1/8になり、文字起こしまでの待ち時間がおよそ半分になる（2026-11-02 実測 5.5〜8.7秒 → 1.9〜3.6秒）。
/// 小声の持ち上げ（サーバーの normalizeWav16 と同じ：ピーク90%・最大20倍）もここでやる。
/// サーバー側の持ち上げは WAV にしか効かないため。失敗したら nil を返す（そのときは WAV のまま送る）。
func compressForUpload(_ wavURL: URL) -> URL? {
    guard let input = try? AVAudioFile(forReading: wavURL) else { return nil }
    let fmt = input.processingFormat
    let frames = AVAudioFrameCount(input.length)
    guard frames > 0, let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: frames) else { return nil }
    do { try input.read(into: buf) } catch { return nil }

    if let ch = buf.floatChannelData {
        let n = Int(buf.frameLength), chans = Int(fmt.channelCount)
        var peak: Float = 0
        for c in 0..<chans { for i in 0..<n { peak = max(peak, abs(ch[c][i])) } }
        if peak > 0 {
            let gain = min(20, 0.9 / peak)
            if gain > 1.2 { for c in 0..<chans { for i in 0..<n { ch[c][i] *= gain } } }
        }
    }

    let out = wavURL.deletingPathExtension().appendingPathExtension("m4a")
    try? FileManager.default.removeItem(at: out)
    let settings: [String: Any] = [
        AVFormatIDKey: kAudioFormatMPEG4AAC,
        AVSampleRateKey: fmt.sampleRate,
        AVNumberOfChannelsKey: 1,
        AVEncoderBitRateKey: 32000,
    ]
    do {
        let file = try AVAudioFile(forWriting: out, settings: settings, commonFormat: .pcmFormatFloat32, interleaved: false)
        try file.write(from: buf)
    } catch {
        return nil
    }
    return out
}
