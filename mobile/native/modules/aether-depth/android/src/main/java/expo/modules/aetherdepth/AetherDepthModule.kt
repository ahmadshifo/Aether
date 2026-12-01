package expo.modules.aetherdepth

import android.os.Handler
import android.os.Looper
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.common.LifecycleState
import com.google.ar.core.ArCoreApk
import com.oney.WebRTCModule.AetherDepthStream
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

// Android depth camera module (ARCore). Used by platform/depthCamera.ts.
class AetherDepthModule : Module() {
  private val streams = AetherDepthStream()
  private val ui = Handler(Looper.getMainLooper())
  private var canRequestInstall = true
  private val generation = AtomicLong()
  private var installer: Promise? = null
  private val installerTimeout = Runnable { takeInstaller()?.resolve(null) }
  // ARCore support does not change while the app runs. It is checked once when the module
  // starts, so opening the camera no longer waits up to 2.5 s for Play Services every time.
  @Volatile private var arSupported: Boolean? = null

  // Checks once if ARCore is supported.
  private fun warmUpAvailability() {
    val context = appContext.reactContext ?: return
    try {
      ArCoreApk.getInstance().checkAvailabilityAsync(context) { availability ->
        if (!availability.isTransient) arSupported = availability.isSupported
      }
    } catch (_: Exception) { /* open() still checks if this fails */ }
  }

  // The waiting ARCore install request.
  private fun takeInstaller(): Promise? {
    val pending = installer
    installer = null
    ui.removeCallbacks(installerTimeout)
    return pending
  }

  // Opens the depth camera, or falls back.
  private fun open(promise: Promise) {
    val context = appContext.reactContext as? ReactApplicationContext
    val activity = appContext.currentActivity
    val attempt = generation.incrementAndGet()
    if (context == null || activity == null || activity.isFinishing || activity.isDestroyed || installer != null) {
      promise.resolve(null)
      return
    }
    val ar = ArCoreApk.getInstance()
    // Runs on the UI thread once ARCore support is known.
    // Continues once support is known.
    fun proceed(supported: Boolean) {
      if (!supported || generation.get() != attempt || activity.isFinishing ||
          activity.isDestroyed || context.lifecycleState != LifecycleState.RESUMED) {
        promise.resolve(null)
        return
      }
      try {
        if (ar.requestInstall(activity, canRequestInstall) == ArCoreApk.InstallStatus.INSTALL_REQUESTED) {
          canRequestInstall = false
          // Google's installer temporarily covers our activity. Keep the existing
          // request until foreground resumes; opening the fallback camera here
          // would race the installer and lose the first depth-capable session.
          installer = promise
          ui.postDelayed(installerTimeout, 60_000)
        } else streams.open(context) { info -> promise.resolve(info) }
      } catch (_: Exception) {
        promise.resolve(null)
      }
    }
    // Already known from the start-up check: no waiting.
    arSupported?.let { proceed(it); return }
    // The availability check may query Play Services on a first install. Keep the
    // ordinary camera usable offline if it takes too long.
    var waiting = true
    val timeout = Runnable {
      waiting = false
      promise.resolve(null)
    }
    ui.postDelayed(timeout, 2500)
    ar.checkAvailabilityAsync(activity) { availability ->
      if (!availability.isTransient) arSupported = availability.isSupported
      ui.post {
        if (!waiting) return@post
        waiting = false
        ui.removeCallbacks(timeout)
        proceed(availability.isSupported)
      }
    }
  }

  // The functions JavaScript can use: open, read, snapshot, release.
  override fun definition() = ModuleDefinition {
    Name("AetherDepth")

    OnCreate { warmUpAvailability() }

    AsyncFunction("open") { promise: Promise ->
      ui.post { open(promise) }
      Unit
    }
    Function("cancelOpen") {
      generation.incrementAndGet()
      ui.post { takeInstaller()?.resolve(null) }
      streams.cancelOpening()
    }

    Function("read") { streamId: String -> streams.read(streamId) }
    AsyncFunction("snapshot") { streamId: String, promise: Promise ->
      // WebRTC can dispose its EGL handler while a snapshot is queued. Bound the
      // promise independently of that handler, including during stream release.
      val completed = AtomicBoolean()
      val timeout = Runnable { if (completed.compareAndSet(false, true)) promise.resolve(null) }
      ui.postDelayed(timeout, 2000)
      streams.snapshot(streamId) { value ->
        if (completed.compareAndSet(false, true)) {
          ui.removeCallbacks(timeout)
          promise.resolve(value)
        }
      }
    }

    OnActivityEntersBackground { generation.incrementAndGet(); streams.release() }
    OnActivityEntersForeground { ui.post { takeInstaller()?.let(::open) }; Unit }
    OnDestroy {
      generation.incrementAndGet()
      ui.post { takeInstaller()?.resolve(null) }
      streams.release()
    }
  }
}
