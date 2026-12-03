import { loadRtc } from '../platform/capabilities';
import { nativeFetch } from '../platform/network';
import { boundedFetch } from '../platform/config';
import { memoryAudio } from './localVoice';
import { wav16 } from './pcm';
import { playWav } from './playback';
import type { Language } from '../shared/types';

// Spoken notices for caregiver calls.
export const liveCopy = {
 en: { speaking: 'Your caregiver is on a live call. Talk normally, they can hear you. To ask Aether again, tap End live voice.', active: 'Caregiver call · Assistant paused', end: 'End live voice', failed: 'Live voice unavailable. Check the connection and install the latest app build.' },
 ar: { speaking: 'مقدّم الرعاية معك في مكالمة مباشرة. تكلّم بشكل طبيعي، فهو يسمعك. لسؤال إيثر مجدداً، اضغط إنهاء الصوت المباشر.', active: 'مكالمة مقدّم الرعاية · المساعد متوقف مؤقتاً', end: 'إنهاء الصوت المباشر', failed: 'الصوت المباشر غير متاح. تحقق من الاتصال وحدّث التطبيق.' },
 fr: { speaking: 'Votre accompagnant est en appel avec vous. Parlez normalement, il vous entend. Pour reprendre avec Aether, appuyez sur Terminer la voix en direct.', active: 'Appel de l’accompagnant · Assistant en pause', end: 'Terminer la voix en direct', failed: 'Voix en direct indisponible. Vérifiez la connexion et mettez à jour l’application.' },
};

// ---------- caregiver calls on the phone ----------

// Waits for a dashboard call and connects the two-way audio. Used by Account.tsx.
export class LiveVoiceReceiver {
  private stopped = false;
  private call?: string;
  private pollTimer?: ReturnType<typeof setTimeout>;
  private ping?: ReturnType<typeof setInterval>;
  private deadline?: ReturnType<typeof setTimeout>;
  private statsTimer?: ReturnType<typeof setInterval>;
  private closing = false;
  private ending = Promise.resolve();
  private peer?: InstanceType<ReturnType<typeof loadRtc>['RTCPeerConnection']>;
  private socket?: WebSocket;
  // The phone's microphone, sent back so the caregiver hears the user (a two-way call).
  private mic?: { getTracks(): { stop(): void }[]; getAudioTracks(): unknown[] };
  constructor(private origin: string, private sessionId: string, private language: () => Language,
    private begin: () => Promise<boolean>, private ended: () => void, private failed: (text: string) => void) {}

  // Calls the live-voice API.
  private async request(path: string, method = 'POST') {
    const response = await boundedFetch(this.origin+'/api/v1/live-voice'+path,{method,credentials:'include'},5000,nativeFetch);
    if (!response.ok) throw Error('live_voice_failed');
    return response.json();
  }

  // Starts waiting for calls.
  start() { void this.poll(); }

  // Checks for an incoming call every few seconds.
  private async poll() {
    try {
      if (!this.call && !this.stopped && !this.closing) {
        const result = await this.request('/pending?session_id='+encodeURIComponent(this.sessionId),'GET');
        if (result.call && !this.stopped) await this.connect(result.call.call_id);
      }
    } catch { if (this.call) { this.failed(liveCopy[this.language()].failed); this.end(); } }
    finally { if (!this.stopped) this.pollTimer=setTimeout(() => void this.poll(),1000); }
  }

