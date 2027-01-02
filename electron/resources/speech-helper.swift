// Native macOS speech-to-text helper. Streams NDJSON lines to stdout:
//   {"partial":true,"text":"…"}   while recognizing
//   {"partial":false,"text":"…"}  final result, then exit 0
//   {"error":"…"}                 then exit 1
// Runs until the final result or a per-session stop marker. Launched by
// electron/speech.mjs as this background app bundle so macOS can resolve the
// microphone and speech purpose strings in its Info.plist.
//
// `--endpoint-ms N` ends the audio stream after N milliseconds without a
// transcript change. Default room meetings can also use a measured pause.
// SFSpeechRecognizer does not finalize a buffer-backed
// request on silence by itself; it only produces `isFinal` after endAudio().
// Composer dictation omits this flag and keeps its existing press-to-stop
// behavior, while call mode opts into silence endpointing.
//
// `--finish-on-release control,option` finishes recognition once any of the
// listed modifiers (control, option, shift, command) is no longer held.
//
// `--record <file>` also writes what the mic hears to <file> as raw 16 kHz mono
// little-endian Float32, and emits {"recording":true,"start":S} once the first
// audio arrives and {"recorded":"<file>","start":S,"seconds":N} once it is
// closed. S is the host clock in seconds (mach_absolute_time, the clock
// CACurrentMediaTime reads) at the file's first sample. The finish marker
// closes the file and keeps it; the stop marker deletes it. With
// `--record-only` there is no recognizer and so no Speech Recognition ask:
// only the microphone's. With `--on-device-only` the recognizer is used only
// where it runs on this Mac; elsewhere the recording goes on without it.
// A recording stops itself after 5 minutes, or 16 with `--record-long`.
//
// `--talk-over --turn-file <file>` (macOS 14 or later) keeps one session open
// for a whole meeting, with Apple's voice processing taking what this Mac plays
// out of the mic. The file says whose turn it is: "playing" while a bot's voice
// is on, else "conversation", "decision" or "listening" for how long a pause ends
// a line. While a voice is on, {"voice":true} says someone is heard over it,
// {"voice":true,"sustained":true} that the sound went on once that voice was
// held, and {"voice":false} that it ended with no words. {"fresh":true} starts a
// new line; a finished one carries "listening":true. {"error":"no-echo-cancel"}
// and {"error":"audio-changed"} ask the app for another session.
//
// `--mic-status` prints {"mic":"authorized"|"denied"|"restricted"|"undetermined"}
// without asking anything.
import AVFoundation
import CoreGraphics
import Darwin
import Foundation
import Speech

func emit(_ obj: [String: Any]) {
  if let data = try? JSONSerialization.data(withJSONObject: obj),
    let line = String(data: data, encoding: .utf8)
  {
    print(line)
    fflush(stdout)
  }
}

func fail(_ message: String) -> Never {
  emit(["error": message])
  exit(1)
}

let endpointMs: Int = {
  let args = CommandLine.arguments
  guard
    let index = args.firstIndex(of: "--endpoint-ms"),
    index + 1 < args.count,
    let value = Int(args[index + 1])
  else { return 0 }
  return min(5_000, max(250, value))
}()

let stopFile: String? = {
  let args = CommandLine.arguments
  guard let index = args.firstIndex(of: "--stop-file"), index + 1 < args.count else { return nil }
  return args[index + 1]
}()

let finishFile: String? = {
  let args = CommandLine.arguments
  guard let index = args.firstIndex(of: "--finish-file"), index + 1 < args.count else { return nil }
  return args[index + 1]
}()

func releaseModifiers(_ list: String) -> CGEventFlags? {
  var flags = CGEventFlags()
  for name in list.split(separator: ",", omittingEmptySubsequences: false) {
    switch name {
    case "control": flags.insert(.maskControl)
    case "option": flags.insert(.maskAlternate)
    case "shift": flags.insert(.maskShift)
    case "command": flags.insert(.maskCommand)
    default: return nil
    }
  }
  return flags.isEmpty ? nil : flags
}

func released(_ required: CGEventFlags, _ current: CGEventFlags) -> Bool {
  !current.contains(required)
}

if let index = CommandLine.arguments.firstIndex(of: "--release-check") {
  let args = CommandLine.arguments
  guard index + 2 < args.count, let required = releaseModifiers(args[index + 1]),
    let raw = UInt64(args[index + 2])
  else { fail("bad-modifiers") }
  emit(["released": released(required, CGEventFlags(rawValue: raw))])
  exit(0)
}

