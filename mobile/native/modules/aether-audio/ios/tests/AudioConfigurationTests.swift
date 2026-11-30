import Foundation
import AVFoundation

private final class Counter: @unchecked Sendable {
  private let lock = NSLock()
  private var value = 0
  var count: Int { lock.lock(); defer { lock.unlock() }; return value }
  func increment() { lock.lock(); value += 1; lock.unlock() }
}
private final class Payload: NSObject {}

@main struct AudioConfigurationTests {
  static func main() {
    let center = NotificationCenter(), queue = DispatchQueue(label: "aether.audio.notification.tests")
    let engine = AVAudioEngine(), other = AVAudioEngine(), calls = Counter()
    let monitor = AudioConfigurationMonitor(engine: engine, queue: queue, center: center) {
      dispatchPrecondition(condition: .onQueue(queue))
      calls.increment()
    }

    // Hold the consumer until after the producer's autorelease pool has drained.
    // Capturing the raw notification would incorrectly keep its payload alive.
    queue.suspend()
    weak var releasedPayload: Payload?
    autoreleasepool {
      let payload = Payload()
      releasedPayload = payload
      center.post(name: .AVAudioEngineConfigurationChange, object: engine, userInfo: ["payload": payload])
    }
    precondition(releasedPayload == nil, "Queued work must not retain notification data")
    precondition(calls.count == 0, "Do not run graph operations inside the system callback")
    queue.resume(); queue.sync {}
    precondition(calls.count == 1, "Deliver a live engine event on the audio queue")

    center.post(name: .AVAudioEngineConfigurationChange, object: other)
    queue.sync {}
    precondition(calls.count == 1, "Ignore other engines, including system speech recognition")

    queue.suspend()
    center.post(name: .AVAudioEngineConfigurationChange, object: engine)
    monitor.invalidate(); monitor.invalidate()
    queue.resume(); queue.sync {}
    precondition(calls.count == 1, "Retiring an engine must cancel its queued callbacks")

    // Exercise repeated start/stop cycles with delayed notifications. Old work
    // must not recover a subsequent engine, nor keep a retired monitor alive.
    let stale = Counter(), current = Counter()
    queue.suspend()
    for _ in 0..<200 {
      var retired: AudioConfigurationMonitor? = AudioConfigurationMonitor(engine: engine, queue: queue, center: center) { stale.increment() }
      let monitorWasReleased = { [weak retired] in retired == nil }
      center.post(name: .AVAudioEngineConfigurationChange, object: engine)
      retired = nil
      precondition(monitorWasReleased(), "Observer must not form a retain cycle")
    }
    let replacement = AudioConfigurationMonitor(engine: other, queue: queue, center: center) { current.increment() }
    center.post(name: .AVAudioEngineConfigurationChange, object: engine)
    center.post(name: .AVAudioEngineConfigurationChange, object: other)
    queue.resume(); queue.sync {}
    precondition(stale.count == 0 && current.count == 1, "Only the replacement engine may recover")
    replacement.invalidate()
    print("Audio notification checks passed: payload lifetime, queue isolation, engine filtering, cancellation, 200 retired observers")
  }
}
