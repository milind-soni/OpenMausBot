import AVFoundation
import Darwin
import Foundation
import PointerCore
import PointerVoice

// Measures a local model on this Mac: how long it takes to load, how fast it hears each audio file, how much memory the
// process uses, and what it heard. Development only; not part of the app.
//   pointer-voice-bench <whisper|parakeet> <model folder> <audio file>...
// Audio files are the speech helper's raw recordings (.pcm) or anything AVFoundation reads.

func samples(_ url: URL) throws -> [Float] {
    if url.pathExtension == "pcm" { return try PcmAudio.read(url) }
    let file = try AVAudioFile(forReading: url)
    let target = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: PcmAudio.sampleRate, channels: 1, interleaved: false)!
    guard let input = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)),
          let converter = AVAudioConverter(from: file.processingFormat, to: target) else { return [] }
    try file.read(into: input)
    let capacity = AVAudioFrameCount(Double(file.length) * PcmAudio.sampleRate / file.processingFormat.sampleRate) + 1024
    guard let output = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return [] }
    var given = false
    var error: NSError?
    converter.convert(to: output, error: &error) { _, status in
        if given { status.pointee = .endOfStream; return nil }
        given = true
        status.pointee = .haveData
        return input
    }
    if let error { throw error }
    return Array(UnsafeBufferPointer(start: output.floatChannelData![0], count: Int(output.frameLength)))
}

func footprintMB() -> Double {
    var info = task_vm_info_data_t()
    var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
    let result = withUnsafeMutablePointer(to: &info) {
        $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
    }
    return result == KERN_SUCCESS ? Double(info.phys_footprint) / 1_048_576 : 0
}

func ms(since start: Date) -> Int { Int(Date().timeIntervalSince(start) * 1000) }

let args = CommandLine.arguments
guard args.count >= 4, let kind = SpeechEngineKind(rawValue: args[1]) else {
    FileHandle.standardError.write(Data("usage: pointer-voice-bench <whisper|parakeet> <model folder> <audio>...\n".utf8))
    exit(2)
}
let engine = SpeechEngines.make(kind)
let begun = Date()
try await engine.load(folder: URL(fileURLWithPath: args[2], isDirectory: true))
var report: [String: Any] = ["engine": kind.rawValue, "model": args[2], "loadMs": ms(since: begun), "memoryAfterLoadMB": footprintMB()]
var files: [[String: Any]] = []
var peak = footprintMB()
for path in args[3...] {
    let audio = try samples(URL(fileURLWithPath: path))
    let seconds = Double(audio.count) / PcmAudio.sampleRate
    let started = Date()
    let heard = SpeechGate.anySpeech(audio) ? SpeechGate.kept(try await engine.hear(audio), samples: audio) : Heard(text: "", words: [])
    let took = ms(since: started)
    peak = max(peak, footprintMB())
    files.append([
        "file": (path as NSString).lastPathComponent, "seconds": seconds, "ms": took,
        "rtf": Double(took) / 1000 / max(seconds, 0.001), "text": heard.text,
        "words": heard.words.prefix(6).map { "\($0.text)@\(String(format: "%.2f", $0.start))-\(String(format: "%.2f", $0.end))" },
        "wordCount": heard.words.count,
    ])
}
report["files"] = files
report["peakMemoryMB"] = peak
let data = try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
print(String(decoding: data, as: UTF8.self))
