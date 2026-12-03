import Foundation
import AVFoundation

@main struct VoiceWavTests {
  static func main() throws {
    func wav(_ samples: [Int16], channels: UInt16 = 1, metadata: Bool = false, rate: UInt32 = 44100) -> Data {
      var data = Data()
      func tag(_ text: String) { data.append(contentsOf: text.utf8) }
      func word(_ value: UInt16) { data.append(UInt8(value & 255)); data.append(UInt8(value >> 8)) }
      func number(_ value: UInt32) { word(UInt16(value & 65535)); word(UInt16(value >> 16)) }
      tag("RIFF"); number(UInt32(36 + samples.count * 2 + (metadata ? 10 : 0))); tag("WAVE")
      tag("fmt "); number(16); word(1); word(channels); number(rate)
      number(rate * UInt32(channels) * 2); word(channels * 2); word(16)
      if metadata { tag("JUNK"); number(1); data.append(contentsOf: [42, 0]) }
      tag("data"); number(UInt32(samples.count * 2))
      samples.forEach { word(UInt16(bitPattern: $0)) }
      return data
    }
    let mono = try VoiceWav(wav([-32768, 0, 16384, 32767], metadata: true))
    precondition(mono.sampleRate == 44100 && mono.samples.count == 4)
    precondition(mono.samples[0] == -1 && mono.samples[2] == 0.5 && mono.samples[3] > 0.99)
    let stereo = try VoiceWav(wav([16384, -16384, 16384, 16384], channels: 2))
    precondition(stereo.samples == [0, 0.5])
    let long = try VoiceWav(wav(Array(repeating: 1000, count: 44100 * 20)))
    precondition(long.samples.count == 882000, "Do not truncate long speech")
    let valid = wav([1, 2, 3])
    for length in [0, 4, 12, 20, valid.count - 1] {
      do { _ = try VoiceWav(valid.prefix(length)); fatalError("Accepted truncated WAV") }
      catch VoiceWav.Invalid.wav { }
    }
    var invalid = valid; invalid[20] = 3
    do { _ = try VoiceWav(invalid); fatalError("Accepted unsupported WAV format") }
    catch VoiceWav.Invalid.wav { }
    // Exercise the actual playback graph, not just the WAV parser. Successive
    // WAVs at different rates must not rewire a running TimePitch audio unit.
    let engine = AVAudioEngine(), player = AVAudioPlayerNode(), speed = AVAudioUnitTimePitch()
    VoicePlayback.connect(engine, player, speed)
    try engine.enableManualRenderingMode(.offline, format: VoicePlayback.format, maximumFrameCount: 1024)
    try engine.start()
    let render = AVAudioPCMBuffer(pcmFormat: VoicePlayback.format, frameCapacity: 1024)!
    for rate in [UInt32(16000), 24000, 44100, 48000] {
      let signal = (0..<Int(rate)).map { Int16(sin(Double($0) * 2 * .pi * 440 / Double(rate)) * 12000) }
      let converted = try VoicePlayback.buffer(VoiceWav(wav(signal, rate: rate)))
      precondition(converted.format.sampleRate == 48000)
      precondition(abs(Int(converted.frameLength) - 48000) < 256, "Resampling must preserve full duration")
      player.scheduleBuffer(converted)
      player.play()
      var energy: Float = 0
      for _ in 0..<60 {
        let status = try engine.renderOffline(1024, to: render)
        if status == .success, let samples = render.floatChannelData?[0] {
          for i in 0..<Int(render.frameLength) { energy += abs(samples[i]) }
        }
      }
      precondition(energy > 100, "Graph must render audible PCM at every input rate")
      player.stop()
    }
    // Interrupt a real graph mid-buffer and resume its unplayed tail. This
    // exercises the same PCM slicing used after an iOS hardware reconfiguration.
    let full = try VoicePlayback.buffer(VoiceWav(wav(Array(repeating: 12000, count: 48000 * 2), rate: 48000)))
    player.scheduleBuffer(full); player.play()
    for _ in 0..<12 { _ = try engine.renderOffline(1024, to: render) }
    engine.stop(); player.stop()
    let tail = try VoicePlayback.remaining(full, from: 12000)
    precondition(tail.frameLength == full.frameLength - 12000)
    precondition(tail.floatChannelData![0][Int(tail.frameLength) - 1] == full.floatChannelData![0][Int(full.frameLength) - 1])
    try engine.start(); player.scheduleBuffer(tail); player.play()
    var resumedEnergy: Float = 0
    for _ in 0..<100 {
      if try engine.renderOffline(1024, to: render) == .success {
        for i in 0..<Int(render.frameLength) { resumedEnergy += abs(render.floatChannelData![0][i]) }
      }
    }
    precondition(resumedEnergy > 10000, "Hardware restart must preserve the remaining speech")
    player.stop(); engine.stop()
    print("Voice recovery checks passed: stopped graph restarts and renders the remaining audio")
    print("Voice graph checks passed: running TimePitch graph, 16/24/44.1/48 kHz WAVs, duration and rendered energy")
    print("Voice WAV checks passed: PCM, stereo, metadata, 20s playback buffer, truncated/unsupported data")
  }
}