if CommandLine.arguments.contains("--meeting-access") {
  func ready(_ answer: String) {
    emit(["mic": answer])
    exit(0)
  }
  AVCaptureDevice.requestAccess(for: .audio) { granted in
    guard granted else { ready("mic"); return }
    SFSpeechRecognizer.requestAuthorization { status in
      guard status == .authorized else { ready("speech"); return }
      let locales = Locale.preferredLanguages.map { Locale(identifier: $0) } + [Locale.current, Locale(identifier: "en-US")]
      ready(locales.contains { SFSpeechRecognizer(locale: $0)?.isAvailable == true } ? "ready" : "dictation")
    }
  }
  dispatchMain()
}

if CommandLine.arguments.contains("--mic-status") {
  let names: [AVAuthorizationStatus: String] = [.authorized: "authorized", .denied: "denied", .restricted: "restricted", .notDetermined: "undetermined"]
  emit(["mic": names[AVCaptureDevice.authorizationStatus(for: .audio)] ?? "undetermined"])
  exit(0)
}

let recordFile: String? = {
  let args = CommandLine.arguments
  guard let index = args.firstIndex(of: "--record"), index + 1 < args.count, args[index + 1].hasPrefix("/") else { return nil }
  return args[index + 1]
}()
let recordOnly = recordFile != nil && CommandLine.arguments.contains("--record-only")
let onDeviceOnly = recordFile != nil && CommandLine.arguments.contains("--on-device-only")

let finishOnRelease: CGEventFlags? = {
  let args = CommandLine.arguments
  guard let index = args.firstIndex(of: "--finish-on-release") else { return nil }
  guard index + 1 < args.count, let flags = releaseModifiers(args[index + 1]) else {
    fail("bad-modifiers")
  }
  return flags
}()

let lifelineFile: String = {
  let args = CommandLine.arguments
  guard let index = args.firstIndex(of: "--lifeline-file"), index + 1 < args.count else {
    fail("missing-lifeline")
  }
  return args[index + 1]
}()
let lifelineFD = Darwin.open(lifelineFile, O_RDONLY | O_NONBLOCK)
guard lifelineFD >= 0 else { fail("lifeline-unavailable") }

// In selected-input mode Electron also sends 16 kHz mono signed samples through the private owner pipe.
// Serialize delivery and finish on the main queue so no audio can follow endAudio().
let pcmInput = CommandLine.arguments.contains("--pcm-input")
var deliverPCM: ((AVAudioPCMBuffer, AVAudioTime) -> Void)?
let pcmFormat = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!

@discardableResult
func checkOwner() -> Bool {
  var samples = [Int16](repeating: 0, count: 2048)
  let count = samples.withUnsafeMutableBytes { Darwin.read(lifelineFD, $0.baseAddress, $0.count) }
  if count > 0, let deliver = deliverPCM {
    let frames = AVAudioFrameCount(count / 2)
    guard count % 2 == 0, let buffer = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: frames),
      let channel = buffer.floatChannelData?[0] else { fail("mic-failed") }
    buffer.frameLength = frames
    for i in 0..<Int(frames) { channel[i] = Float(samples[i]) / 32768 }
    deliver(buffer, AVAudioTime(hostTime: mach_absolute_time()))
  }
  if count > 0 { return true }
  if count < 0 && (errno == EAGAIN || errno == EINTR) { return errno == EINTR }
  let sessionDir = (lifelineFile as NSString).deletingLastPathComponent
  // Owner death leaves private transcripts behind. Remove only this session's known files, never a directory tree.
  for name in ["stdout.ndjson", "stderr.log", "stop", "finish", "turn", "meeting.json", "owner.pipe"] {
    _ = unlink((sessionDir as NSString).appendingPathComponent(name))
  }
  _ = rmdir(sessionDir)
  // Privacy: a recording nobody will transcribe is not left behind.
  if let recordFile { _ = unlink(recordFile) }
  exit(0)
}

// LaunchServices reparents the helper. FIFO EOF binds capture to Electron's lifetime without trusting a reusable PID.
checkOwner()
let ownerSource = DispatchSource.makeReadSource(fileDescriptor: lifelineFD, queue: pcmInput ? .main : .global(qos: .userInitiated))
ownerSource.setEventHandler { checkOwner() }
ownerSource.resume()

// LaunchServices gives the helper the bundle identity TCC needs, but it also
// means the parent cannot terminate it by killing the `open -W` process. A
// per-session stop marker keeps intentional mute/hang-up deterministic.
var stopTimer: DispatchSourceTimer?
if let stopFile {
  let timer = DispatchSource.makeTimerSource(queue: .global(qos: .userInitiated))
  timer.schedule(deadline: .now() + .milliseconds(100), repeating: .milliseconds(100))
  timer.setEventHandler {
    guard FileManager.default.fileExists(atPath: stopFile) else { return }
    if let recordFile { _ = unlink(recordFile) }
    exit(0)
  }
  stopTimer = timer
  timer.resume()
}

