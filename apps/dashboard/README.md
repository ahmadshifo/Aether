# Caregiver dashboard (M2 · Mhmd)

React 19 + Vite website on port **5174**. A caregiver uses it to watch the live
camera, look through the saved frames and the question history, get alerts and
talk to the user live.

## Pages

| Page | What it shows |
| --- | --- |
| **Login** | Same account as the phone app |
| **Overview** | Live status, daily summary, latest answer, alerts, *Start talking* |
| **Live camera** | WebRTC (WHEP) video from MediaMTX |
| **Visual memory** | Timeline of saved frames with caption, read text and objects |
| **AI history** | Every question and the answer the user heard (Arabic shown right to left) |
| **System status** | Each service's health and the active alerts |
| **Profile** | Account and settings |

The look follows the "Mono" style: off-white background, dark ink, Inter text,
JetBrains Mono labels, bordered cards and a dark bottom dock.

## How it talks to the servers

The Vite dev server forwards `/api/v1/...` to the AI backend (8002) or the media
pipeline API (8003), and `/v3` to MediaMTX, so the browser only talks to
`http://localhost:5174`. No API key is ever sent to the browser.

## Run it alone

`npm start` at the repository root runs everything. To run only the dashboard:

```powershell
npm.cmd --prefix apps/dashboard ci
npm.cmd --prefix apps/dashboard run dev
```

Open <http://localhost:5174> and log in with the same account as the phone.

## Check

```powershell
npm.cmd --prefix apps/dashboard run build
```
