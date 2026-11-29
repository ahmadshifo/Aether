import ExpoModulesCore
import AVFoundation

// Capture and playback share a voice-processing graph, including its echo
// reference. AVAudioPlayer outside that graph was treated as "other audio".
public class AetherAudioModule: Module {
  // AVAudioSession activation and engine changes can block. Serialize all graph
  // ownership here, never on the UI thread or inside Apple's notification queue.
  private let audioQueue = DispatchQueue(label: "aether.audio", qos: .userInitiated)
  private var engine: AVAudioEngine?
  private var player: AVAudioPlayerNode?
  private var speed: AVAudioUnitTimePitch?
  private var duplex = false
  private var playbackId: String?
  private var playbackPromise: Promise?
  private var interruptionObserver: NSObjectProtocol?
  private var configurationObserver: NSObjectProtocol?
  private var configurationId = UUID()
  private var recovery: DispatchWorkItem?
  private var recoveryCount = 0
  private var recoveryWindow = Date.distantPast
  private var playbackBuffer: AVAudioPCMBuffer?
  private var playbackCursor: AVAudioFrameCount = 0
  private var scheduleOffset: AVAudioFrameCount = 0
  private var scheduleId = UUID()
  private var progressTimer: DispatchSourceTimer?
  private var interrupted = false
  private let captureLock = NSLock()
  private var captureId: String?
  private var engineId: UUID?