  // Joins a call: ticket, signal socket, WebRTC audio.
  private async connect(id: string) {
    this.call=id;
    const current=() => !this.stopped && this.call===id;
    this.deadline=setTimeout(() => {if(current()) {this.failed(liveCopy[this.language()].failed);void this.end();}},25000);
    if (!memoryAudio?.routeSpeaker) throw Error('native_required');
    // Pause Aether and announce before accepting any remote media.
    const ready=await this.begin();
    if (!current()) return;
    if (!ready) { void this.end(); return; }
    await memoryAudio.routeSpeaker(true);
    if (!current()) { await memoryAudio.routeSpeaker(false); return; }
    const ticket=await this.request('/'+id+'/join');
    if (!current()) return;
    const rtc=loadRtc(), peer=this.peer=new rtc.RTCPeerConnection({iceServers:[]});
    // No transceiver is added here: the dashboard's offer creates the audio line, and the microphone is
    // attached to it after the offer arrives (see 'offer' below), which makes the call two-way.
    const socket=this.socket=new WebSocket(this.origin.replace(/^http/,'ws')+'/api/v1/live-voice/signal');
    const send=(value: unknown) => { if (current() && socket.readyState===1) socket.send(JSON.stringify(value)); };
    const candidates: unknown[]=[];
    peer.addEventListener('icecandidate',event => { if(event.candidate) send({type:'ice',candidate:event.candidate.toJSON()}); });
    peer.addEventListener('connectionstatechange',() => {
      if (!current()) return;
      if (__DEV__) console.info('Aether live voice: connection', peer.connectionState);
      if(peer.connectionState==='connected') {
        clearTimeout(this.deadline);
        // WebRTC may reset the speaker route when it starts its audio unit.
        void memoryAudio!.routeSpeaker!(true).catch(() => { if(current()) {this.failed(liveCopy[this.language()].failed);void this.end();} });
      }
      if(['failed','disconnected','closed'].includes(peer.connectionState)) { this.failed(liveCopy[this.language()].failed);this.end(); }
    });
    if (__DEV__) {
      peer.addEventListener('track',event => {
        if(current() && event.track?.kind==='audio') console.info('Aether live voice: remote track',
          {enabled:event.track.enabled,muted:event.track.muted,ready:event.track.readyState});
      });
      peer.addEventListener('iceconnectionstatechange',() => { if(current()) console.info('Aether live voice: ICE',peer.iceConnectionState); });
      this.statsTimer=setInterval(() => {
        if (!current()) return;
        void peer.getStats().then(stats => {
          if (!current()) return;
          stats.forEach((report: Record<string, unknown>) => {
            if(report.type==='inbound-rtp' && (report.kind==='audio'||report.mediaType==='audio'))
              console.info('Aether live voice: received audio',{packets:report.packetsReceived,bytes:report.bytesReceived,
                level:report.audioLevel,energy:report.totalAudioEnergy,samples:report.totalSamplesReceived,
                emitted:report.jitterBufferEmittedCount});
          });
        }).catch(() => {});
      },5000);
    }
    let lastPong=Date.now();
    socket.onopen=() => {if(!current()) return;send(ticket);this.ping=setInterval(() => {if(Date.now()-lastPong>25000) this.end();else send({type:'ping'});},10000);};
    socket.onmessage=async event => {
      try {
        if (!current()) return;
        const message=JSON.parse(String(event.data));
        if(message.type==='pong') lastPong=Date.now();
        if(message.type==='offer') {
          await peer.setRemoteDescription(new rtc.RTCSessionDescription({type:'offer',sdp:message.sdp}));
          await this.attachMicrophone(rtc,peer,current);
          if (!current()) return;
          for(const candidate of candidates.splice(0)) await peer.addIceCandidate(new rtc.RTCIceCandidate(candidate as any));
          const answer=await peer.createAnswer();
          if (!current()) return;
          await peer.setLocalDescription(answer);send({type:'answer',sdp:answer.sdp});
        }
        if(message.type==='ice') {if(peer.remoteDescription) await peer.addIceCandidate(new rtc.RTCIceCandidate(message.candidate));else candidates.push(message.candidate);}
      } catch { if(current()) {if(__DEV__) console.warn('Aether live voice: signaling failed');this.failed(liveCopy[this.language()].failed);this.end();} }
    };
    socket.onclose=() => {if(current()) this.end();};
    socket.onerror=() => {if(current()) {this.failed(liveCopy[this.language()].failed);this.end();}};
  }
  /** Adds the phone's microphone to the call. Without it (permission or hardware) the caregiver is still heard. */
  private async attachMicrophone(rtc: ReturnType<typeof loadRtc>, peer: NonNullable<LiveVoiceReceiver['peer']>, current: () => boolean) {
    try {
      const mic=await rtc.mediaDevices.getUserMedia({audio:true,video:false});
      if (!current()) { mic.getTracks().forEach(track => track.stop()); return; }
      this.mic=mic;
      mic.getAudioTracks().forEach(track => peer.addTrack(track,mic));
    } catch { if (__DEV__) console.warn('Aether live voice: microphone unavailable, caregiver is still heard'); }
  }

  // Hangs up and releases audio.
  end = () => {
    const id=this.call;this.call=undefined;
    clearInterval(this.ping);clearTimeout(this.deadline);clearInterval(this.statsTimer);
    this.mic?.getTracks().forEach(track => track.stop());this.mic=undefined;
    this.socket?.close();this.socket=undefined;this.peer?.close();this.peer=undefined;
    if(!id) return this.ending;
    this.closing=true;
    void this.request('/'+id+'/end').catch(() => {});
    this.ending=(async () => {
      try { await memoryAudio?.routeSpeaker?.(false); }
      catch { /* Recognition can still recover its own audio session. */ }
      finally { this.closing=false;this.ended(); }
    })();
    return this.ending;
  };

  // Stops waiting for calls.
  stop() {this.stopped=true;clearTimeout(this.pollTimer);this.end();}
}

// The short sound when a call starts.
export async function liveChime() {
  if(!memoryAudio) return;
  // 0.2 s tone, then 0.4 s silence. Android only starts a streamed sound once its buffer is full, so the
  // old 0.2 s chime never played; its 8 s timeout then cancelled the whole caregiver call.
  const data=new Uint8Array(19200), view=new DataView(data.buffer);
  for(let i=0;i<3200;i++) view.setInt16(i*2,Math.sin(2*Math.PI*880*i/16000)*6000*Math.sin(Math.PI*i/3200),true);
  // The chime is only a cue: a sound problem must never stop the caregiver from being heard.
  try { await playWav(memoryAudio,wav16([data]),1,'live-chime'); }
  catch { if (__DEV__) console.warn('Aether live voice: chime did not play'); }
}