// Push-to-talk release must finalize recognition rather than cancel it. The
// handler is installed once the audio engine exists; the timer keeps polling
// if an unusually fast key release beats authorization/setup.
var finishHandler: (() -> Void)?
var finishTimer: DispatchSourceTimer?
if finishFile != nil || finishOnRelease != nil {
  let timer = DispatchSource.makeTimerSource(queue: .global(qos: .userInitiated))
  timer.schedule(deadline: .now() + .milliseconds(50), repeating: .milliseconds(50))
  var requestedFlush = false
  timer.setEventHandler {
    guard let finish = finishHandler else { return }
    if finishFile.map({ FileManager.default.fileExists(atPath: $0) }) != true {
      guard !requestedFlush, let flags = finishOnRelease,
            released(flags, CGEventSource.flagsState(.combinedSessionState)) else { return }
      if pcmInput && finishFile != nil {
        requestedFlush = true
        emit(["pcmFinish": true])
        return
      }
    }
    timer.cancel()
    finish()
  }
  finishTimer = timer
  timer.resume()
}

enum MeetingPause: String {
  case conversation, decision
}

struct SpeechPause {
  let gapMs: Int
  var meeting: MeetingPause?
  /// Voice processing removes room noise, so its levels sit lower than the plain mic's.
  let scale: Double
  private var lastText = ""
  private var lastChange = 0
  private var lastVoice: Int?
  private var background: Double
  private var consecutive = 0
  private var lastBuffer: Int?
  private var lastSound: Int?
  private var clearSpeech = false
  private var pausedMidTurn = false
  private var utteranceEnded = false

  init(gapMs: Int, meeting: MeetingPause?, scale: Double = 1) {
    self.gapMs = gapMs
    self.meeting = meeting
    self.scale = scale
    background = 0.001 * scale
  }

  mutating func saw(_ raw: String, boundary: Bool, at now: Int) {
    let text = meeting == nil ? raw : raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return }
    if text != lastText {
      if let lastSound, now - lastSound > gapMs { clearSpeech = false }
      lastText = text
      lastChange = now
      utteranceEnded = false
    }
    if boundary { utteranceEnded = true }
  }

  mutating func heard(_ level: Double, at now: Int) {
    guard meeting != nil else { return }
    background += (level - background) * (level < background ? 0.2 : 0.01)
    consecutive = level > max(0.003 * scale, background * 2.5) ? consecutive + 1 : 0
    if consecutive >= 2 { lastVoice = now }
    if let lastBuffer, now - lastBuffer > 250 {
      clearSpeech = false
      consecutive = 0
    }
    lastBuffer = now
    if consecutive >= 3 && level >= 0.006 * scale { clearSpeech = true }
    if level > 0.002 * scale {
      if let lastSound, clearSpeech && now - lastSound >= 550 { pausedMidTurn = true }
      lastSound = now
      utteranceEnded = false
    }
  }

  func ready(at now: Int) -> Bool {
    guard !lastText.isEmpty else { return false }
    let stable = now - lastChange
    // Apple can stall partial transcriptions while the person is still talking.
    // Bound the extension so persistent background noise cannot hold the mic forever.
    if stable >= gapMs + 2000 { return true }
    if let meeting, clearSpeech, let lastSound, let lastBuffer, now - lastBuffer <= 250 {
      let quiet = lastBuffer - lastSound
      let trailing = lastText.last.map { ",，、:：;；…—-".contains($0) } == true || lastText.hasSuffix("...")
      let complete = meeting == .conversation && utteranceEnded && !pausedMidTurn && !trailing
      if quiet >= (complete ? 1200 : gapMs) && stable >= (complete ? 350 : 600) { return true }
      // Where the room falls silent the pause is measured; the clocks below are for a room that never does.
      if quiet > 250 { return false }
      if pausedMidTurn, let voice = lastVoice, voice > lastChange && now - voice < gapMs { return false }
    }
    guard stable >= gapMs else { return false }
    if let voice = lastVoice, now - voice < min(gapMs, 1200) { return false }
    return true
  }
}

/// From sound levels alone, whether someone talks over the voice this Mac is playing. An echo of that voice ends when
/// the voice is held; a person talking goes on.
struct TalkOver {
  enum Sign: String { case started, sustained, stopped }
  static let frameMs = 20
  private var background = 0.0005
  private var recent: [Bool] = []
  private var lastLoud = 0
  private var heldAt: Int?
  private var loudAfterHold = 0
  private var sustained = false
  private(set) var active = false