  public func definition() -> ModuleDefinition {
    Name("AetherAudio")
    Events("audio", "captureError", "playbackStarted")
    OnCreate {
      self.interruptionObserver = NotificationCenter.default.addObserver(
        forName: AVAudioSession.interruptionNotification, object: nil, queue: nil
      ) { [weak self] notification in
        // Copy scalar values while the system callback owns the notification.
        // Never defer its Any/object/userInfo storage onto another queue.
        guard let type = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt else { return }
        let options = notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
        self?.audioQueue.async { [weak self] in
          self?.interruption(type: type, options: options)
        }
      }
    }
    AsyncFunction("routeSpeaker") { (enabled: Bool) in
      let session = AVAudioSession.sharedInstance()
      if enabled {
        try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth])
        try session.setActive(true)
      }
      try session.overrideOutputAudioPort(enabled ? .speaker : .none)
    }.runOnQueue(audioQueue)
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
    }.runOnQueue(audioQueue)
    AsyncFunction("stopCapture") { self.stopCapture() }.runOnQueue(audioQueue)
    AsyncFunction("play") { (base64: String, rate: Double, playbackId: String, promise: Promise) in
      self.stopPlayback()
      do {
        guard let data = Data(base64Encoded: base64), data.count <= 16 * 1024 * 1024 else {
          promise.reject("audio_data", "Invalid WAV response."); return
        }
        let wav = try VoiceWav(data)
        let buffer = try VoicePlayback.buffer(wav)
        try self.ensureEngine()
        guard let speed = self.speed else { throw VoiceWav.Invalid.wav }
        speed.rate = Float(max(0.5, min(1.55, rate)))
        self.playbackId = playbackId; self.playbackPromise = promise
        self.playbackBuffer = buffer; self.playbackCursor = 0
        try self.schedulePlayback()
        self.sendEvent("playbackStarted", ["playback_id": playbackId])
      } catch {
        self.playbackPromise = nil
        self.stopPlayback()
        promise.reject("audio_playback", "WAV playback could not start.")
      }
    }.runOnQueue(audioQueue)
    AsyncFunction("stopPlayback") { self.stopPlayback() }.runOnQueue(audioQueue)
    OnAppEntersBackground {
      self.audioQueue.async { self.stopCapture(); self.stopPlayback(); self.releaseSpeaker() }
    }
    OnDestroy {
      self.audioQueue.async { self.stopCapture(); self.stopPlayback(); self.releaseSpeaker() }
      if let observer = self.interruptionObserver { NotificationCenter.default.removeObserver(observer) }
      self.interruptionObserver = nil
    }
  }

  private func stopCapture() {
    captureLock.lock(); captureId = nil; captureLock.unlock()
    releaseIdleEngine()
  }
  private func ensureEngine() throws {
    if engine?.isRunning == true && !interrupted { return }
    let session = AVAudioSession.sharedInstance()
    let canCapture = session.recordPermission == .granted
    if canCapture {
      try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth])
    } else {
      try session.setCategory(.playback, mode: .spokenAudio)
    }
    try session.setActive(true)
    // A new explicit start may follow a missed interruption-ended notification.
    // Clear the old latch only after iOS actually accepts audio activation.
    interrupted = false
    if let engine = engine { try engine.start(); return }
    let next = AVAudioEngine(), id = UUID()
    let output = AVAudioPlayerNode(), speed = AVAudioUnitTimePitch()
    if canCapture {
      let input = next.inputNode
      try input.setVoiceProcessingEnabled(true)
      if #available(iOS 17.0, *) {
        input.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .min)
      }
      try installCaptureTap(next, id: id)
    }
    VoicePlayback.connect(next, output, speed)
    engine = next; player = output; self.speed = speed; duplex = canCapture
    configurationId = id
    configurationObserver = NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange, object: next, queue: nil
    ) { [weak self] _ in
      // Build 20 crashed when a queued callback read notification.object after
      // engine teardown. Filter at registration; queue only our generation ID.
      // Never retain the notification or tear down the engine in its callback.
      self?.audioQueue.async { [weak self] in
        guard let self = self, self.configurationId == id,
              self.engine?.isRunning == false else { return }
        self.recoverConfiguration()
      }
    }
    try next.start()
    progressTimer?.cancel()
    let timer = DispatchSource.makeTimerSource(queue: audioQueue)
    timer.schedule(deadline: .now() + 0.1, repeating: 0.1)
    timer.setEventHandler { [weak self] in
      guard let self = self, !self.interrupted, self.recovery == nil else { return }
      if self.engine?.isRunning != true { self.recoverConfiguration(); return }
      if let time = self.player?.lastRenderTime, let played = self.player?.playerTime(forNodeTime: time), played.sampleTime > 0 {
        self.playbackCursor = min(self.playbackBuffer?.frameLength ?? 0,
          self.scheduleOffset + AVAudioFrameCount(min(played.sampleTime, Int64(UInt32.max - self.scheduleOffset))))
      }
    }
    progressTimer = timer
    timer.resume()
  }
  private func installCaptureTap(_ engine: AVAudioEngine, id: UUID) throws {
      let input = engine.inputNode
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
  private func schedulePlayback() throws {
    guard let buffer = playbackBuffer, let player = player, let playbackId = playbackId else { return }
    let id = UUID(); scheduleId = id; scheduleOffset = playbackCursor
    let remaining = try VoicePlayback.remaining(buffer, from: playbackCursor)
    player.scheduleBuffer(remaining, completionCallbackType: .dataPlayedBack) { [weak self] _ in
      self?.audioQueue.async { [weak self] in
        guard let self = self, self.playbackId == playbackId, self.scheduleId == id else { return }
        // iOS also invokes completion when a configuration change stops the
        // graph. That must resume audio, never advance the session as "done".
        guard self.engine?.isRunning == true, self.recovery == nil, !self.interrupted else {
          self.recoverConfiguration(); return
        }
        let pending = self.playbackPromise
        self.playbackPromise = nil; self.playbackId = nil; self.playbackBuffer = nil
        self.player?.stop(); self.releaseIdleEngine(); pending?.resolve("done")
      }
    }
    player.play()
  }
  private func recoverConfiguration() {
    guard let engine = engine, !interrupted, recovery == nil else { return }
    captureLock.lock(); let capturing = captureId != nil; captureLock.unlock()
    guard capturing || playbackId != nil else { releaseIdleEngine(); return }
    if Date().timeIntervalSince(recoveryWindow) > 10 { recoveryWindow = Date(); recoveryCount = 0 }
    recoveryCount += 1
    if recoveryCount > 4 { failAudio(); return }
    NSLog("Aether audio: recovering hardware configuration (%d)", recoveryCount)
    scheduleId = UUID()
    // Keep a short overlap after an unexpected hardware stop so no word is lost.
    if let buffer = playbackBuffer {
      playbackCursor = min(playbackCursor, buffer.frameLength)
      playbackCursor = playbackCursor > 12000 ? playbackCursor - 12000 : 0
    }
    player?.stop()
    let work = DispatchWorkItem { [weak self, weak engine] in
      guard let self = self, let engine = engine, self.engine === engine else { return }
      self.recovery = nil
      do {
        engine.stop()
        if self.duplex {
          engine.inputNode.removeTap(onBus: 0)
          try self.installCaptureTap(engine, id: UUID())
        }
        try AVAudioSession.sharedInstance().setActive(true)
        try engine.start()
        try self.schedulePlayback()
      } catch { self.failAudio() }
    }
    recovery = work
    audioQueue.asyncAfter(deadline: .now() + 0.25, execute: work)
  }
  private func failAudio() {
    let pending = playbackPromise; playbackPromise = nil
    captureLock.lock(); let failedCapture = captureId; captureId = nil; captureLock.unlock()
    stopPlayback(); releaseIdleEngine()
    pending?.reject("audio_playback", "The audio device could not recover.")
    if let id = failedCapture { sendEvent("captureError", ["capture_id": id]) }
  }
  private func releaseIdleEngine() {
    captureLock.lock()
    let idle = captureId == nil && playbackId == nil
    if idle { engineId = nil }
    captureLock.unlock()
    if idle {
      // Invalidate already-queued callbacks before releasing this engine. A late
      // event from it must not operate on a subsequent session's graph.
      configurationId = UUID()
      if let observer = configurationObserver { NotificationCenter.default.removeObserver(observer) }
      configurationObserver = nil
      recovery?.cancel(); recovery = nil
      progressTimer?.cancel(); progressTimer = nil
      if let engine = engine {
        if duplex { engine.inputNode.removeTap(onBus: 0) }
        engine.stop()
      }
      engine = nil; player = nil; speed = nil; duplex = false
    }
  }
  private func interruption(type: UInt, options: UInt) {
    guard let kind = AVAudioSession.InterruptionType(rawValue: type) else { return }
    if kind == .began {
      interrupted = true
      player?.pause()
    } else if interrupted {
      interrupted = false
      guard AVAudioSession.InterruptionOptions(rawValue: options).contains(.shouldResume) else {
        failAudio(); return
      }
      recoverConfiguration()
    }
  }
  private func releaseSpeaker() {
    try? AVAudioSession.sharedInstance().overrideOutputAudioPort(.none)
  }
  private func stopPlayback() {
    // stop() also triggers the node's completion; invalidate ownership first.
    playbackId = nil; playbackBuffer = nil; playbackCursor = 0; scheduleId = UUID()
    let pending = playbackPromise; playbackPromise = nil
    player?.stop()
    releaseIdleEngine()
    pending?.resolve("cancelled")
  }
}
