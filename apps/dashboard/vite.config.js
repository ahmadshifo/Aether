import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Member 2: dashboard on :5174; /api/v1/auth is forwarded to the AI backend so the login cookie is same-origin,
// /api/v1/streams to the AI backend (which stream this account's phone is publishing),
// /api/v1/voice to the authenticated AI backend proxy for local WAV speech, and /api/v1/media for the
// short watch key MediaMTX asks for. MediaMTX's own stream list is not forwarded: it named every account's session.
const proxy = {
  '/api/v1/auth': 'http://localhost:8002',
  '/api/v1/streams': 'http://localhost:8002',
  // AI history (the AI backend) and evidence-frame images (Member 3's multimedia service, 127.0.0.1 only).
  '/api/v1/questions': 'http://localhost:8002',
  '/api/v1/status': 'http://localhost:8002',
  '/api/v1/sos': 'http://localhost:8002',
  '/api/v1/alerts': 'http://localhost:8002',
  '/api/v1/device': 'http://localhost:8002',
  '/api/v1/live-voice': { target: 'http://localhost:8002', ws: true },
  '/api/v1/settings': 'http://localhost:8002',
  '/api/v1/summary': 'http://localhost:8002',
  '/api/v1/frames': 'http://127.0.0.1:8003',
  '/api/v1/voice': 'http://localhost:8002',
  '/api/v1/media': 'http://localhost:8002',
};

export default defineConfig({
  plugins: [react()],
  server: { port: 5174, strictPort: true, proxy },
  preview: { port: 5174, strictPort: true, proxy },
});