  /// A voice may be starting: enough to keep the audio around it, not enough to hold a bot's voice.
  var stirring: Bool { loudFrames >= 4 }
  private var loudFrames: Int { recent.filter { $0 }.count }

  mutating func begin(at now: Int) {
    active = true
    sustained = false
    heldAt = nil
    loudAfterHold = 0
    lastLoud = now
  }

  mutating func reset() {
    active = false
    recent = []
  }

  /// One frame of `frameMs`. A key press or a click is loud for a frame or two; speech fills most of 300 ms.
  mutating func heard(_ level: Double, playing: Bool, at now: Int) -> Sign? {
    background += (level - background) * (level < background ? 0.1 : 0.002)
    let loud = level > max(0.0025, background * 4)
    recent.append(loud)
    if recent.count > 15 { recent.removeFirst() }
    guard active else {
      guard playing, loudFrames >= 9 else { return nil }
      begin(at: now)
      return .started
    }
    if loud { lastLoud = now }
    if playing {
      heldAt = nil
    } else {
      let held = heldAt ?? now
      heldAt = held
      if loud && !sustained && now - held >= 60 {
        loudAfterHold += Self.frameMs
        if loudAfterHold >= 100 {
          sustained = true
          return .sustained
        }
      }
    }
    guard now - lastLoud >= 900 else { return nil }
    reset()
    return .stopped
  }
}

/// The level of each whole `TalkOver.frameMs` of sound: what a buffer holds past its last frame waits for the next one,
/// so a short sound never counts for longer than it was.
struct FrameLevels {
  private var power: Float = 0
  private var filled = 0

  mutating func add(_ audio: AVAudioPCMBuffer) -> [Double] {
    guard let samples = audio.floatChannelData?[0] else { return [] }
    let size = max(1, Int(audio.format.sampleRate) * TalkOver.frameMs / 1000)
    var levels: [Double] = []
    for i in 0..<Int(audio.frameLength) {
      power += samples[i] * samples[i]
      filled += 1
      guard filled == size else { continue }
      levels.append(Double(sqrt(power / Float(size))))
      power = 0
      filled = 0
    }
    return levels
  }
}

final class SilenceEndpointer {
  private let queue = DispatchQueue(label: "com.openmausbot.speech.endpoint")
  private var pause: SpeechPause
  private let stereo: Bool
  private let repeats: Bool
  private let finish: () -> Void
  private var timer: DispatchSourceTimer?
  private var finished = false
  static var clock: Int { Int(DispatchTime.now().uptimeNanoseconds / 1_000_000) }
  private var now: Int { Self.clock }

  /// `repeats`: one endpointer ends every line of a session, each begun with `restart`.
  init(gapMs: Int, meeting: MeetingPause?, scale: Double = 1, repeats: Bool = false, finish: @escaping () -> Void) {
    pause = SpeechPause(gapMs: gapMs, meeting: meeting, scale: scale)
    stereo = meeting != nil
    self.repeats = repeats
    self.finish = finish
  }

  func restart(_ meeting: MeetingPause?) {
    queue.async {
      self.pause = SpeechPause(gapMs: self.pause.gapMs, meeting: meeting, scale: self.pause.scale)
      self.finished = false
    }
  }

  func change(_ meeting: MeetingPause?) {
    queue.async { self.pause.meeting = meeting }
  }

  func heard(_ level: Double, at when: Int) {
    queue.async { self.pause.heard(level, at: when) }
  }

  func start() {
    let source = DispatchSource.makeTimerSource(queue: queue)
    source.schedule(deadline: .now() + .milliseconds(100), repeating: .milliseconds(100))
    source.setEventHandler { [weak self] in self?.tick() }
    timer = source
    source.resume()
  }

  func saw(_ text: String, boundary: Bool) {
    queue.async {
      self.pause.saw(text, boundary: boundary, at: self.now)
    }
  }

  static func level(_ buffer: AVAudioPCMBuffer, stereo: Bool) -> Double? {
    guard let channels = buffer.floatChannelData, buffer.frameLength > 0 else { return nil }
    let count = Int(buffer.frameLength)
    let stride = buffer.stride
    let channelCount = stereo && buffer.format.channelCount == 2 ? 2 : 1
    var loudest: Float = 0
    for channel in 0..<channelCount {
      let samples = buffer.format.isInterleaved ? channels[0] + channel : channels[channel]
      var power: Float = 0
      for i in 0..<count {
        let sample = samples[i * stride]
        power += sample * sample
      }
      loudest = max(loudest, power)
    }
    return Double(sqrt(loudest / Float(count)))
  }

