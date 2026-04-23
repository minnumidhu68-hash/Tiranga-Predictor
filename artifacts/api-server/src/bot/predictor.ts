import {
  WingoColor,
  WingoSize,
  WingoResult,
  getWingoResult,
} from "./wingo.js";

export interface SinglePrediction {
  color: WingoColor;
  size: WingoSize;
  number: number;
  confidence: string;
  strategy: string;
}

// ────────────────────────────────────────────────────────────────────────────
// HELPERS
// ────────────────────────────────────────────────────────────────────────────

function antiSize(s: WingoSize): WingoSize {
  return s === "Big" ? "Small" : "Big";
}

function getSizeStreak(results: WingoResult[]): { size: WingoSize; len: number } | null {
  if (results.length === 0) return null;
  const lastSize = results[results.length - 1]!.size;
  let len = 1;
  for (let i = results.length - 2; i >= 0; i--) {
    if (results[i]!.size === lastSize) len++;
    else break;
  }
  return { size: lastSize, len };
}

// Break a sequence of sizes into consecutive runs e.g. [B,B,S,S,S,B] → [2,3,1]
function getRunLengths(sizes: WingoSize[]): number[] {
  if (sizes.length === 0) return [];
  const runs: number[] = [];
  let cur = 1;
  for (let i = 1; i < sizes.length; i++) {
    if (sizes[i] === sizes[i - 1]) cur++;
    else { runs.push(cur); cur = 1; }
  }
  runs.push(cur);
  return runs;
}

// ────────────────────────────────────────────────────────────────────────────
// MULTI-WINDOW SIZE FREQUENCY ANALYSIS
// Analyses last 3, 5, 10, 20 rounds with decreasing weights.
// Returns a signed score: positive = Big, negative = Small.
// Also returns per-window notes for display.
// ────────────────────────────────────────────────────────────────────────────

interface FreqAnalysis {
  score: number;
  notes: string[];
  bigPct3: number;
  bigPct5: number;
  bigPct10: number;
  bigPct20: number;
}

