import AVFoundation

// Keep one format for the entire running graph. Changing a TimePitch connection
// from 48 kHz to a WAV's rate after engine.start raises a Core Audio exception.
// Helpers to play a WAV at a speed. Used by AetherAudioModule.
enum VoicePlayback {
  static let format = AVAudioFormat(standardFormatWithSampleRate: 48000, channels: 1)!

  // Connects the player and speed nodes.
  static func connect(_ engine: AVAudioEngine, _ player: AVAudioPlayerNode, _ speed: AVAudioUnitTimePitch) {
    engine.attach(player); engine.attach(speed)
    engine.connect(player, to: speed, format: format)
    engine.connect(speed, to: engine.mainMixerNode, format: format)
  }

  // WAV -> audio buffer.
  static func buffer(_ wav: VoiceWav) throws -> AVAudioPCMBuffer {
    guard let inputFormat = AVAudioFormat(standardFormatWithSampleRate: wav.sampleRate, channels: 1),
          let input = AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: AVAudioFrameCount(wav.samples.count)),
          let channel = input.floatChannelData?[0] else { throw VoiceWav.Invalid.wav }
    input.frameLength = input.frameCapacity
    wav.samples.withUnsafeBufferPointer { samples in
      if let source = samples.baseAddress { channel.update(from: source, count: samples.count) }
    }
    if wav.sampleRate == format.sampleRate { return input }
    let capacity = AVAudioFrameCount(ceil(Double(input.frameLength) * format.sampleRate / wav.sampleRate) + 256)
    guard let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity),
          let converter = AVAudioConverter(from: inputFormat, to: format) else { throw VoiceWav.Invalid.wav }
    converter.primeMethod = .none
    var supplied = false
    var error: NSError?
    let status = converter.convert(to: output, error: &error) { _, inputStatus in
      if supplied { inputStatus.pointee = .endOfStream; return nil }
      supplied = true; inputStatus.pointee = .haveData; return input
    }
    guard error == nil, status != .error, output.frameLength > 0 else { throw VoiceWav.Invalid.wav }
    return output
  }

  // The part of a buffer not played yet.
  static func remaining(_ buffer: AVAudioPCMBuffer, from offset: AVAudioFrameCount) throws -> AVAudioPCMBuffer {
    guard offset < buffer.frameLength,
          let result = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: buffer.frameLength - offset),
          let source = buffer.floatChannelData?[0], let target = result.floatChannelData?[0] else { throw VoiceWav.Invalid.wav }
    result.frameLength = result.frameCapacity
    target.update(from: source.advanced(by: Int(offset)), count: Int(result.frameLength))
    return result
  }
}
