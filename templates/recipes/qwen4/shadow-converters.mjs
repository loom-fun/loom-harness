// How the shadow replay (tools/submit-shadow.mjs, lib/shadow.ts) reads the qwen4 lanes' old result files.
//
// The lanes wrote a new summary shape almost every time; these converters cover the ones with per-pair numbers:
//   - per-metric tables (rows / metrics / summary / summary.rows) whose entries carry the legs (a1 b1 b2 a2, A1 B1 ...),
//     base and candidate arrays (base/cand, base_vals/cand_vals, A/B, baseline_all/candidate_all, st/cd, stack_reps/
//     <cand>_reps), or per-pair percentages (pair_pcts, pairs);
//   - leg lists (legs: {A: [...], B: [...]}, [{arm, m}], {A1: {...}, B1: {...}}) when the table has only means;
//   - gate reports: gate_hybrid_routing's overall_pass, a full gate's ALL_PASS, an A/B file's gate_pass (all "full50").
// Metric names are mapped to the bench adapter's (qwen4_abba.py): short/2k/32k/code/math/tool decode, greedy plain and
// sampled with _sampled (never _s: the harness reads a trailing _s as seconds); latency rows (an entry with *_ms keys)
// get _ms so lower is better. Microbench and compile reports are not A/B pairs and are skipped.
//
// Another project writes its own file like this one: export `converters`, each with pairs(json, file) and/or
// gate(json, file) returning undefined for files that are not its shape.

const isNum = (x) => typeof x === "number" && Number.isFinite(x);
const numArr = (x) => Array.isArray(x) && x.length > 0 && x.every(isNum);
const SKIP = /^(ready|wall|load|elapsed|dt|ct|pt|n|n_pairs|pairs|wins|pos_count)(_s)?$/i;
const DECODE = { decode_tps: "short", short: "short", dec_short: "short", essay: "short", prose: "short", dec_prose: "short", decode_tps_2k: "2k", "2k": "2k", prose_2k: "2k", decode_tps_32k: "32k", "32k": "32k", decode_tps_code: "code", code: "code", dec_code: "code", decode_tps_math: "math", math: "math", decode_tps_tool: "tool", tool: "tool" };

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/** A latency row: *_ms keys, or a gain/speedup whose sign says lower values won (the lanes' vision rows). */
function isLatency(e) {
  if (!e || typeof e !== "object") return false;
  if (Object.keys(e).some((k) => /_ms$/.test(k))) return true;
  const gain = [e.gain_pct, e.speedup_pct].find(isNum);
  const vals = entryPairs(e, true);
  if (gain === undefined || !vals?.length || Math.abs(gain) < 1e-9) return false;
  // Lanes computed the gain from medians: compare those, so a skewed mean cannot flip the reading.
  const d = median(vals.map(([, b]) => b)) - median(vals.map(([a]) => a));
  return d !== 0 && Math.sign(d) === -Math.sign(gain);
}

/** A lane's row name in the adapter's naming. */
export function normName(name, entry) {
  if (/_ms$/.test(name)) return name;
  if (isLatency(entry)) return `${name}_ms`;
  const c4 = /^agg_tps_c4([gs])$/.exec(name);
  if (c4) return c4[1] === "s" ? "c4_agg_tps_sampled" : "c4_agg_tps";
  const m = /^(.*?)_(greedy|sampled|g|s|sg|ss|stg|sts)$/.exec(name);
  const base = m ? m[1] : name;
  const sampled = m ? /^(sampled|s|ss|sts)$/.test(m[2]) : false;
  const d = DECODE[base];
  return `${d ? `decode_tps_${d}` : base}${sampled ? "_sampled" : ""}`;
}

const BASE_CAND = [["base_vals", "cand_vals"], ["base", "cand"], ["A", "B"], ["baseline_all", "candidate_all"], ["st", "cd"], ["a_vals", "b_vals"]];

/** Champion and candidate values per pair of one table entry, in ABBA order, or undefined (rawOnly: no percentages). */
export function entryPairs(e, rawOnly = false) {
  if (!e || typeof e !== "object") return undefined;
  for (const [a, b] of [["a", "b"], ["A", "B"]]) {
    if (isNum(e[`${a}1`]) && isNum(e[`${b}1`])) {
      const out = [];
      for (let i = 1; isNum(e[`${a}${i}`]) && isNum(e[`${b}${i}`]); i++) out.push([e[`${a}${i}`], e[`${b}${i}`]]);
      return out;
    }
  }
  for (const [a, b] of BASE_CAND) if (numArr(e[a]) && numArr(e[b]) && e[a].length === e[b].length) return e[a].map((x, i) => [x, e[b][i]]);
  const arrays = Object.entries(e).filter(([, v]) => numArr(v));
  if (arrays.length === 2 && arrays[0][1].length === arrays[1][1].length) {
    const isBase = (k) => /^(base|baseline|stack|champ|ref)(_|$)/i.test(k);
    const bi = arrays.findIndex(([k]) => isBase(k));
    if (bi >= 0 && !isBase(arrays[1 - bi][0]) && !/pct|pairs/i.test(arrays[1 - bi][0])) return arrays[bi][1].map((x, i) => [x, arrays[1 - bi][1][i]]);
  }
  if (rawOnly) return undefined;
  const pcts = numArr(e.pair_pcts) ? e.pair_pcts : numArr(e.pairs) ? e.pairs : undefined;
  if (pcts) return pcts.map((p) => [100, 100 * (1 + p / 100)]);
  return undefined;
}