function multiWindowFreq(results: WingoResult[]): FreqAnalysis {
  const windows = [
    { n: 3,  weight: 4.0 },
    { n: 5,  weight: 2.5 },
    { n: 10, weight: 1.5 },
    { n: 20, weight: 0.8 },
  ];

  let score = 0;
  const notes: string[] = [];
  const pcts: number[] = [];

  for (const { n, weight } of windows) {
    const slice = results.slice(-n);
    if (slice.length === 0) { pcts.push(50); continue; }
    const big = slice.filter((r) => r.size === "Big").length;
    const small = slice.length - big;
    const pct = Math.round((big / slice.length) * 100);
    pcts.push(pct);

    const diff = big - small;
    score += diff * weight;

    if (slice.length >= n) {
      if (big >= Math.ceil(n * 0.7))
        notes.push(`🔼${big}/${n}`);
      else if (small >= Math.ceil(n * 0.7))
        notes.push(`🔽${small}/${n}`);
    }
  }

  return {
    score,
    notes,
    bigPct3:  pcts[0] ?? 50,
    bigPct5:  pcts[1] ?? 50,
    bigPct10: pcts[2] ?? 50,
    bigPct20: pcts[3] ?? 50,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// PATTERN DETECTION  (with hysteresis / observation window)
//
//   STREAK      – same side keeps repeating (runs are long)
//   ALTERNATING – flips every round (BSBSBS…)
//   PAIR        – comes in groups of 2 (BBSSBBSS…)
//   TRIPLE      – comes in groups of 3 (BBBSSSBBB…)
//   MIXED       – no clear pattern; weighted frequency fallback
//
// KEY PRINCIPLE:
//   A pattern is only confirmed after seeing enough COMPLETED groups of it.
//   One or two outlier rounds do NOT switch the strategy — the game must
//   prove its new pattern consistently before we follow it.
// ────────────────────────────────────────────────────────────────────────────

type PatternType =
  | "STREAK"
  | "ALTERNATING"
  | "PAIR"
  | "TRIPLE"
  | "SHORT_REPEAT"      // 2-3 of same size in choppy game → bet opposite
  | "BUDDING_STREAK"    // 2-3 of same size in streaky game → follow (likely extends)
  | "POST_STREAK"       // long streak just ended → analyse new direction
  | "EXHAUSTION"        // 8+ same in a row → flip (break extreme streak)
  | "MIXED";

interface PatternResult {
  pattern: PatternType;
  confidence: number;
  description: string;
  positionInUnit: number;
}

const RECENT_RUNS    = 5;
const REQUIRED_MATCH = 4;  // 4/5 = 80%
const ALT_CONFIRM    = 6;  // 6 consecutive alternations confirms BSBSBS
const STREAK_CONFIRM = 4;  // 4+ same = confirmed streak (follow)
const EXHAUSTION_LEN = 8;  // 8+ same → extreme, expect break (flip)
const STREAKY_AVG    = 3.0; // avg recent run length to consider game "streaky"

function detectPattern(results: WingoResult[]): PatternResult {
  if (results.length < 6) {
    return { pattern: "MIXED", confidence: 0, description: "Observing — need more rounds", positionInUnit: 1 };
  }

  const sizes  = results.slice(-40).map((r) => r.size);
  const runs   = getRunLengths(sizes);
  const streak = getSizeStreak(results)!;

  const completedRuns   = runs.slice(0, -1);
  const recentCompleted = completedRuns.slice(-RECENT_RUNS);

  // ── 1. ALTERNATING ───────────────────────────────────────────────────────
  if (results.length >= ALT_CONFIRM) {
    const last = results.slice(-ALT_CONFIRM).map((r) => r.size);
    let isAlt = true;
    for (let i = 1; i < last.length; i++) {
      if (last[i] === last[i - 1]) { isAlt = false; break; }
    }
    if (isAlt) {
      let altPairs = 0;
      for (let i = 1; i < sizes.length; i++) {
        if (sizes[i] !== sizes[i - 1]) altPairs++;
      }
      const confidence = altPairs / (sizes.length - 1);
      return {
        pattern: "ALTERNATING",
        confidence: Math.max(confidence, 0.88),
        description: `Alternating BSBSBS (${ALT_CONFIRM} confirmed, ${Math.round(confidence * 100)}% overall)`,
        positionInUnit: 1,
      };
    }
  }

  // ── 2. PAIR (BBSSBBSS) ───────────────────────────────────────────────────
  if (recentCompleted.length >= RECENT_RUNS) {
    const matchCount = recentCompleted.filter((r) => r === 2).length;
    if (matchCount >= REQUIRED_MATCH) {
      const confidence = matchCount / recentCompleted.length;
      const pos = Math.min(streak.len, 2) as 1 | 2;
      return {
        pattern: "PAIR",
        confidence,
        description: `Pair BBSS (${matchCount}/${recentCompleted.length} runs, pos ${pos}/2)`,
        positionInUnit: pos,
      };
    }
  }

  // ── 3. TRIPLE (BBBSSSBBB) ────────────────────────────────────────────────
  if (recentCompleted.length >= RECENT_RUNS) {
    const matchCount = recentCompleted.filter((r) => r === 3).length;
    if (matchCount >= REQUIRED_MATCH) {
      const confidence = matchCount / recentCompleted.length;
      const pos = Math.min(streak.len, 3);
      return {
        pattern: "TRIPLE",
        confidence,
        description: `Triple BBBSSS (${matchCount}/${recentCompleted.length} runs, pos ${pos}/3)`,
        positionInUnit: pos,
      };
    }
  }

  // ── 4. EXHAUSTION ───────────────────────────────────────────────────────
  // Extreme streak (≥8) — high probability the game flips soon. Bet opposite.
  if (streak.len >= EXHAUSTION_LEN) {
    const confidence = Math.min(0.58 + (streak.len - EXHAUSTION_LEN + 1) * 0.04, 0.82);
    return {
      pattern: "EXHAUSTION",
      confidence,
      description: `Exhaustion (${streak.len}× ${streak.size} — extreme, expect break)`,
      positionInUnit: streak.len,
    };
  }

  // ── 5. STREAK (4-7 same) ────────────────────────────────────────────────
  if (streak.len >= STREAK_CONFIRM) {
    const confidence = Math.min(0.55 + streak.len * 0.04, 0.90);
    return {
      pattern: "STREAK",
      confidence,
      description: `Streak ${streak.len}× ${streak.size} in a row`,
      positionInUnit: streak.len,
    };
  }

  // ── 6. POST_STREAK ──────────────────────────────────────────────────────
  // A streak (≥4) just ended and the game has flipped 1-3 rounds ago.
  // The new direction often forms its own streak OR alternates back.
  if (completedRuns.length > 0) {
    const lastCompleted = completedRuns[completedRuns.length - 1]!;
    if (lastCompleted >= STREAK_CONFIRM && streak.len <= 3) {
      const confidence = Math.min(0.60 + lastCompleted * 0.02, 0.80);
      return {
        pattern: "POST_STREAK",
        confidence,
        description: `Post-streak (broke ${lastCompleted}× run, now ${streak.len}× ${streak.size})`,
        positionInUnit: streak.len,
      };
    }
  }

  // ── 7. SHORT_REPEAT or BUDDING_STREAK (2-3 same — adaptive) ─────────────
  // Decide based on whether the game has been streaky or choppy lately.
  // Streaky game (avg recent run ≥ 3) → likely extends → FOLLOW (BUDDING_STREAK).
  // Choppy game (avg recent run < 3)  → likely flips  → ANTI  (SHORT_REPEAT).
  if (streak.len === 2 || streak.len === 3) {
    const recentForAvg = completedRuns.slice(-8);
    const avgRun = recentForAvg.length > 0
      ? recentForAvg.reduce((a, b) => a + b, 0) / recentForAvg.length
      : 1.5;

    if (avgRun >= STREAKY_AVG) {
      const confidence = streak.len === 3 ? 0.64 : 0.58;
      return {
        pattern: "BUDDING_STREAK",
        confidence,
        description: `Budding streak ${streak.len}× ${streak.size} (avg run ${avgRun.toFixed(1)} → likely extends)`,
        positionInUnit: streak.len,
      };
    }

    const confidence = streak.len === 3 ? 0.64 : 0.58;
    return {
      pattern: "SHORT_REPEAT",
      confidence,
      description: `Short repeat ${streak.len}× ${streak.size} (avg run ${avgRun.toFixed(1)} → expect flip)`,
      positionInUnit: streak.len,
    };
  }

  // ── 8. MIXED ─────────────────────────────────────────────────────────────
  const observedStr = recentCompleted.length > 0
    ? `${recentCompleted.length}/${RECENT_RUNS} runs watched`
    : "Observing";
  return {
    pattern: "MIXED",
    confidence: 0.4,
    description: `${observedStr}, streak ${streak.len}× ${streak.size}`,
    positionInUnit: 1,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// SIZE PREDICTION FROM PATTERN + MULTI-WINDOW FREQUENCY VOTE
//
// Pattern gives the primary signal.
// Multi-window frequency acts as a secondary confirmation / tie-breaker.
// If pattern is MIXED, frequency is the entire signal.
// ────────────────────────────────────────────────────────────────────────────

interface SizePrediction {
  size: WingoSize;
  reason: string;
  strength: "very-high" | "high" | "medium" | "low";
  freqNote: string;
}

function predictSizeFromPattern(
  results: WingoResult[],
  patternResult: PatternResult
): SizePrediction {
  const streak = getSizeStreak(results)!;
  const lastSize = streak.size;
  const { pattern, confidence, description, positionInUnit } = patternResult;
  const freq = multiWindowFreq(results);

  const freqNote = freq.notes.length > 0
    ? ` | Recent: ${freq.notes.join(" ")}`
    : ` | B:${freq.bigPct5}%/5 ${freq.bigPct10}%/10`;

  const strengthFromConf: SizePrediction["strength"] =
    confidence >= 0.85 ? "very-high" :
    confidence >= 0.70 ? "high" :
    confidence >= 0.55 ? "medium" : "low";

  switch (pattern) {
    case "ALTERNATING":
      return {
        size: antiSize(lastSize),
        reason: `🔄 ${description} → ${antiSize(lastSize)}`,
        strength: strengthFromConf,
        freqNote,
      };

    case "PAIR":
      if (positionInUnit === 1) {
        return {
          size: lastSize,
          reason: `👥 ${description} → stay ${lastSize} (complete pair)`,
          strength: strengthFromConf,
          freqNote,
        };
      } else {
        return {
          size: antiSize(lastSize),
          reason: `👥 ${description} → switch to ${antiSize(lastSize)} (pair done)`,
          strength: strengthFromConf,
          freqNote,
        };
      }

    case "TRIPLE":
      if (positionInUnit < 3) {
        return {
          size: lastSize,
          reason: `🔺 ${description} → stay ${lastSize} (pos ${positionInUnit}/3)`,
          strength: strengthFromConf,
          freqNote,
        };
      } else {
        return {
          size: antiSize(lastSize),
          reason: `🔺 ${description} → switch to ${antiSize(lastSize)} (triple done)`,
          strength: strengthFromConf,
          freqNote,
        };
      }

    case "STREAK": {
      // 4-7 same — adaptive: usually follow, but break if the side is already
      // over-represented in the recent window (over-stretched → likely flips),
      // or if we're at the upper end (6-7) where break risk grows.
      const sidePct10 = lastSize === "Big" ? freq.bigPct10 : 100 - freq.bigPct10;
      const sidePct20 = lastSize === "Big" ? freq.bigPct20 : 100 - freq.bigPct20;
      const overStretched = sidePct10 >= 75 || sidePct20 >= 70;
      const upperEnd = streak.len >= 6;

      if (overStretched && upperEnd) {
        return {
          size: antiSize(lastSize),
          reason: `📈 ${description} → BREAK to ${antiSize(lastSize)} (over-stretched ${sidePct10}%/10)`,
          strength: strengthFromConf,
          freqNote,
        };
      }
      if (overStretched && streak.len >= 5) {
        return {
          size: antiSize(lastSize),
          reason: `📈 ${description} → BREAK to ${antiSize(lastSize)} (${sidePct10}%/10 too dominant)`,
          strength: "medium",
          freqNote,
        };
      }
      return {
        size: lastSize,
        reason: `📈 ${description} → follow ${lastSize}`,
        strength: strengthFromConf,
        freqNote,
      };
    }

    case "EXHAUSTION":
      // 8+ same in a row → game very likely flips → bet opposite.
      return {
        size: antiSize(lastSize),
        reason: `💥 ${description} → flip to ${antiSize(lastSize)}`,
        strength: strengthFromConf,
        freqNote,
      };

    case "BUDDING_STREAK":
      // 2-3 same in a streaky game → follow (likely extends into longer streak).
      return {
        size: lastSize,
        reason: `🌱 ${description} → follow ${lastSize}`,
        strength: strengthFromConf,
        freqNote,
      };

    case "POST_STREAK":
      // The new direction (lastSize) is the OPPOSITE of the broken streak.
      // If only 1-2 in this new direction → continue it (a new streak may
      // be forming). If we've already hit 3 in the new direction without
      // becoming a confirmed streak, the game often flips back.
      if (positionInUnit <= 2) {
        return {
          size: lastSize,
          reason: `🪃 ${description} → continue new dir ${lastSize}`,
          strength: strengthFromConf,
          freqNote,
        };
      }
      return {
        size: antiSize(lastSize),
        reason: `🪃 ${description} → flip to ${antiSize(lastSize)} (3× without confirm)`,
        strength: strengthFromConf,
        freqNote,
      };

    case "SHORT_REPEAT":
      // 2-3 of same size with no confirmed pair/triple → mean reversion.
      return {
        size: antiSize(lastSize),
        reason: `🔁 ${description} → bet ${antiSize(lastSize)} (anti short-streak)`,
        strength: strengthFromConf,
        freqNote,
      };

    case "MIXED":
    default:
      return frequencyPrediction(results, freq);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// WEIGHTED FREQUENCY PREDICTION (used when no pattern is detected)
// Uses 4 windows with heavy weight on the most recent rounds.
// ────────────────────────────────────────────────────────────────────────────

function frequencyPrediction(results: WingoResult[], freq?: FreqAnalysis): SizePrediction {
  const f = freq ?? multiWindowFreq(results);
  const streak = getSizeStreak(results)!;

  // Slight continuation bias for the last side seen
  const biasMult = streak.size === "Big" ? 0.3 : -0.3;
  const totalScore = f.score + biasMult;

  const winner: WingoSize = totalScore >= 0 ? "Big" : "Small";

  const notes: string[] = [];
  if (f.bigPct3 >= 67) notes.push(`🔼${f.bigPct3}%/3`);
  else if (f.bigPct3 <= 33) notes.push(`🔽${100 - f.bigPct3}%/3`);
  if (f.bigPct5 >= 70) notes.push(`🔼${f.bigPct5}%/5`);
  else if (f.bigPct5 <= 30) notes.push(`🔽${100 - f.bigPct5}%/5`);
  if (f.bigPct10 >= 70) notes.push(`🔼${f.bigPct10}%/10`);
  else if (f.bigPct10 <= 30) notes.push(`🔽${100 - f.bigPct10}%/10`);

  if (notes.length === 0)
    notes.push(`${streak.len}× ${streak.size} — balanced, following trend`);

  const absScore = Math.abs(totalScore);
  const strength: SizePrediction["strength"] =
    absScore >= 5.0 ? "very-high" :
    absScore >= 3.0 ? "high" :
    absScore >= 1.5 ? "medium" : "low";

  const freqNote = ` | B:${f.bigPct3}%/3 ${f.bigPct5}%/5 ${f.bigPct10}%/10 ${f.bigPct20}%/20`;

  return {
    size: winner,
    reason: notes.join(" "),
    strength,
    freqNote,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// COLOR SELECTION — purely derived from size, using frequency within that size
// Color is secondary; size is the bet. Pick the dominant color for the size.
// ────────────────────────────────────────────────────────────────────────────

// Big (5-9): Green=5,7,9  Red=6,8
// Small(0-4): Red=0,2,4   Green=1,3
function bestColorForSize(
  size: WingoSize,
  recentNums: number[]
): { color: WingoColor; number: number } {
  const colorMap: Record<string, number[]> =
    size === "Big"
      ? { Green: [5, 7, 9], Red: [6, 8] }
      : { Red: [0, 2, 4], Green: [1, 3] };

  const colorCandidates: WingoColor[] = size === "Big" ? ["Green", "Red"] : ["Red", "Green"];
  const sizeNumbers = size === "Big" ? [5, 6, 7, 8, 9] : [0, 1, 2, 3, 4];
  const recentInSize = recentNums.filter((n) => sizeNumbers.includes(n)).slice(-15);

  // Pick color that appeared less recently within this size (due)
  let bestColor: WingoColor = colorCandidates[0]!;
  let minFreq = Infinity;
  for (const color of colorCandidates) {
    const freq = recentInSize.filter((n) => (colorMap[color] ?? []).includes(n)).length;
    if (freq < minFreq) { minFreq = freq; bestColor = color; }
  }

  // Pick least-frequent number within the chosen color
  const candidates = colorMap[bestColor] ?? [];
  const freqMap = new Map<number, number>();
  for (const n of candidates) freqMap.set(n, 0);
  for (const n of recentNums.slice(-20)) {
    if (candidates.includes(n)) freqMap.set(n, (freqMap.get(n) ?? 0) + 1);
  }
  let leastFreq = Infinity, pick = candidates[0]!;
  for (const [num, cnt] of freqMap.entries()) {
    if (cnt < leastFreq) { leastFreq = cnt; pick = num; }
  }

  return { color: bestColor, number: pick };
}

// Telegram Markdown treats `_` as italic delimiter, so any underscores
// inside the strategy text break message rendering and cause the entire
// prediction to fail to send. Convert to hyphens for display only.
function patternDisplay(p: PatternType): string {
  return p.replace(/_/g, "-");
}

function confidenceLabel(strength: SizePrediction["strength"], level: number): string {
  if (level >= 3 && strength === "very-high") return "🔥 Maximum";
  if (strength === "very-high") return "Very High";
  if (strength === "high") return "High";
  if (strength === "medium") return "Medium";
  return "Low — enter more results";
}

// ────────────────────────────────────────────────────────────────────────────
// LEVELS 1-4 (Martingale recovery chain)
// All levels use the same size prediction engine.
// Color is always picked purely based on what's due for the predicted size.
// ────────────────────────────────────────────────────────────────────────────

export function predictLevel1(results: WingoResult[]): SinglePrediction {
  const recentNums = results.map((r) => r.number);

  if (results.length === 0) {
    return { color: "Green", size: "Big", number: 9, confidence: "Low — enter results", strategy: "No history yet" };
  }

  if (results.length < 3) {
    const sp = frequencyPrediction(results);
    const { color, number } = bestColorForSize(sp.size, recentNums);
    return { color, size: sp.size, number, confidence: "Low — enter more results", strategy: sp.reason };
  }

  const patternResult = detectPattern(results);
  const sp = predictSizeFromPattern(results, patternResult);
  const { color, number } = bestColorForSize(sp.size, recentNums);

  const freq = multiWindowFreq(results);
  const sizeBar = `B:${freq.bigPct3}%/3 ${freq.bigPct5}%/5 ${freq.bigPct10}%/10`;

  return {
    color,
    size: sp.size,
    number,
    confidence: confidenceLabel(sp.strength, 1),
    strategy: `[${patternDisplay(patternResult.pattern)}] ${sp.reason}${sp.freqNote ?? ""} | Size: ${sizeBar}`,
  };
}

export function predictLevel2(results: WingoResult[], _level1ActualColor: WingoColor): SinglePrediction {
  const recentNums = results.map((r) => r.number);
  const patternResult = detectPattern(results);
  const sp = predictSizeFromPattern(results, patternResult);
  const { color, number } = bestColorForSize(sp.size, recentNums);

  const freq = multiWindowFreq(results);
  const sizeBar = `B:${freq.bigPct3}%/3 ${freq.bigPct5}%/5 ${freq.bigPct10}%/10`;

  return {
    color, size: sp.size, number,
    confidence: confidenceLabel(sp.strength, 2),
    strategy: `[L2][${patternDisplay(patternResult.pattern)}] ${sp.reason}${sp.freqNote ?? ""} | Size: ${sizeBar}`,
  };
}

export function predictLevel3(results: WingoResult[], _level2ActualColor: WingoColor): SinglePrediction {
  const recentNums = results.map((r) => r.number);
  const patternResult = detectPattern(results);
  const sp = predictSizeFromPattern(results, patternResult);
  const { color, number } = bestColorForSize(sp.size, recentNums);

  const freq = multiWindowFreq(results);
  const sizeBar = `B:${freq.bigPct3}%/3 ${freq.bigPct5}%/5 ${freq.bigPct10}%/10 ${freq.bigPct20}%/20`;

  return {
    color, size: sp.size, number,
    confidence: confidenceLabel(sp.strength, 3),
    strategy: `[L3][${patternDisplay(patternResult.pattern)}] ${sp.reason}${sp.freqNote ?? ""} | Size: ${sizeBar}`,
  };
}

export function predictLevel4(results: WingoResult[], _level3ActualColor: WingoColor): SinglePrediction {
  const recentNums = results.map((r) => r.number);
  const patternResult = detectPattern(results);
  const sp = predictSizeFromPattern(results, patternResult);
  const { color, number } = bestColorForSize(sp.size, recentNums);

  const freq = multiWindowFreq(results);
  const sizeBar = `B:${freq.bigPct3}%/3 ${freq.bigPct5}%/5 ${freq.bigPct10}%/10 ${freq.bigPct20}%/20`;

  return {
    color, size: sp.size, number,
    confidence: "🔥 Maximum — Final Recovery Level",
    strategy: `[L4 FINAL][${patternDisplay(patternResult.pattern)}] ${sp.reason}${sp.freqNote ?? ""} | Size: ${sizeBar}`,
  };
}

export function buildRecentResults(cachedNumbers: number[]): WingoResult[] {
  return cachedNumbers.map((n) => getWingoResult(n));
}

// ────────────────────────────────────────────────────────────────────────────
// CONFIDENCE MODE — only predict when ≥3 of 4 independent signals agree.
// Otherwise return null → bot tells user to SKIP this round.
// ────────────────────────────────────────────────────────────────────────────

export interface ConfidenceCheck {
  prediction: SinglePrediction | null;   // null → SKIP
  agree: number;                          // 0..4
  total: number;                          // 4
  votes: { name: string; vote: WingoSize }[];
  reason: string;
}

function patternVote(results: WingoResult[]): WingoSize {
  if (results.length < 3) return frequencyPrediction(results).size;
  const pr = detectPattern(results);
  return predictSizeFromPattern(results, pr).size;
}

function freqVote(results: WingoResult[]): WingoSize {
  return frequencyPrediction(results).size;
}

function momentumVote(results: WingoResult[]): WingoSize {
  // Last 3 rounds: which side won the most?
  const last3 = results.slice(-3);
  if (last3.length === 0) return "Big";
  const big = last3.filter((r) => r.size === "Big").length;
  return big >= 2 ? "Big" : "Small";
}

function runTrendVote(results: WingoResult[]): WingoSize {
  // If last completed run was long (≥4) we lean toward continuation of CURRENT side.
  // If last completed run was short (1-2) we lean toward extending current side too,
  // because current side is the new direction. Tie-break: lastSize.
  const streak = getSizeStreak(results);
  if (!streak) return "Big";
  const sizes = results.slice(-30).map((r) => r.size);
  const runs = getRunLengths(sizes);
  if (runs.length < 2) return streak.size;
  const lastCompleted = runs[runs.length - 2]!;
  // After a long completed run, the new direction tends to extend at least 2.
  // If we are at streak.len 1-2 in the new direction, continue it.
  if (lastCompleted >= 4 && streak.len <= 2) return streak.size;
  // Otherwise vote with frequency
  return freqVote(results);
}

export function predictWithConfidence(
  results: WingoResult[],
  level: number,
): ConfidenceCheck {
  const recentNums = results.map((r) => r.number);

  if (results.length < 6) {
    return {
      prediction: null,
      agree: 0,
      total: 4,
      votes: [],
      reason: "Need at least 6 rounds before confidence mode can vote",
    };
  }

  const votes: { name: string; vote: WingoSize }[] = [
    { name: "Pattern",   vote: patternVote(results) },
    { name: "Frequency", vote: freqVote(results) },
    { name: "Momentum",  vote: momentumVote(results) },
    { name: "RunTrend",  vote: runTrendVote(results) },
  ];

  const bigVotes   = votes.filter((v) => v.vote === "Big").length;
  const smallVotes = 4 - bigVotes;
  const winnerSize: WingoSize = bigVotes > smallVotes ? "Big" : "Small";
  const agree = Math.max(bigVotes, smallVotes);

  if (agree < 3) {
    return {
      prediction: null,
      agree,
      total: 4,
      votes,
      reason: `Signals split ${bigVotes}-${smallVotes} → no clear edge`,
    };
  }

  const { color, number } = bestColorForSize(winnerSize, recentNums);
  const breakdown = votes.map((v) => `${v.name}=${v.vote === "Big" ? "B" : "S"}`).join(" ");
  const confLabel = agree === 4 ? "🔥 Maximum (4/4)" : "Very High (3/4)";

  return {
    prediction: {
      color,
      size: winnerSize,
      number,
      confidence: confLabel,
      strategy: `[CONF L${level}] ${agree}/4 agree → ${winnerSize} | ${breakdown}`,
    },
    agree,
    total: 4,
    votes,
    reason: `${agree}/4 signals agree on ${winnerSize}`,
  };
}
