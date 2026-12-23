// Pure measurements over 10 ms level envelopes and mono samples. They report; the caller decides what to edit.

/** Index ranges [from, to) whose level stays below the threshold. */
export function quietRuns(levels, thresholdDb) {
  const runs = [];
  let from = -1;
  for (let i = 0; i <= levels.length; i++) {
    const quiet = i < levels.length && levels[i] < thresholdDb;
    if (quiet && from < 0) from = i;
    if (!quiet && from >= 0) { runs.push([from, i]); from = -1; }
  }
  return runs;
}

export function percentile(values, share) {
  if (!values.length) return null;
  const sorted = Float64Array.from(values).sort();
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))] * 10) / 10;
}

/** Level changes relative to a one-second average, so constant noise and gain do not matter. */
function features(levels) {
  const half = 50, total = new Float64Array(levels.length + 1), out = new Float64Array(levels.length);
  for (let i = 0; i < levels.length; i++) total[i + 1] = total[i] + Math.max(-70, levels[i]);
  for (let i = 0; i < levels.length; i++) {
    const from = Math.max(0, i - half), to = Math.min(levels.length, i + half + 1);
    out[i] = Math.max(-20, Math.min(20, Math.max(-70, levels[i]) - (total[to] - total[from]) / (to - from)));
  }
  return out;
}

function fft(re, im, inverse) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let size = 2; size <= n; size *= 2) {
    const half = size / 2, step = (inverse ? 2 : -2) * Math.PI / size;
    const cos = new Float64Array(half), sin = new Float64Array(half);
    for (let k = 0; k < half; k++) { cos[k] = Math.cos(step * k); sin[k] = Math.sin(step * k); }
    for (let start = 0; start < n; start += size)
      for (let k = 0; k < half; k++) {
        const a = start + k, b = a + half;
        const x = re[b] * cos[k] - im[b] * sin[k], y = re[b] * sin[k] + im[b] * cos[k];
        re[b] = re[a] - x; im[b] = im[a] - y; re[a] += x; im[a] += y;
      }
  }
}

/** Best lag (in windows) where a[t + lag] matches b[t], with its correlation and the runner-up. */
export function bestLag(levelsA, levelsB, minimumOverlap = 200) {
  const a = features(levelsA), b = features(levelsB);
  if (Math.min(a.length, b.length) < minimumOverlap) return null;
  let size = 1;
  while (size < a.length + b.length) size *= 2;
  const ar = new Float64Array(size), ai = new Float64Array(size), br = new Float64Array(size), bi = new Float64Array(size);
  ar.set(a); br.set(b);
  fft(ar, ai, false); fft(br, bi, false);
  for (let i = 0; i < size; i++) {
    const re = ar[i] * br[i] + ai[i] * bi[i], im = ai[i] * br[i] - ar[i] * bi[i];
    ar[i] = re; ai[i] = im;
  }
  fft(ar, ai, true);
  const energy = (x) => { const sum = new Float64Array(x.length + 1); for (let i = 0; i < x.length; i++) sum[i + 1] = sum[i] + x[i] * x[i]; return sum; };
  const ea = energy(a), eb = energy(b), shorter = Math.min(a.length, b.length);
  // A short overlap can match by chance, so weigh it down and require a real one.
  const required = Math.max(minimumOverlap, Math.floor(shorter * 0.2));
  const lags = a.length + b.length - 1, score = new Float64Array(lags), match = new Float64Array(lags);
  let best = -1;
  for (let i = 0; i < lags; i++) {
    const lag = i - (b.length - 1), from = Math.max(0, lag), to = Math.min(a.length, b.length + lag), overlap = to - from;
    if (overlap < required) continue;
    const norm = Math.sqrt((ea[to] - ea[from]) * (eb[to - lag] - eb[from - lag]));
    if (!(norm > 0)) continue;
    match[i] = ar[(lag + size) % size] / size / norm;
    score[i] = match[i] * Math.sqrt(overlap / shorter);
    if (best < 0 || score[i] > score[best]) best = i;
  }
  if (best < 0 || !(score[best] > 0)) return null;
  let second = 0;
  for (let i = 0; i < lags; i++) if (Math.abs(i - best) > 50 && score[i] > second) second = score[i];
  return { lag: best - (b.length - 1), correlation: match[best], distinctness: second > 0 ? score[best] / second : Infinity };
}

/**
 * Whether two recordings hold the same sound. Different speech often has a similar rhythm by chance,
 * so the waveform must agree too, or the levels must match far better than chance allows.
 */
export function isSameSound({ correlation, distinctness }, waveform) {
  if (correlation < 0.4 || distinctness < 1.3) return false;
  return (waveform !== null && waveform >= 0.3) || (correlation >= 0.75 && distinctness >= 1.6);
}

/** Offset k where a[i] matches b[i + k]; b must be longer than a. Polarity may be inverted. */
export function bestShift(a, b) {
  let ea = 0, eb = 0;
  for (let i = 0; i < a.length; i++) { ea += a[i] * a[i]; eb += b[i] * b[i]; }
  let best = { shift: 0, correlation: 0 };
  for (let k = 0; k + a.length <= b.length; k++) {
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += a[i] * b[i + k];
    const correlation = ea > 0 && eb > 0 ? Math.abs(sum) / Math.sqrt(ea * eb) : 0;
    if (correlation > best.correlation) best = { shift: k, correlation };
    if (k + a.length < b.length) eb += b[k + a.length] ** 2 - b[k] ** 2;
  }
  return best;
}
