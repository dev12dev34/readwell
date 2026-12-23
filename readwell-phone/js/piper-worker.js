// Runs Piper AI voices on the phone (off the main thread). Piper voices are
// much lighter than Kokoro, so they keep up on phones. Each voice is one
// download (~60 MB), kept in a private cache so it works offline afterwards.
import * as ort from '../vendor/ort/ort.wasm.min.js';
import { textToPiperIds } from './piper-phonemes.js';

const CACHE = 'rw-piper-1';
const KEY = new URL('../piper/', import.meta.url).href; // cache keys only
let HF = 'https://huggingface.co/rhasspy/piper-voices/resolve/main/';
let WASM_URL = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/ort-wasm-simd-threaded.wasm';
const WASM_SIZE = 11210254;
const OUT_SR = 24000; // the player works at 24 kHz

let session = null, sessionVoice = null, config = null, loading = null, loadingVoice = null, wasmReady = false;
const post = (m, t) => postMessage(m, t || []);

/** en_US-lessac-medium → en/en_US/lessac/medium/en_US-lessac-medium */
function voicePath(id) {
  const [loc, name, quality] = id.split('-');
  return `${loc.split('_')[0]}/${loc}/${name}/${quality}/${id}`;
}

async function fetchToCache(key, url, onBytes) {
  const c = await caches.open(CACHE);
  const hit = await c.match(KEY + key);
  if (hit) { const b = await hit.arrayBuffer(); onBytes && onBytes(b.byteLength); return b; }
  // reuse the engine file if the Kokoro voices already downloaded it
  if (key === 'ort.wasm') {
    try { const k = await (await caches.open('rw-ai-1')).match(new URL('../ai/ort-wasm-simd-threaded.wasm', import.meta.url).href); if (k) { const b = await k.arrayBuffer(); await c.put(KEY + key, new Response(b)); onBytes && onBytes(b.byteLength); return b; } } catch {}
  }
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    let got = 0;
    try {
      const res = await fetch(url, { cache: 'no-store', mode: 'cors' });
      if (!res.ok) throw new Error(res.status === 404 ? 'That voice isn’t available for download any more.' : `Download failed (${res.status})`);
      const reader = res.body.getReader(); const chunks = [];
      for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); got += value.length; onBytes && onBytes(value.length, true); }
      const buf = new Uint8Array(got); let o = 0; for (const ch of chunks) { buf.set(ch, o); o += ch.length; }
      await c.put(KEY + key, new Response(buf, { headers: { 'content-type': 'application/octet-stream' } }));
      return buf.buffer;
    } catch (e) {
      lastErr = e;
      if (got && onBytes) onBytes(-got, true);
      if (/isn’t available/.test(e.message)) break;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
  throw lastErr;
}

async function installed(id) {
  const c = await caches.open(CACHE);
  return !!(await c.match(KEY + id + '.onnx')) && !!(await c.match(KEY + id + '.json')) && !!(await c.match(KEY + 'ort.wasm'));
}

async function install(id, size) {
  const p = voicePath(id);
  const total = size + WASM_SIZE + 6000;
  let done = 0, last = 0;
  const tick = (n, streaming) => { done += n; const now = Date.now(); if (!streaming || now - last > 200) { last = now; post({ type: 'progress', voice: id, loaded: done, total }); } };
  await fetchToCache('ort.wasm', WASM_URL, tick);
  await fetchToCache(id + '.json', HF + p + '.onnx.json', tick);
  await fetchToCache(id + '.onnx', HF + p + '.onnx', tick);
  post({ type: 'progress', voice: id, loaded: total, total });
}

async function load(id) {
  if (session && sessionVoice === id) return session;
  if (loading && loadingVoice === id) return loading;
  loadingVoice = id;
  loading = (async () => {
    if (!(await installed(id))) throw new Error('not-installed');
    if (!wasmReady) {
      post({ type: 'stage', text: 'Starting the speech engine…' });
      ort.env.wasm.wasmBinary = await fetchToCache('ort.wasm', WASM_URL);
      ort.env.wasm.wasmPaths = { mjs: new URL('../vendor/ort/ort-wasm-simd-threaded.js', import.meta.url).href };
      ort.env.wasm.numThreads = 1;
      wasmReady = true;
    }
    if (session) { try { await session.release(); } catch {} session = null; sessionVoice = null; }
    post({ type: 'stage', text: 'Loading the voice…' });
    config = JSON.parse(new TextDecoder().decode(await fetchToCache(id + '.json')));
    const model = new Uint8Array(await fetchToCache(id + '.onnx'));
    session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'], graphOptimizationLevel: 'all', enableCpuMemArena: false });
    sessionVoice = id;
    return session;
  })();
  loading.catch(() => {}).finally(() => { loading = null; loadingVoice = null; });
  return loading;
}

