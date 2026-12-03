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

The Windows binary is not in Git. From the repository root, download MediaMTX 1.21.3
into `mediamtx-local/` (checksum checked):

```powershell
if (-not (Test-Path mobile/streaming/mediamtx-local/mediamtx.exe)) {
  $archive = Join-Path $env:TEMP 'aether-mediamtx-1.21.3.zip'
  Invoke-WebRequest -UseBasicParsing 'https://github.com/bluenviron/mediamtx/releases/download/v1.21.3/mediamtx_v1.21.3_windows_amd64.zip' -OutFile $archive
  if ((Get-FileHash -Algorithm SHA256 $archive).Hash -ne 'b2f5246b07cb72961df03b8d5e8cad43dc657bcf3f49a87bb031bdf22721af74') { throw 'MediaMTX checksum mismatch' }
  Expand-Archive -LiteralPath $archive -DestinationPath mobile/streaming/mediamtx-local
}
```

## If video does not arrive

- Phone and laptop on the same Wi-Fi, and the laptop's IP did not change.
- Windows Firewall allows MediaMTX on **private** networks.
- `Invoke-RestMethod http://127.0.0.1:9997/v3/paths/list` shows a `live/...` path
  while the phone is streaming.

Plain `http` is only for the local network. Use HTTPS and authentication before
exposing it anywhere else.
