import ExpoModulesCore
import AVFoundation

private final class PlaybackDelegate: NSObject, AVAudioPlayerDelegate {
  let completed: (AVAudioPlayer, Bool) -> Void
  init(_ completed: @escaping (AVAudioPlayer, Bool) -> Void) { self.completed = completed; super.init() }
  func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) { completed(player, flag) }
  func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) { completed(player, false) }
}

// All audio uses RAM. The session controller owns foreground capture lifetime.
public class AetherAudioModule: Module {
  private var engine: AVAudioEngine?
  private var player: AVAudioPlayer?
  private var playbackDelegate: PlaybackDelegate?
  private var playbackPromise: Promise?
  private var interruptionObserver: NSObjectProtocol?
  private var interruptedPlayer: AVAudioPlayer?
  private let captureLock = NSLock()
  private var captureId: String?
  private var engineId: UUID?

  public func definition() -> ModuleDefinition {
    Name("AetherAudio")
    Events("audio", "captureError", "playbackStarted")
    OnCreate {
      self.interruptionObserver = NotificationCenter.default.addObserver(
        forName: AVAudioSession.interruptionNotification, object: nil, queue: .main
      ) { [weak self] notification in self?.interruption(notification) }
    }
    AsyncFunction("routeSpeaker") { (enabled: Bool) in
      let session = AVAudioSession.sharedInstance()
      if enabled {
        try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth])
        try session.setActive(true)
      }
      try session.overrideOutputAudioPort(enabled ? .speaker : .none)
    }.runOnQueue(.main)
    AsyncFunction("prepare") { (promise: Promise) in
      AVAudioSession.sharedInstance().requestRecordPermission { granted in promise.resolve(granted) }
    }
    AsyncFunction("startCapture") { (captureId: String, promise: Promise) in
      do {
        // Starting barge-in must not rebuild the audio engine while an answer plays.
        try self.ensureEngine()
        self.captureLock.lock(); self.captureId = captureId; self.captureLock.unlock()
        promise.resolve(nil)
      } catch {
        self.stopCapture()
        promise.reject("audio_capture", "Microphone could not start.")
      }
    }.runOnQueue(.main)
    AsyncFunction("stopCapture") { self.stopCapture() }.runOnQueue(.main)
    AsyncFunction("play") { (base64: String, rate: Double, playbackId: String, promise: Promise) in
      self.stopPlayback()
      do {
        guard let data = Data(base64Encoded: base64), data.count <= 16 * 1024 * 1024 else {
          promise.reject("audio_data", "Invalid WAV response."); return
        }
        // Establish the full-duplex audio route before playback, not after its first words.
        if AVAudioSession.sharedInstance().recordPermission == .granted {
          try self.ensureEngine()
        } else {
          // Welcome speech does not require microphone permission.
          let session = AVAudioSession.sharedInstance()
          try session.setCategory(.playback, mode: .spokenAudio)
          try session.setActive(true)
        }
        let player = try AVAudioPlayer(data: data)
        player.enableRate = true
        player.rate = Float(max(0.5, min(1.55, rate)))
        let delegate = PlaybackDelegate { [weak self] player, success in
          DispatchQueue.main.async { self?.completePlayback(player, success: success) }
        }
        self.playbackDelegate = delegate
        player.delegate = delegate
        self.player = player
        self.playbackPromise = promise
        player.prepareToPlay()
        guard player.play() else { throw NSError(domain: "audio", code: 1) }
        self.sendEvent("playbackStarted", ["playback_id": playbackId])
      } catch {
        self.playbackPromise = nil
        self.stopPlayback()
        promise.reject("audio_playback", "WAV playback could not start.")
      }
    }.runOnQueue(.main)
    AsyncFunction("stopPlayback") { self.stopPlayback() }.runOnQueue(.main)
    OnAppEntersBackground { self.stopCapture(); self.stopPlayback(); self.releaseSpeaker() }
    OnDestroy {
      self.stopCapture(); self.stopPlayback(); self.releaseSpeaker()
      if let observer = self.interruptionObserver { NotificationCenter.default.removeObserver(observer) }
      self.interruptionObserver = nil
    }
  }

  private func stopCapture() {
    captureLock.lock(); captureId = nil; captureLock.unlock()
    releaseIdleEngine()
  }
  private func ensureEngine() throws {
    if engine?.isRunning == true { return }
    let session = AVAudioSession.sharedInstance()
    try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth])
    try session.setActive(true)
    if let engine = engine { try engine.start(); return }
    let next = AVAudioEngine(), id = UUID()
    let input = next.inputNode
    try input.setVoiceProcessingEnabled(true)
    let source = input.outputFormat(forBus: 0)
    guard source.sampleRate > 0,
          let target = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true),
          let converter = AVAudioConverter(from: source, to: target) else {
      throw NSError(domain: "audio_format", code: 1)
    }
    captureLock.lock(); engineId = id; captureLock.unlock()
    input.installTap(onBus: 0, bufferSize: 2048, format: source) { [weak self] buffer, _ in
      guard let self = self else { return }
      self.captureLock.lock()
      let captureId = self.engineId == id ? self.captureId : nil
      self.captureLock.unlock()
      guard let captureId = captureId else { return }
      let capacity = AVAudioFrameCount(Double(buffer.frameLength) * 16000 / source.sampleRate + 16)
      guard let output = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return }
      var supplied = false
      var error: NSError?
      converter.convert(to: output, error: &error) { _, status in
        if supplied { status.pointee = .noDataNow; return nil }
        supplied = true; status.pointee = .haveData; return buffer
      }
      guard error == nil, let samples = output.int16ChannelData?[0], output.frameLength > 0 else { return }
      let count = Int(output.frameLength)
      var sum = 0.0
      for i in 0..<count { let value = Double(samples[i]) / 32768; sum += value * value }
      let data = Data(bytes: samples, count: count * 2)
      self.sendEvent("audio", ["capture_id": captureId, "pcm": data.base64EncodedString(), "rms": sqrt(sum / Double(count)), "samples": count])
    }
    engine = next
    try next.start()
  }
  private func releaseIdleEngine() {
    captureLock.lock()
    let idle = captureId == nil && player == nil
    if idle { engineId = nil }
    captureLock.unlock()
    if idle {
      if let engine = engine { engine.inputNode.removeTap(onBus: 0); engine.stop() }
      engine = nil
    }
  }
  private func completePlayback(_ expected: AVAudioPlayer, success: Bool) {
    guard player === expected else { return }
    let pending = playbackPromise
    playbackPromise = nil
    stopPlayback()
    if success { pending?.resolve("done") }
    else { pending?.reject("audio_playback", "WAV playback did not finish.") }
  }
  private func interruption(_ notification: Notification) {
    guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
          let kind = AVAudioSession.InterruptionType(rawValue: raw) else { return }
    if kind == .began {
      interruptedPlayer = player
      player?.pause()
    } else if let interrupted = interruptedPlayer, player === interrupted {
      interruptedPlayer = nil
      let rawOptions = notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
      guard AVAudioSession.InterruptionOptions(rawValue: rawOptions).contains(.shouldResume) else {
        stopPlayback(); return
      }
      do {
        try ensureEngine()
        if !interrupted.play() { completePlayback(interrupted, success: false) }
      } catch { completePlayback(interrupted, success: false) }
    }
  }
  private func releaseSpeaker() {
    try? AVAudioSession.sharedInstance().overrideOutputAudioPort(.none)
  }
  private func stopPlayback() {
    player?.delegate = nil
    player?.stop(); player = nil
    playbackDelegate = nil; interruptedPlayer = nil
    playbackPromise?.resolve("cancelled"); playbackPromise = nil
    releaseIdleEngine()
  }
}
