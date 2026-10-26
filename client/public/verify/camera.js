// Owns the page's camera. "Enable camera" opens the stream and Start hands the SDK a clone,
// which avoids a second permission prompt and is the SDK's to stop. The page keeps the original
// for the preview, so a restart needs no new getUserMedia, black frame or camera-light blink.

import { CAMERA_CONSTRAINTS } from '/sdk/index.js';

const DENIED = new Set(['NotAllowedError', 'PermissionDeniedError', 'SecurityError']);

export function createCameraOwner({ mediaDevices, video, onEnded }) {
  let stream = null;
  let generation = 0;

  async function bounded(promise, ms) {
    let timer;
    try {
      return await Promise.race([promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('camera timed out')), ms);
      })]);
    } finally { clearTimeout(timer); }
  }

  const live = () => !!stream && stream.getTracks().some((t) => t.readyState !== 'ended');
  const ended = () => { if (stream) { stop(); onEnded?.(); } };

  async function open() {
    if (live()) return;
    if (!mediaDevices?.getUserMedia) throw Object.assign(new Error('no camera API'), { cameraError: 'nocamera' });
    const current = ++generation;
    let s;
    try {
      s = await bounded(mediaDevices.getUserMedia(CAMERA_CONSTRAINTS).then((opened) => {
        // Permission prompts can't be aborted, so release a stream that arrives after Cancel or a timeout.
        if (current !== generation) {
          opened.getTracks().forEach((t) => t.stop());
          throw new Error('camera opening cancelled');
        }
        return opened;
      }), 30000);
    } catch (e) {
      if (current === generation) generation++;
      throw Object.assign(new Error('camera failed'), { cameraError: DENIED.has(e?.name) ? 'denied' : 'nocamera' });
    }
    if (current !== generation) {
      s.getTracks().forEach((t) => t.stop());
      throw new Error('camera opening cancelled');
    }
    stream = s;
    for (const t of s.getTracks()) t.addEventListener('ended', ended);
    video.srcObject = s;
    try {
      await bounded(video.play(), 10000);
      if (current !== generation || !live()) throw new Error('camera ended during playback');
    } catch {
      if (current === generation) stop();
      throw Object.assign(new Error('camera playback failed'), { cameraError: 'nocamera' });
    }
  }

  function stop() {
    generation++;
    if (!stream) return;
    for (const t of stream.getTracks()) { t.removeEventListener('ended', ended); t.stop(); }
    if (video.srcObject === stream) video.srcObject = null;
    stream = null;
  }

  // The SDK's env.getUserMedia. Returns a clone of the open stream, reopening it first if it
  // died, which won't prompt again since permission is already granted.
  async function handoff() {
    if (!live()) { stream = null; await open().catch((e) => { throw Object.assign(new Error('camera'), { name: e.cameraError === 'denied' ? 'NotAllowedError' : 'NotFoundError' }); }); }
    return stream.clone(); // the page's own tracks stay live when the SDK stops this
  }

  // Once the SDK has stopped its clone and cleared the preview, show the page's stream again.
  async function reattach() {
    if (!live()) throw new Error('camera ended');
    video.srcObject = stream;
    await bounded(video.play(), 10000);
  }

  return { open, stop, handoff, reattach, get live() { return live(); } };
}
