import React, { useSyncExternalStore } from 'react';
import { CameraView, Camera } from 'expo-camera';
import { StyleSheet } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import { loadRtc } from './capabilities';
import { openDepthCamera } from './depthCamera';
import { nativeFetch } from './network';
import { duringPermission } from './permissions';
import type { CameraHandle } from '../session/controller';
import { WhipPublisher, type Peer, type Transport } from '../streaming/whip';
import { RecoveringPublisher } from '../streaming/recovery';
import { preferVP8 } from '../streaming/codecs';

// ---------- Expo Go camera (preview builds) ----------

// Camera for Expo Go, where WebRTC is not available.
export class GoCamera {
  private active = false;
  private listeners = new Set<() => void>();
  private view: CameraView | null = null;
  private ready?: () => void;
  private failed?: () => void;

  // True while the camera is shown.
  getSnapshot = () => this.active;

  // Lets React re-render on changes.
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };

  // Connects the on-screen camera view.
  attach = (view: CameraView | null) => { this.view = view; };

  // Camera view is ready.
  onReady = () => this.ready?.();

  // Camera view failed.
  onError = () => this.failed?.();

  // Shows or hides the camera.
  private show(value: boolean) { this.active = value; this.listeners.forEach(fn => fn()); }

  // Opens the camera for a session.
  acquire = async (signal: AbortSignal): Promise<CameraHandle> => {
    if (!(await duringPermission(() => Camera.requestCameraPermissionsAsync(), signal)).granted || signal.aborted) throw Error('camera_denied');
    let released = false;
    const release = () => { if (released) return; released = true; this.show(false); this.view = null; };
    await new Promise<void>((resolve, reject) => {
      const finish = (ok: boolean) => { clearTimeout(timer); signal.removeEventListener('abort', abort); this.ready = undefined; this.failed = undefined; if (ok) resolve(); else { release(); reject(Error('camera_denied')); } };
      const abort = () => finish(false);
      const timer = setTimeout(abort, 15000);
      this.ready = () => finish(true); this.failed = abort; signal.addEventListener('abort', abort, { once: true }); this.show(true);
    });
    if (signal.aborted) { release(); throw Error('cancelled'); }
    return { release, snapshot: async () => {
      if (released || !this.view) return;
      const capturedAt = new Date().toISOString();
      const image = await this.view.takePictureAsync({ quality: 0.5, shutterSound: false });
      if (!image) return;
      if (released || signal.aborted) { await FileSystem.deleteAsync(image.uri, { idempotent: true }).catch(() => {}); return; }
      return { uri: image.uri, capturedAt };
    } };
  };
}

// The Expo Go camera on screen.
export function GoCameraPreview({ camera }: { camera: GoCamera }) {
  const active = useSyncExternalStore(camera.subscribe, camera.getSnapshot);
  return active ? <CameraView ref={camera.attach} style={StyleSheet.absoluteFill} facing="back" mode="picture" onCameraReady={camera.onReady} onMountError={camera.onError} /> : null;
}
let acquiring: Promise<void> = Promise.resolve();

// ---------- real camera (dev build) ----------

// Opens the back camera (with depth when supported) for WebRTC. Used by Account.tsx.
export function nativeCamera(signal: AbortSignal): Promise<CameraHandle> {
  const next = acquiring.then(async () => {
    if (signal.aborted) throw Error('cancelled');
    const rtc = loadRtc();
    const depth = await openDepthCamera(rtc, signal);
    const stream = depth?.stream ?? await duringPermission(() => rtc.mediaDevices.getUserMedia({
      audio: false, video: { facingMode: 'environment', width: 1280, height: 720, frameRate: 15 },
    }), signal);
    let released = false;
    const video = stream.getVideoTracks()[0];
    let ended: (() => void) | undefined;
    const release = () => {
      if (released) return;
      released = true;
      if (ended) video?.removeEventListener('ended', ended);
      signal.removeEventListener('abort', release);
      try { stream.getTracks().forEach(track => track.stop()); } finally { stream.release(); }
    };
    if (signal.aborted) { release(); throw Error('cancelled'); }
    signal.addEventListener('abort', release, { once: true });
    const camera = { url: stream.toURL(), release, stream, onEnded(listener: () => void) {
      if (released || !video) return;
      ended = listener;
      if (video.readyState === 'ended') listener();
      else video.addEventListener('ended', listener);
    } };
    if (!depth) return camera;
    return {
      ...camera,
      readDepth: () => released ? null : depth.readDepth(),
      depthSnapshot: async () => {
        if (released) return null;
        const snapshot = await depth.depthSnapshot();
        return released ? null : snapshot;
      },
    };
  });
  acquiring = next.then(() => {}, () => {});
  return next;
}

// Sends the camera to the video server (WHIP) with reconnects. Used by controller.ts.
export function nativePublisher(camera: CameraHandle, endpoint: string, state: (value: Transport) => void, authorize?: () => Promise<string>) {
  const rtc = loadRtc(), stream = (camera as CameraHandle & { stream: import('react-native-webrtc').MediaStream }).stream;
  const track = stream?.getVideoTracks()[0]; if (!track) throw Error('camera_unavailable');
  return new RecoveringPublisher(update => {
    const peer = new rtc.RTCPeerConnection({ iceServers: [] });
    try {
      const transceiver = peer.addTransceiver(track, { direction: 'sendonly', streams: [stream] });
      preferVP8(() => rtc.RTCRtpSender.getCapabilities?.('video'), codecs => transceiver.setCodecPreferences?.(codecs));
    } catch (error) { peer.close(); throw error; }
    const publisher = new WhipPublisher(peer as unknown as Peer, update, nativeFetch, undefined, undefined, authorize);
    return { start: async () => {
      try { await publisher.start(endpoint); }
      catch (error) {
        if (__DEV__) console.warn('Aether stream attempt failed', new URL(endpoint).origin, error instanceof Error ? error.message : String(error));
        throw error;
      }
    }, stop: () => publisher.stop() };
  }, state);
}

// The live camera preview on the assistant screen.
export function RtcPreview({ url }: { url: string }) {
  const { RTCView } = loadRtc();
  return <RTCView streamURL={url} objectFit="cover" mirror={false} style={StyleSheet.absoluteFill} />;
}
