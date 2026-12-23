// Piper AI voices: lighter than Kokoro, so they keep up on phones.
// Works with the same player as the Kokoro voices (KokoroPlayer in kokoro.js).

export const PIPER_VOICES = [
  { id: 'en_US-lessac-medium', name: 'Lessac', accent: 'US', gender: 'F', star: true, size: 63201294 },
  { id: 'en_US-amy-medium', name: 'Amy', accent: 'US', gender: 'F', size: 63201294 },
  { id: 'en_US-hfc_female-medium', name: 'Hannah', accent: 'US', gender: 'F', size: 63201294 },
  { id: 'en_US-ryan-medium', name: 'Ryan', accent: 'US', gender: 'M', star: true, size: 63201294 },
  { id: 'en_US-joe-medium', name: 'Joe', accent: 'US', gender: 'M', size: 63201294 },
  { id: 'en_GB-jenny_dioco-medium', name: 'Jenny', accent: 'UK', gender: 'F', star: true, size: 63201294 },
  { id: 'en_GB-alba-medium', name: 'Alba', accent: 'Scottish', gender: 'F', size: 63201294 },
  { id: 'en_GB-alan-medium', name: 'Alan', accent: 'UK', gender: 'M', size: 63201294 },
  { id: 'en_GB-northern_english_male-medium', name: 'Northern', accent: 'UK', gender: 'M', size: 63201294 },
];
export const isPiper = (uri) => typeof uri === 'string' && uri.startsWith('piper:');
export const piperVoice = (uri) => {
  const id = (uri || '').replace(/^piper:/, '');
  const v = PIPER_VOICES.find((x) => x.id === id) || PIPER_VOICES[0];
  return { voiceURI: 'piper:' + v.id, name: v.name, lang: v.accent === 'US' ? 'en-US' : 'en-GB', kokoro: v.id, meta: v };
};

const SR = 24000;

let phonMod = null;
const mainPhon = () => (phonMod = phonMod || import('./piper-phonemes.js'));
function race(p, ms, code = 'timeout') {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error(code), { timeout: true })), ms); })]).finally(() => clearTimeout(t));
}

export class PiperEngine {
  constructor() { this.w = null; this.seq = 0; this.wait = new Map(); this.onprogress = null; this.rtf = null; this.voice = PIPER_VOICES[0].id; this.loaded = null; this.mainPhon = false; }
  get ready() { return this.loaded === this.voice && !!this.w; }
  worker() {
    if (!this.w) {
      this.w = new Worker(new URL('./piper-worker.js', import.meta.url), { type: 'module' });
      try { const dev = localStorage.getItem('rw-ai-remote'); if (dev) this.w.postMessage({ cmd: 'config', remote: dev }); } catch {}
      this.w.onmessage = (e) => {
        const m = e.data;
        if (m.type === 'progress') { this.onprogress && this.onprogress(m.loaded, m.total, m.voice); return; }
        if (m.type === 'stage') { this.onstage && this.onstage(m.text); return; }
        const p = this.wait.get(m.id); if (!p) return;
        this.wait.delete(m.id);
        if (m.type === 'error') p.reject(new Error(m.error)); else p.resolve(m);
      };
      this.w.onerror = (e) => {
        const err = new Error(e.message || 'The AI voice stopped working (the phone may be low on memory).');
        for (const p of this.wait.values()) p.reject(err);
        this.wait.clear(); this.w = null; this.loaded = null;
      };
    }
    return this.w;
  }
  send(cmd, data = {}) {
    const id = ++this.seq;
    const p = new Promise((resolve, reject) => this.wait.set(id, { resolve, reject }));
    this.worker().postMessage({ cmd, id, ...data });
    p.id = id;
    return p;
  }
  cancel(ids) { if (this.w && ids.length) { this.w.postMessage({ cmd: 'cancel', ids }); for (const id of ids) { const p = this.wait.get(id); if (p) { this.wait.delete(id); p.reject(Object.assign(new Error('cancelled'), { cancelled: true })); } } } }
  reset(reason = 'reset') {
    if (this.w) { try { this.w.terminate(); } catch {} }
    this.w = null; this.loaded = null;
    const err = Object.assign(new Error(reason), { reset: true });
    for (const p of this.wait.values()) p.reject(err);
    this.wait.clear();
  }
  status(voice) { return this.send('status', { voice }).then((m) => m.installed); }
  install(voice, onprogress) {
    const v = PIPER_VOICES.find((x) => x.id === voice);
    this.onprogress = onprogress;
    return this.send('install', { voice, size: v ? v.size : 63e6 }).finally(() => { this.onprogress = null; });
  }
  remove(voice) { if (this.loaded === voice) this.loaded = null; return this.send('remove', { voice }); }
  async load(voice = this.voice) {
    this.voice = voice;
    if (this.ready) return;
    let t;
    const p = this.send('load', { voice });
    try {
      await Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => { this.reset('ai-timeout-load'); rej(Object.assign(new Error('ai-timeout-load'), { timeout: true })); }, 120000); })]);
    } finally { clearTimeout(t); }
    this.loaded = voice;
  }
  /** Text → phoneme ids. If that stalls in the engine, do it on the page instead. */
  async phon(text, voice) {
    if (!this.mainPhon) {
      const p = this.send('phon', { text, voice });
      try { return (await race(p, 20000)).phonemes; }
      catch (e) {
        if (!e.timeout) throw e;
        this.wait.delete(p.id);
        this.mainPhon = true;
      }
    }
    const cfg = await this._config(voice);
    const ev = (cfg.espeak && cfg.espeak.voice) || 'en-us';
    const m = await mainPhon();
    return race(m.textToPiperIds(text, /^en-us/i.test(ev) ? 'en-us' : 'en', cfg.phoneme_id_map), 20000, 'ai-timeout-text');
  }
  async _config(voice) {
    this.cfg = this.cfg || {};
    if (!this.cfg[voice]) {
      const r = await (await caches.open('rw-piper-1')).match(new URL('../piper/' + voice + '.json', import.meta.url).href);
      this.cfg[voice] = r ? await r.json() : {};
    }
    return this.cfg[voice];
  }
  synth(text, voice, speed = 1) {
    let runId = null, dead = false;
    const out = (async () => {
      await this.load(voice);
      const ids = await this.phon(text, voice);
      if (dead) throw Object.assign(new Error('cancelled'), { cancelled: true });
      if (!ids.length) return new Float32Array(Math.round(SR * 0.2));
      const p = this.send('run', { phonemes: ids, voice, speed });
      runId = p.id;
      const m = await p;
      const dur = (m.audio.length / SR) * speed;
      if (dur > 0.5) { const r = (m.ms / 1000) / dur; this.rtf = this.rtf == null ? r : this.rtf * 0.7 + r * 0.3; }
      return m.audio;
    })();
    out.cancel = () => { dead = true; if (runId) this.cancel([runId]); };
    return out;
  }
}
export const piperEngine = new PiperEngine();
