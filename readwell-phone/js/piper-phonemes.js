// Text → Piper phoneme ids (eSpeak NG phonemes mapped with the voice's own table).
import { normalizeText, phonemeLines } from './kokoro-phonemes.js';

/** Returns one id list per sentence: ^ _ (phoneme _)* $ as Piper expects. */
export async function textToPiperIds(text, espeakVoice, map) {
  const lines = await phonemeLines(normalizeText(text), espeakVoice);
  const id = (p) => (map && map[p] ? map[p][0] : undefined);
  const bos = id('^') ?? 1, eos = id('$') ?? 2, pad = id('_') ?? 0;
  return lines.map((phonemes) => {
    const ids = [bos, pad];
    for (const p of phonemes) { const v = id(p); if (v !== undefined) ids.push(v, pad); }
    ids.push(eos);
    return ids;
  }).filter((ids) => ids.length > 3);
}
