import Foundation

@main struct VoiceWavTests {
  static func main() throws {
    func wav(_ samples: [Int16], channels: UInt16 = 1, metadata: Bool = false) -> Data {
      var data = Data()
      func tag(_ text: String) { data.append(contentsOf: text.utf8) }
      func word(_ value: UInt16) { data.append(UInt8(value & 255)); data.append(UInt8(value >> 8)) }
      func number(_ value: UInt32) { word(UInt16(value & 65535)); word(UInt16(value >> 16)) }
      tag("RIFF"); number(UInt32(36 + samples.count * 2 + (metadata ? 10 : 0))); tag("WAVE")
      tag("fmt "); number(16); word(1); word(channels); number(44100)
      number(44100 * UInt32(channels) * 2); word(channels * 2); word(16)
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
    print("Voice WAV checks passed: PCM, stereo, metadata, 20s playback buffer, truncated/unsupported data")
  }
}
