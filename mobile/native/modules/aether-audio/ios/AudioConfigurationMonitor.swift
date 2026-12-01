import Foundation
import AVFoundation

// Configuration notifications can outlive their engine's callback. Forward an
// owned action, never Notification.object/userInfo or an engine reference. The
// module creates and invalidates this monitor on its serial audio queue.
// Watches for audio configuration changes. Used by AetherAudioModule.
final class AudioConfigurationMonitor: @unchecked Sendable {
  private let center: NotificationCenter
  private let lock = NSLock()
  private var active = true
  private var observer: NSObjectProtocol?

  init(engine: AVAudioEngine, queue: DispatchQueue,
       center: NotificationCenter = .default, changed: @escaping @Sendable () -> Void) {
    self.center = center
    observer = center.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil) { [weak self] _ in
      // Return to Apple's notification queue immediately. Engine teardown in the
      // callback itself can deadlock, and deferred access to its object crashed.
      queue.async { [weak self] in
        guard let self = self else { return }
        self.lock.lock(); let active = self.active; self.lock.unlock()
        if active { changed() }
      }
    }
  }

  // Stops watching.
  func invalidate() {
    lock.lock()
    active = false
    let previous = observer
    observer = nil
    lock.unlock()
    if let previous = previous { center.removeObserver(previous) }
  }

  deinit { invalidate() }
}
