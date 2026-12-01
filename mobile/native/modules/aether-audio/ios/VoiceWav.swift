import Foundation

// The local service returns PCM16 WAV. Parse bounded chunks in RAM; no temp audio files.
// Reads a WAV file's header and samples.
struct VoiceWav {
  let sampleRate: Double
  let samples: [Float]
  enum Invalid: Error { case wav }

  init(_ data: Data) throws {
    let bytes = [UInt8](data)
    func u16(_ at: Int) -> Int { Int(bytes[at]) | Int(bytes[at + 1]) << 8 }
    func u32(_ at: Int) -> Int { u16(at) | u16(at + 2) << 16 }
    func tag(_ at: Int) -> String { String(bytes: bytes[at..<at + 4], encoding: .ascii) ?? "" }
    guard bytes.count >= 44, bytes.count <= 16 * 1024 * 1024,
          tag(0) == "RIFF", tag(8) == "WAVE", u32(4) + 8 == bytes.count else { throw Invalid.wav }
    var offset = 12, rate = 0, channels = 0, pcm: Range<Int>?
    while offset + 8 <= bytes.count {
      let size = u32(offset + 4), start = offset + 8
      guard size <= bytes.count - start else { throw Invalid.wav }
      if tag(offset) == "fmt " {
        guard size >= 16, u16(start) == 1, u16(start + 14) == 16 else { throw Invalid.wav }
        channels = u16(start + 2); rate = u32(start + 4)
        guard (1...2).contains(channels), (8000...96000).contains(rate),
              u16(start + 12) == channels * 2 else { throw Invalid.wav }
      } else if tag(offset) == "data" {
        guard pcm == nil else { throw Invalid.wav }
        pcm = start..<start + size
      }
      offset = start + size + size % 2
    }
    guard rate > 0, channels > 0, let pcm = pcm, !pcm.isEmpty,
          pcm.count % (channels * 2) == 0 else { throw Invalid.wav }
    var decoded = [Float](); decoded.reserveCapacity(pcm.count / (channels * 2))
    for at in stride(from: pcm.lowerBound, to: pcm.upperBound, by: channels * 2) {
      var value: Float = 0
      for channel in 0..<channels {
        value += Float(Int16(bitPattern: UInt16(u16(at + channel * 2)))) / 32768
      }
      decoded.append(value / Float(channels))
    }
    sampleRate = Double(rate); samples = decoded
  }
}
