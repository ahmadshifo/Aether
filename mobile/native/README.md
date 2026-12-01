# Aether phone app

The Aether app for **Android and iPhone**, built with React Native and Expo SDK 58
(development build) in TypeScript. It is made for blind and visually impaired
users: the main actions work by voice, the screens are labelled for TalkBack and
VoiceOver, and it speaks English, Arabic (Lebanese) and French, with right-to-left
layout for Arabic.

## What the user can do

- **Ask about what is in front of them**: "What's in front of me?", "What does this
  say?", "Where are my keys?". The camera streams live to the laptop, and the
  answer is spoken aloud.
- **Hear the distance** to the thing ahead (Android with ARCore depth, iPhone with LiDAR).
- **"Hey Aether"** wake word, so no button press is needed.
- **Repeat** the last answer, **speak slower / faster**, ask the time, date,
  battery or internet state.
- **SOS**: "Help me" / "SOS" / "ساعدني" alerts the dashboard and calls the
  emergency contact, after a 5 s window to cancel. The flashlight flashes during the alarm.
- **Camera off / on** by voice.
- **History** of questions and answers, saved on the server for the user's account.
- **Hear the caregiver live** when they press *Start talking* on the dashboard.
- Spoken **battery and connection warnings**, haptic buzzes, and a light or dark theme.

## Screens

| Screen | File |
| --- | --- |
| Sign in / create account | `src/screens/AuthScreen.tsx` |
| Assistant (camera + talk) | `src/screens/AssistantScreen.tsx` |
| History | `src/screens/HistoryScreen.tsx` |
| Connection (server addresses) | `src/screens/ConnectionScreen.tsx` |
| Account and settings | `src/screens/Account.tsx` |
| Help ("What can I ask?") | `src/screens/HelpScreen.tsx` |

Other folders in `src/`: `voice/` (listening, speaking, wake word, commands, live
call), `streaming/` (WebRTC WHIP publishing and reconnects), `auth/`, `session/`,
`i18n/` (EN/AR/FR text), `platform/`, `storage/`, `theme/`, `components/`.

Native modules in `modules/` (Kotlin for Android, Swift/Objective-C for iPhone):

| Module | Job |
| --- | --- |
| `aether-audio` | Microphone capture and audio playback in memory, speaker routing for live calls |
| `aether-depth` | Depth from ARCore (Android) or LiDAR (iPhone) for distance answers |
| `aether-torch` | Flashlight for the SOS alarm |

## Install it on a phone

Expo Go **cannot** run this app (it needs WebRTC and the native modules above).
Install a development build:

**Android**, from Windows, with USB debugging on and the phone plugged in (from
this folder, while `npm start` is running at the repository root):

```powershell
$env:AETHER_LAN_HOST = 'any'
npx.cmd expo run:android --device --no-bundler
```

**iPhone**: build the IPA with the GitHub workflow *iPhone development IPA for
sideloading*, then install it with Sideloadly.

After a change to native code (anything in `modules/`, `app.config.js` or a native
package), the app must be built and installed again. JavaScript changes arrive
from Metro by themselves.

Full steps, including Android Studio setup and the iPhone signing steps:
[docs/SETUP.md, step 5](../../docs/SETUP.md#5-new-phone-build-and-connection).

## Connect to the laptop

1. Phone and laptop on the same Wi-Fi.
2. On the development launcher, open `http://LAPTOP_IP:8083` (Metro).
3. In **Connection**, set the server to `http://LAPTOP_IP:8002` and the media to
   `http://LAPTOP_IP:8889`, and allow private LAN.
4. Create an account or sign in. The same account works on the dashboard.

No passwords, database details or API keys are stored in the app.

## Develop and test

From this folder:

```powershell
npm.cmd ci
npm.cmd run start:dev
```

```powershell
npm.cmd run typecheck; npm.cmd run lint; npm.cmd test; npm.cmd run test:ui
```

`npm test` runs the logic tests (Node), and `npm run test:ui` runs the screen tests (Jest).

## More notes

- [TEAM-SETUP.md](TEAM-SETUP.md): older local team stack (the root `npm start` replaces it)
- [INSTALL.md](INSTALL.md): older device-build notes
- [ANDROID-DEPTH.md](ANDROID-DEPTH.md): turning on distance warnings on Android
- [COMPATIBILITY.md](COMPATIBILITY.md): Expo and React Native version checks