function tableOf(j) {
  for (const t of [j.rows, j.metrics, j.summary?.rows, j.summary]) {
    if (t && typeof t === "object" && !Array.isArray(t) && Object.values(t).some((v) => v && typeof v === "object" && !Array.isArray(v))) return t;
  }
  return undefined;
}

/** Pairs from per-metric arrays: pair i holds every metric's i-th values. */
function fromTable(t) {
  const pairs = [];
  for (const [name, e] of Object.entries(t)) {
    if (SKIP.test(name)) continue;
    const vals = entryPairs(e);
    if (!vals) continue;
    const k = normName(name, e);
    vals.forEach(([a, b], i) => {
      if (!(a > 0 && b > 0)) return;
      pairs[i] ??= { order: i % 2 ? "BA" : "AB", champion: {}, candidate: {} };
      pairs[i].champion[k] = a;
      pairs[i].candidate[k] = b;
    });
  }
  return pairs.filter(Boolean);
}

const legValue = (v) => (isNum(v) ? v : v && typeof v === "object" ? [v.tps, v.agg_tps, v.value].find(isNum) : undefined);
function legMetrics(m) {
  const out = {};
  for (const [k, v] of Object.entries(m ?? {})) {
    const x = legValue(v);
    if (x !== undefined && x > 0 && !SKIP.test(k)) out[normName(k)] = x;
  }
  return out;
}

/** Pairs from leg lists: the i-th champion leg against the i-th candidate leg. */
function fromLegs(legs) {
  let A = [];
  let B = [];
  if (legs && !Array.isArray(legs) && Array.isArray(legs.A) && Array.isArray(legs.B)) [A, B] = [legs.A.map(legMetrics), legs.B.map(legMetrics)];
  else if (Array.isArray(legs) && legs.every((l) => l && (l.arm === "A" || l.arm === "B"))) {
    A = legs.filter((l) => l.arm === "A").map((l) => legMetrics(l.m ?? l.metrics ?? l.res));
    B = legs.filter((l) => l.arm === "B").map((l) => legMetrics(l.m ?? l.metrics ?? l.res));
  } else if (legs && !Array.isArray(legs)) {
    const named = Object.entries(legs).filter(([k]) => /^[AB]\d+$/.test(k)).sort(([a], [b]) => Number(a.slice(1)) - Number(b.slice(1)));
    A = named.filter(([k]) => k[0] === "A").map(([, v]) => legMetrics(v));
    B = named.filter(([k]) => k[0] === "B").map(([, v]) => legMetrics(v));
  }
  const n = Math.min(A.length, B.length);
  const pairs = [];
  for (let i = 0; i < n; i++) {
    const keys = Object.keys(A[i]).filter((k) => k in B[i]);
    if (keys.length) pairs.push({ order: i % 2 ? "BA" : "AB", champion: Object.fromEntries(keys.map((k) => [k, A[i][k]])), candidate: Object.fromEntries(keys.map((k) => [k, B[i][k]])) });
  }
  return pairs;
}

// A lane often named only the gate file of an A/B (X_full50.json) or only the A/B (X_ab3.json); the other sits next to it.
const SIBLINGS = [[/_(full50|c11_c12)\.json$/, "_ab3.json"], [/_ab3\.json$/, "_full50.json"]];

export const converters = [
  {
    name: "qwen4-ab",
    related: (file) => SIBLINGS.filter(([re]) => re.test(file)).map(([re, to]) => file.replace(re, to)),
    pairs(j) {
      if (!j || typeof j !== "object" || Array.isArray(j) || "compiled_entries" in j || "overall_pass" in j) return undefined;
      const t = tableOf(j);
      const fromT = t ? fromTable(t) : [];
      if (fromT.length) return fromT;
      const fromL = j.legs ? fromLegs(j.legs) : [];
      return fromL.length ? fromL : undefined;
    },
  },
  {
    name: "qwen4-gate",
    gate(j) {
      if (!j || typeof j !== "object") return undefined;
      if (typeof j.overall_pass === "boolean" && ("cross_config_matrix" in j || "case1_solo" in j || "case11_soak" in j)) return { name: "full50", pass: j.overall_pass };
      if (typeof j.ALL_PASS === "boolean") return { name: "full50", pass: j.ALL_PASS };
      if (typeof j.gate_pass === "boolean") return { name: "full50", pass: j.gate_pass };
      return undefined;
    },
  },
];
