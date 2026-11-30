# Streaming: MediaMTX (M1 · Hassan)

MediaMTX is the video server. The phone sends its camera to it, and the dashboard
and the multimedia service read the video from it. The settings are in
[`mediamtx.yml`](mediamtx.yml). `npm start` at the repository root runs it.

Each phone session gets its own path: `live/{session_id}`.

| Who | Uses | Address |
| --- | --- | --- |
| Phone (sends video) | WebRTC WHIP | `http://LAPTOP_IP:8889/live/{session_id}/whip` |
| Dashboard (watches) | WebRTC WHEP | `http://LAPTOP_IP:8889/live/{session_id}/whep` |
| Multimedia service (reads frames) | RTSP | `rtsp://127.0.0.1:8554/live/{session_id}` |
| Backend and dashboard (stream list) | Admin API | `http://127.0.0.1:9997/v3/paths/list` |

WebRTC media travels over **UDP port 8189** on the laptop's real Wi-Fi adapter
(not a VMware, WSL or VPN adapter). `npm start` picks that adapter. Set
`AETHER_LAN_HOST` in the root `.env` to choose it yourself.

## Install

The Windows binary is not in Git. Download MediaMTX 1.21.3 into
`mediamtx-local/` with the checksum-checked command in
[docs/SETUP.md, step 3](../../docs/SETUP.md#3-dependencies).

## If video does not arrive

- Phone and laptop on the same Wi-Fi, and the laptop's IP did not change.
- Windows Firewall allows MediaMTX on **private** networks.
- `Invoke-RestMethod http://127.0.0.1:9997/v3/paths/list` shows a `live/...` path
  while the phone is streaming.

Plain `http` is only for the local network. Use HTTPS and authentication before
exposing it anywhere else.
