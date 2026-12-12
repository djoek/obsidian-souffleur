import type { Session } from "./session";
import { RATE } from "./rate";

// The browser owns this stream for the lifetime of the view. Pausing Parakeet,
// losing its socket or resetting the matcher cannot close the reference mic.
export class Capture {
  private stream?: MediaStream;
  private ctx?: AudioContext;
  private stopped = false;
  private input?: MediaStreamAudioSourceNode;
  private node?: AudioWorkletNode;

  async start(session: Session, device: string, fail: (e: unknown) => void, tick: () => void) {
    const media = navigator.mediaDevices;
    const constraints: MediaTrackConstraints = {
      channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false,
    };
    let stream = await media.getUserMedia({ audio: constraints });
    if (device && !stream.getAudioTracks()[0]?.label.includes(device)) {
      stream.getTracks().forEach(t => t.stop());
      if (this.stopped) return;
      const inputs = (await media.enumerateDevices()).filter(d => d.kind === "audioinput");
      const wanted = inputs.find(d => d.label === device) ??
        inputs.find(d => d.label.toLowerCase().includes(device.toLowerCase()));
      if (!wanted) throw Error("Recording microphone unavailable: " + device);
      stream = await media.getUserMedia({ audio: { ...constraints, deviceId: { exact: wanted.deviceId } } });
    }
    if (this.stopped) { stream.getTracks().forEach(t => t.stop()); return; }
    this.stream = stream;
    const track = stream.getAudioTracks()[0]!;
    track.onended = () => fail(Error("Microphone disconnected"));
    const ctx = this.ctx = new AudioContext({ sampleRate: RATE });
    if (ctx.sampleRate !== RATE) throw Error("16 kHz audio unavailable");
    track.onmute = () => { if (!this.stopped) session.log("microphone_muted"); };
    track.onunmute = () => { if (!this.stopped) session.log("microphone_resumed"); };
    const module = "data:text/javascript;charset=utf-8," + encodeURIComponent(`
      class PCM extends AudioWorkletProcessor {
        process(inputs) {
          const samples = inputs[0][0];
          if (samples) {
            const pcm = Int16Array.from(samples, n => Math.round(Math.max(-1, Math.min(1, n)) * 32767));
            this.port.postMessage(pcm, [pcm.buffer]);
          }
          return true;
        }
      }
      registerProcessor("sf-pcm", PCM);
    `);
    await ctx.audioWorklet.addModule(module);
    if (this.stopped) return;
    this.input = ctx.createMediaStreamSource(stream);
    this.node = new AudioWorkletNode(ctx, "sf-pcm", { channelCount: 1, channelCountMode: "explicit" });
    this.node.onprocessorerror = () => fail(Error("Audio processor stopped"));
    let second = -1;
    this.node.port.onmessage = ({ data }) => {
      if (this.stopped) return;
      try {
        session.audio(data);
        if (Math.floor(session.seconds) !== second) {
          second = Math.floor(session.seconds);
          tick();
        }
      } catch (e) { fail(e); }
    };
    session.log("microphone", { device: track.label });
    this.input.connect(this.node).connect(ctx.destination); // output is silent
    await ctx.resume();
  }

  stop() {
    this.stopped = true;
    this.stream?.getTracks().forEach(t => t.stop());
    this.input?.disconnect();
    this.node?.disconnect();
    this.node?.port.close();
    void this.ctx?.close();
  }
}