  func heard(_ buffer: AVAudioPCMBuffer) {
    guard let level = Self.level(buffer, stereo: stereo) else { return }
    queue.async { self.pause.heard(level, at: self.now) }
  }

  private func tick() {
    guard !finished, pause.ready(at: now) else { return }
    finished = true
    if !repeats {
      timer?.cancel()
      timer = nil
    }
    finish()
  }
}

/// What the mic hears, as 16 kHz mono Float32 appended to a file only this user can read.
final class PcmRecorder {
  static let maxSeconds = CommandLine.arguments.contains("--record-long") ? 960.0 : 300.0
  private let path: String
  private let handle: FileHandle
  private let target = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false)!
  private var converter: AVAudioConverter?
  private var start: Double?
  private var frames = 0
  private var closed = false
  private let lock = NSLock()
  var full: (() -> Void)?

  init?(path: String) {
    guard FileManager.default.createFile(atPath: path, contents: nil, attributes: [.posixPermissions: 0o600]),
      let handle = FileHandle(forWritingAtPath: path)
    else { return nil }
    self.path = path
    self.handle = handle
  }

  func append(_ buffer: AVAudioPCMBuffer, at when: AVAudioTime) {
    lock.lock()
    defer { lock.unlock() }
    guard !closed else { return }
    if converter == nil || converter?.inputFormat != buffer.format {
      converter = AVAudioConverter(from: buffer.format, to: target)
    }
    guard let converter else { return }
    if start == nil {
      start = when.isHostTimeValid ? AVAudioTime.seconds(forHostTime: when.hostTime) : CACurrentMediaTimeSeconds()
      emit(["recording": true, "start": start!])
    }
    let capacity = AVAudioFrameCount(Double(buffer.frameLength) * 16_000 / buffer.format.sampleRate) + 32
    guard let out = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return }
    var given = false
    var error: NSError?
    converter.convert(to: out, error: &error) { _, status in
      if given {
        status.pointee = .noDataNow
        return nil
      }
      given = true
      status.pointee = .haveData
      return buffer
    }
    guard error == nil, let samples = out.floatChannelData, out.frameLength > 0 else { return }
    handle.write(Data(bytes: samples[0], count: Int(out.frameLength) * MemoryLayout<Float>.size))
    frames += Int(out.frameLength)
    if Double(frames) / 16_000 >= Self.maxSeconds { DispatchQueue.main.async { self.full?() } }
  }

  func close() {
    lock.lock()
    defer { lock.unlock() }
    guard !closed else { return }
    closed = true
    try? handle.close()
    emit(["recorded": path, "start": start ?? CACurrentMediaTimeSeconds(), "seconds": Double(frames) / 16_000])
  }
}

func CACurrentMediaTimeSeconds() -> Double {
  AVAudioTime.seconds(forHostTime: mach_absolute_time())
}

let recorder: PcmRecorder? = {
  guard let recordFile else { return nil }
  guard let made = PcmRecorder(path: recordFile) else { fail("record-failed") }
  return made
}()

/// The mic's audio, handed on as it comes: a mono or stereo buffer as the device gives it, or, above two channels, the
/// one channel carrying the most signal.
func listen(_ engine: AVAudioEngine?, _ deliver: @escaping (AVAudioPCMBuffer, AVAudioTime) -> Void) {
  guard let engine else {
    deliverPCM = deliver
    emit(["pcmReady": true])
    return
  }
  let node = engine.inputNode
  // Audio interfaces can present many input channels (a UA Apollo shows 16) with the mic on only one
  // of them. SFSpeechRecognizer fails with a generic error on such buffers, so above two channels the
  // helper feeds it mono: the channel carrying the most signal, tracked with a slow-decaying peak so
  // it doesn't hop between channels mid-sentence. Mono and stereo devices take the original path.
  let inputFormat = node.outputFormat(forBus: 0)
  let channelCount = Int(inputFormat.channelCount)
  let monoFormat = AVAudioFormat(
    commonFormat: .pcmFormatFloat32, sampleRate: inputFormat.sampleRate, channels: 1, interleaved: false)
  var channelPeaks = [Float](repeating: 0, count: channelCount)
  node.installTap(onBus: 0, bufferSize: 1024, format: inputFormat) { buffer, when in
    guard channelCount > 2, let monoFormat, let source = buffer.floatChannelData,
      let mono = AVAudioPCMBuffer(pcmFormat: monoFormat, frameCapacity: buffer.frameLength),
      let target = mono.floatChannelData
    else {
      deliver(buffer, when)
      return
    }
    let frames = Int(buffer.frameLength)
    var loudest = 0
    for channel in 0..<channelCount {
      var peak: Float = 0
      for frame in 0..<frames { peak = max(peak, abs(source[channel][frame])) }
      channelPeaks[channel] = max(channelPeaks[channel] * 0.999, peak)
      if channelPeaks[channel] > channelPeaks[loudest] { loudest = channel }
    }
    mono.frameLength = buffer.frameLength
    target[0].update(from: source[loudest], count: frames)
    deliver(mono, when)
  }
}