function espeakVoice() {
  const v = (config && config.espeak && config.espeak.voice) || 'en-us';
  return /^en-us/i.test(v) ? 'en-us' : v.toLowerCase().startsWith('en') ? 'en' : v;
}

/** Linear resample to the player's 24 kHz. */
function resample(data, from) {
  if (from === OUT_SR) return data;
  const n = Math.round(data.length * OUT_SR / from);
  const out = new Float32Array(n); const r = from / OUT_SR;
  for (let i = 0; i < n; i++) { const x = i * r, j = Math.floor(x), f = x - j; out[i] = (data[j] || 0) * (1 - f) + (data[j + 1] || 0) * f; }
  return out;
}

async function run(sentences, id, speed) {
  const s = await load(id);
  const inf = (config && config.inference) || {};
  const sr = (config && config.audio && config.audio.sample_rate) || 22050;
  const pieces = [];
  const gap = new Float32Array(Math.round(sr * 0.12));
  for (const ids of sentences) {
    if (!ids.length) continue;
    const feeds = {
      input: new ort.Tensor('int64', BigInt64Array.from(ids.map(BigInt)), [1, ids.length]),
      input_lengths: new ort.Tensor('int64', BigInt64Array.from([BigInt(ids.length)]), [1]),
      scales: new ort.Tensor('float32', Float32Array.from([inf.noise_scale ?? 0.667, (inf.length_scale ?? 1) / speed, inf.noise_w ?? 0.8]), [3]),
    };
    if ((config.num_speakers || 1) > 1 && s.inputNames.includes('sid')) feeds.sid = new ort.Tensor('int64', BigInt64Array.from([0n]), [1]);
    const out = await s.run(feeds);
    if (pieces.length) pieces.push(gap);
    pieces.push(out[s.outputNames[0]].data);
  }
  const len = pieces.reduce((a, p) => a + p.length, 0);
  const audio = new Float32Array(len); let o = 0;
  for (const p of pieces) { audio.set(p, o); o += p.length; }
  return resample(audio, sr);
}

let queue = Promise.resolve();
const cancelled = new Set();
onmessage = (e) => {
  const msg = e.data;
  if (msg.cmd === 'config') { if (msg.remote) { HF = msg.remote + '/hf/'; WASM_URL = msg.remote + '/jsd/ort-wasm-simd-threaded.wasm'; } return; }
  if (msg.cmd === 'cancel') { for (const id of msg.ids) cancelled.add(id); return; }
  const job = async () => {
    try {
      if (msg.cmd === 'status') post({ type: 'status', id: msg.id, installed: await installed(msg.voice) });
      else if (msg.cmd === 'install') { await install(msg.voice, msg.size || 63e6); post({ type: 'installed', id: msg.id }); }
      else if (msg.cmd === 'load') { await load(msg.voice); post({ type: 'ready', id: msg.id, threads: 1 }); }
      else if (msg.cmd === 'phon') {
        await load(msg.voice);
        const t0 = performance.now();
        const ids = await textToPiperIds(msg.text, espeakVoice(), config.phoneme_id_map);
        post({ type: 'phon', id: msg.id, phonemes: ids, ms: performance.now() - t0 });
      } else if (msg.cmd === 'run') {
        if (cancelled.has(msg.id)) { cancelled.delete(msg.id); return; }
        const t0 = performance.now();
        const audio = await run(msg.phonemes, msg.voice, msg.speed || 1);
        post({ type: 'audio', id: msg.id, audio, ms: performance.now() - t0 }, [audio.buffer]);
      } else if (msg.cmd === 'remove') {
        const c = await caches.open(CACHE);
        await c.delete(KEY + msg.voice + '.onnx'); await c.delete(KEY + msg.voice + '.json');
        if (sessionVoice === msg.voice) { try { await session.release(); } catch {} session = null; sessionVoice = null; }
        post({ type: 'removed', id: msg.id });
      }
    } catch (err) {
      post({ type: 'error', id: msg.id, error: err && err.message ? err.message : String(err) });
    }
  };
  if (msg.cmd === 'run') queue = queue.then(job); else job();
};
