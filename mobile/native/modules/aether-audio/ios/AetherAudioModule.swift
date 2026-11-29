import ExpoModulesCore
import AVFoundation

// Capture and playback share a voice-processing graph, including its echo
// reference. AVAudioPlayer outside that graph was treated as "other audio".
public class AetherAudioModule: Module {
  private var engine: AVAudioEngine?
  private var player: AVAudioPlayerNode?
  private var speed: AVAudioUnitTimePitch?
  private var duplex = false
  private var playbackId: String?
  private var playbackPromise: Promise?
  private var interruptionObserver: NSObjectProtocol?
  private var interrupted = false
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
        guard self.duplex else { throw VoiceWav.Invalid.wav }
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
        let wav = try VoiceWav(data)
        try self.ensureEngine()
        guard let engine = self.engine, let player = self.player, let speed = self.speed,
              let format = AVAudioFormat(standardFormatWithSampleRate: wav.sampleRate, channels: 1),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(wav.samples.count)),
              let channel = buffer.floatChannelData?[0] else { throw VoiceWav.Invalid.wav }
        buffer.frameLength = buffer.frameCapacity
        wav.samples.withUnsafeBufferPointer { samples in
          if let source = samples.baseAddress { channel.update(from: source, count: samples.count) }
        }
        engine.connect(player, to: speed, format: format)
        engine.connect(speed, to: engine.mainMixerNode, format: format)
        speed.rate = Float(max(0.5, min(1.55, rate)))
        self.playbackId = playbackId; self.playbackPromise = promise
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
          DispatchQueue.main.async {
            guard let self = self, self.playbackId == playbackId else { return }
            let pending = self.playbackPromise
            self.playbackPromise = nil; self.playbackId = nil
            self.player?.stop()
            self.releaseIdleEngine()
            pending?.resolve("done")
          }
        }
        player.play()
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
    let canCapture = session.recordPermission == .granted
    if canCapture {
      try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth])
    } else {
      try session.setCategory(.playback, mode: .spokenAudio)
    }
    try session.setActive(true)
    if let engine = engine { try engine.start(); return }
    let next = AVAudioEngine(), id = UUID()
    let output = AVAudioPlayerNode(), speed = AVAudioUnitTimePitch()
    next.attach(output); next.attach(speed)
    next.connect(output, to: speed, format: nil)
    next.connect(speed, to: next.mainMixerNode, format: nil)
    if canCapture {
      let input = next.inputNode
      try input.setVoiceProcessingEnabled(true)
      if #available(iOS 17.0, *) {
        input.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .min)
      }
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
    }
    engine = next; player = output; self.speed = speed; duplex = canCapture
    try next.start()
  }
  private func releaseIdleEngine() {
    captureLock.lock()
    let idle = captureId == nil && playbackId == nil
    if idle { engineId = nil }
    captureLock.unlock()
    if idle {
      if let engine = engine {
        if duplex { engine.inputNode.removeTap(onBus: 0) }
        engine.stop()
      }
      engine = nil; player = nil; speed = nil; duplex = false
    }
  }
  private func interruption(_ notification: Notification) {
    guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
          let kind = AVAudioSession.InterruptionType(rawValue: raw) else { return }
    if kind == .began {
      interrupted = playbackId != nil
      player?.pause()
    } else if interrupted {
      interrupted = false
      let rawOptions = notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
      guard AVAudioSession.InterruptionOptions(rawValue: rawOptions).contains(.shouldResume) else {
        stopPlayback(); return
      }
      do {
        try ensureEngine()
        player?.play()
      } catch {
        let pending = playbackPromise; playbackPromise = nil
        stopPlayback(); pending?.reject("audio_playback", "Playback could not resume.")
      }
    }
  }
  private func releaseSpeaker() {
    try? AVAudioSession.sharedInstance().overrideOutputAudioPort(.none)
  }
  private func stopPlayback() {
    // stop() also triggers the node's completion; invalidate ownership first.
    playbackId = nil; interrupted = false
    let pending = playbackPromise; playbackPromise = nil
    player?.stop()
    releaseIdleEngine()
    pending?.resolve("cancelled")
  }
}