func stopListening(_ engine: AVAudioEngine?) {
  if let engine {
    engine.stop()
    engine.inputNode.removeTap(onBus: 0)
  } else {
    emit(["pcmDone": true])
    while checkOwner() {}
    deliverPCM = nil
  }
}

/// Recording with no recognizer: the mic is the only thing macOS asks about.
func recordOnlyRun(_ recorder: PcmRecorder) {
  let engine = pcmInput ? nil : AVAudioEngine()
  var finished = false
  let finish = {
    DispatchQueue.main.async {
      guard !finished else { return }
      finished = true
      stopListening(engine)
      recorder.close()
      exit(0)
    }
  }
  finishHandler = finish
  recorder.full = finish
  listen(engine) { buffer, when in recorder.append(buffer, at: when) }
  do {
    engine?.prepare()
    try engine?.start()
  } catch { fail("mic-failed") }
}

func recognitionRequest(_ recognizer: SFSpeechRecognizer) -> SFSpeechAudioBufferRecognitionRequest {
  let request = SFSpeechAudioBufferRecognitionRequest()
  if let index = CommandLine.arguments.firstIndex(of: "--meeting-context"), index + 1 < CommandLine.arguments.count,
     let data = try? Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[index + 1])),
     let names = try? JSONDecoder().decode([String].self, from: data) {
    let phrases = names.flatMap { ["I want \($0) to", "\($0) I want you to", "and \($0)"] }
    request.contextualStrings = Array((names + phrases).prefix(100))
  }
  request.shouldReportPartialResults = true
  if recognizer.supportsOnDeviceRecognition {
    request.requiresOnDeviceRecognition = true
  }
  return request
}

func transcriptLine(_ result: SFSpeechRecognitionResult) -> [String: Any] {
  var line: [String: Any] = ["partial": !result.isFinal, "text": result.bestTranscription.formattedString]
  // Apple's on-device recognizer can end an utterance without isFinal,
  // then return only the next utterance: developer.apple.com/forums/thread/762952
  if let metadata = result.speechRecognitionMetadata, metadata.speechDuration > 0 {
    line["utteranceFinal"] = true
    line["speechStart"] = metadata.speechStartTimestamp
    line["speechDuration"] = metadata.speechDuration
  }
  return line
}

/// macOS can authorize this helper while system Dictation is disabled.
/// Preserve that distinction so the UI points to the right setting.
func dictationDisabled(_ error: Error) -> Bool {
  let nsError = error as NSError
  return nsError.domain == "kLSRErrorDomain" && nsError.code == 201
}

/// Listens for a whole meeting, through the bots' voices. Everything here runs on the main queue.
@available(macOS 14.0, *)
final class TalkOverListener {
  private typealias Heard = (audio: AVAudioPCMBuffer, level: Double, at: Int)
  /// Audio kept from before a voice was certain, so its first word is recognized too.
  private static let keepMs = 700
  private static let audioLostMs = 2_000
  private static let startMs = 6_000
  private static let deadMs = 4_000
  private let recognizer: SFSpeechRecognizer
  private let turnFile: String
  private let engine = AVAudioEngine()
  private var endpointer: SilenceEndpointer?
  private var timer: DispatchSourceTimer?
  private var talk = TalkOver()
  private var frames = FrameLevels()
  private var turn = ""
  private var playing = false
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var task: SFSpeechRecognitionTask?
  private var line = 0
  private var words = false
  private var ending = false
  private var waiting: [Heard] = []
  private var startedAt = SilenceEndpointer.clock
  private var lastAudio: Int?
  private var firstAudio: Int?
  /// A device voice processing cannot use gives exact zeros, never the faint noise of a quiet room.
  private var soundless = true
  private var lineStartedAt = 0
  private var failures = 0

  init(recognizer: SFSpeechRecognizer, turnFile: String) {
    self.recognizer = recognizer
    self.turnFile = turnFile
  }

