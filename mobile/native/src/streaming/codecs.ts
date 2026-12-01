// iPhone's hardware H.264 encoder can exceed MediaMTX's 50-NALU access-unit
// limit, dropping whole frames. VP8 is supported by WebRTC and our RTSP reader.
// Keep the remaining advertised codecs as fallback; never invent capabilities.
// Puts VP8 first in the video codec list. Used by camera.tsx nativePublisher.
export function preferVP8<T extends { mimeType: string }>(getCapabilities: (() => { codecs: T[] } | null) | undefined, setPreferences: ((codecs: T[]) => void) | undefined) {
  try {
    const codecs = getCapabilities?.()?.codecs;
    if (!codecs || !setPreferences) return;
    const preferred = codecs.filter(codec => codec.mimeType.toLowerCase() === 'video/vp8');
    if (preferred.length) setPreferences([...preferred, ...codecs.filter(codec => codec.mimeType.toLowerCase() !== 'video/vp8')]);
  } catch { /* Older devices may omit or reject the optional codec capability API. */ }
}