  func start() {
    let node = engine.inputNode
    do { try node.setVoiceProcessingEnabled(true) } catch { fail("no-echo-cancel") }
    // Gain control would raise what is left of an echo in a quiet moment.
    node.isVoiceProcessingAGCEnabled = false
    node.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .min)
    let format = node.outputFormat(forBus: 0)
    guard format.channelCount > 0, format.sampleRate > 0,
      let mono = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: format.sampleRate, channels: 1, interleaved: false)
    else { fail("no-echo-cancel") }
    let endpointer = SilenceEndpointer(gapMs: endpointMs, meeting: nil, scale: 0.5, repeats: true) { [weak self] in
      DispatchQueue.main.async { self?.endLine() }
    }
    self.endpointer = endpointer
    readTurn()
    if !playing && request == nil { recognize() }
    // Voice processing can present several channels (a MacBook Pro shows 9); the processed voice is the first.
    node.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
      guard let source = buffer.floatChannelData, buffer.frameLength > 0,
        let copy = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: buffer.frameLength), let target = copy.floatChannelData
      else { return }
      copy.frameLength = buffer.frameLength
      for i in 0..<Int(buffer.frameLength) { target[0][i] = source[0][i * buffer.stride] }
      DispatchQueue.main.async { self?.hear(copy) }
    }
    do {
      engine.prepare()
      try engine.start()
    } catch { fail("no-echo-cancel") }
    endpointer.start()
    let timer = DispatchSource.makeTimerSource(queue: .main)
    timer.schedule(deadline: .now() + .milliseconds(50), repeating: .milliseconds(50))
    timer.setEventHandler { [weak self] in self?.tick() }
    self.timer = timer
    timer.resume()
  }

  private func tick() {
    readTurn()
    let now = SilenceEndpointer.clock
    if let lastAudio {
      // A new output device or another app's call can stop this engine without an error.
      if now - lastAudio > Self.audioLostMs { fail("audio-changed") }
      if soundless, let firstAudio, now - firstAudio > Self.deadMs { fail("no-echo-cancel") }
    } else if now - startedAt > Self.startMs {
      fail("no-echo-cancel")
    }
  }

  private var pause: MeetingPause? { MeetingPause(rawValue: turn) }

  private func readTurn() {
    guard let next = try? String(contentsOfFile: turnFile, encoding: .utf8), !next.isEmpty, next != turn else { return }
    turn = next
    let was = playing
    playing = next == "playing"
    if !playing { endpointer?.change(pause) }
    guard playing != was, !ending else { return }
    if playing {
      if words || talk.stirring {
        // Someone was already talking when this voice came on: their line goes on, from its first word.
        if !talk.active { talk.begin(at: SilenceEndpointer.clock) }
        emit(["voice": true])
      } else {
        forget()
      }
    } else if request == nil {
      if !talk.active && !talk.stirring { waiting = [] }
      recognize()
    }
  }

  private func hear(_ audio: AVAudioPCMBuffer) {
    let now = SilenceEndpointer.clock
    lastAudio = now
    firstAudio = firstAudio ?? now
    let levels = frames.add(audio)
    if soundless && levels.contains(where: { $0 > 0 }) { soundless = false }
    for (i, level) in levels.enumerated() {
      guard let sign = talk.heard(level, playing: playing, at: now - (levels.count - 1 - i) * TalkOver.frameMs) else { continue }
      switch sign {
      case .started:
        emit(["voice": true])
        if request == nil && !ending { recognize() }
      case .sustained:
        emit(["voice": true, "sustained": true])
      case .stopped:
        guard !words && !ending else { break }
        emit(["voice": false])
        if playing { forget() }
      }
    }
    guard let level = SilenceEndpointer.level(audio, stereo: false) else { return }
    if let request, !ending {
      request.append(audio)
      endpointer?.heard(level, at: now)
    } else {
      waiting.append((audio, level, now))
      if !ending { waiting.removeAll { now - $0.at > Self.keepMs } }
    }
  }

  private func recognize() {
    line += 1
    let mine = line
    words = false
    lineStartedAt = SilenceEndpointer.clock
    let request = recognitionRequest(recognizer)
    self.request = request
    emit(["fresh": true])
    endpointer?.restart(pause)
    for heard in waiting {
      request.append(heard.audio)
      endpointer?.heard(heard.level, at: heard.at)
    }
    waiting = []
    task = recognizer.recognitionTask(with: request) { [weak self] result, error in
      DispatchQueue.main.async { self?.got(result, error, mine) }
    }
  }

  private func forget() {
    line += 1
    task?.cancel()
    task = nil
    request = nil
    words = false
    endpointer?.restart(pause)
  }

  private func got(_ result: SFSpeechRecognitionResult?, _ error: Error?, _ mine: Int) {
    guard mine == line else { return }
    if let result {
      let text = result.bestTranscription.formattedString
      if !text.isEmpty {
        words = true
        failures = 0
      }
      endpointer?.saw(text, boundary: (result.speechRecognitionMetadata?.speechDuration ?? 0) > 0)
      if result.isFinal {
        finish(transcriptLine(result))
        return
      }
      emit(transcriptLine(result))
    }
    guard let error else { return }
    if dictationDisabled(error) { fail("dictation-disabled") }
    if words || ending {
      finish(["partial": false, "text": ""])
      return
    }
    // The recognizer gives up on a long silence; only one that cannot start fails again and again at once.
    failures = SilenceEndpointer.clock - lineStartedAt < 1_000 ? failures + 1 : 0
    if failures > 5 { fail("recognition-error") }
    forget()
    if !playing || talk.active { recognize() }
  }

  private func endLine() {
    guard let request, words, !ending else { return }
    ending = true
    request.endAudio()
    let mine = line
    DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in
      guard let self, self.ending, self.line == mine else { return }
      self.finish(["partial": false, "text": ""])
    }
  }

  /// An empty text keeps the words already sent. What was said since the pause goes with the next line.
  private func finish(_ last: [String: Any]) {
    emit(last.merging(["listening": true]) { _, new in new })
    let since = waiting
    ending = false
    forget()
    waiting = since
    talk.reset()
    if !playing { recognize() }
  }
}

/// Keeps the meeting's listener for the life of this process.
var meetingListener: AnyObject?

if recordOnly, let recorder {
  DispatchQueue.main.async { recordOnlyRun(recorder) }
} else {
SFSpeechRecognizer.requestAuthorization { status in
  // Recording for a local model goes on without the system's words.
  if status != .authorized, let recorder {
    DispatchQueue.main.async { recordOnlyRun(recorder) }
    return
  }
  guard status == .authorized else { fail("speech-not-authorized") }
  // Recognize in the user's language: a hardcoded en-US recognizer
  // transcribes everyone else into nonsense. First preference that has an
  // available recognizer wins, with en-US as the last resort.
  let candidates =
    Locale.preferredLanguages.map { Locale(identifier: $0) }
    + [Locale.current, Locale(identifier: "en-US")]
  let found = candidates.lazy.compactMap({ SFSpeechRecognizer(locale: $0) }).first(where: { $0.isAvailable })
  // Privacy: a recording for a local model never sends the voice to Apple's servers for its live words.
  if let recorder, found == nil || (onDeviceOnly && found?.supportsOnDeviceRecognition != true) {
    DispatchQueue.main.async { recordOnlyRun(recorder) }
    return
  }
  guard let recognizer = found else { fail("recognizer-unavailable") }

  if CommandLine.arguments.contains("--talk-over") {
    let args = CommandLine.arguments
    guard #available(macOS 14.0, *), !pcmInput, endpointMs > 0, let index = args.firstIndex(of: "--turn-file"), index + 1 < args.count
    else { fail("no-echo-cancel") }
    DispatchQueue.main.async {
      let listener = TalkOverListener(recognizer: recognizer, turnFile: args[index + 1])
      meetingListener = listener
      listener.start()
    }
    return
  }

  let request = recognitionRequest(recognizer)
  let engine = pcmInput ? nil : AVAudioEngine()
  var audioFinished = false
  let finishAudio = {
    DispatchQueue.main.async {
      guard !audioFinished else { return }
      audioFinished = true
      stopListening(engine)
      recorder?.close()
      request.endAudio()
    }
  }
  finishHandler = finishAudio
  recorder?.full = finishAudio
  var endpointer: SilenceEndpointer?
  if endpointMs > 0 {
    let args = CommandLine.arguments
    let meeting = args.firstIndex(of: "--meeting-pause").flatMap { index in
      index + 1 < args.count && args.contains("--meeting-context") ? MeetingPause(rawValue: args[index + 1]) : nil
    }
    endpointer = SilenceEndpointer(gapMs: endpointMs, meeting: meeting) {
      // Stop capture before ending the request: appending another audio
      // buffer after endAudio() can make the recognition task fail instead
      // of delivering its final transcript.
      finishAudio()
    }
    endpointer?.start()
  }
  let activity = CommandLine.arguments.contains("--meeting-context") ? endpointer : nil
  listen(engine) { buffer, when in
    activity?.heard(buffer)
    recorder?.append(buffer, at: when)
    request.append(buffer)
  }
  do {
    engine?.prepare()
    try engine?.start()
  } catch { fail("mic-failed") }

  recognizer.recognitionTask(with: request) { result, error in
    if let result = result {
      endpointer?.saw(result.bestTranscription.formattedString, boundary: (result.speechRecognitionMetadata?.speechDuration ?? 0) > 0)
      emit(transcriptLine(result))
      if result.isFinal { exit(0) }
    }
    if let error {
      if dictationDisabled(error) { fail("dictation-disabled") }
      fail("recognition-error")
    }
  }
}
}

RunLoop.main.run()
