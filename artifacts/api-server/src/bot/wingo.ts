export type WingoColor = "Red" | "Green" | "Violet";
export type WingoSize = "Big" | "Small";

export interface WingoResult {
  number: number;
  color: WingoColor;
  size: WingoSize;
  mixedColors: WingoColor[];
}

export function getWingoResult(num: number): WingoResult {
  let color: WingoColor;
  let mixedColors: WingoColor[];

  if (num === 0) {
    color = "Violet";
    mixedColors = ["Red", "Violet"];
  } else if (num === 5) {
    color = "Violet";
    mixedColors = ["Green", "Violet"];
  } else if ([2, 4, 6, 8].includes(num)) {
    color = "Red";
    mixedColors = ["Red"];
  } else {
    color = "Green";
    mixedColors = ["Green"];
  }

  const size: WingoSize = num >= 5 ? "Big" : "Small";

  return { number: num, color, size, mixedColors };
}

export function getColorFrequency(
  results: WingoResult[]
): Record<WingoColor, number> {
  const freq: Record<WingoColor, number> = { Red: 0, Green: 0, Violet: 0 };
  for (const r of results) {
    for (const c of r.mixedColors) {
      freq[c]++;
    }
  }
  return freq;
}

export function colorEmoji(color: WingoColor): string {
  switch (color) {
    case "Red":
      return "🔴";
    case "Green":
      return "🟢";
    case "Violet":
      return "🟣";
  }
}

// Full display for a result — shows mixed colors for 0 and 5
// 0 → 🔴🟣 Red+Violet   5 → 🟢🟣 Green+Violet   others → 🔴 Red / 🟢 Green
export function resultColorDisplay(result: WingoResult): string {
  if (result.number === 0) return "🔴🟣 Red+Violet";
  if (result.number === 5) return "🟢🟣 Green+Violet";
  return `${colorEmoji(result.color)} ${result.color}`;
}

// Short emoji-only version (for compact displays)
export function resultColorEmoji(result: WingoResult): string {
  if (result.number === 0) return "🔴🟣";
  if (result.number === 5) return "🟢🟣";
  return colorEmoji(result.color);
}

export function sizeEmoji(size: WingoSize): string {
  return size === "Big" ? "🔼 Big" : "🔽 Small";
}

export function checkColorWin(
  predicted: WingoColor,
  actual: WingoResult
): boolean {
  return actual.mixedColors.includes(predicted);
}

export function getNumbersForColor(color: WingoColor): number[] {
  if (color === "Red") return [0, 2, 4, 6, 8];
  if (color === "Green") return [1, 3, 5, 7, 9];
  return [0, 5];
}

export function getBestNumberForColor(
  color: WingoColor,
  recentNumbers: number[]
): number {
  const candidates = getNumbersForColor(color);
  const freq = new Map<number, number>();
  for (const n of candidates) freq.set(n, 0);

  for (const n of recentNumbers) {
    if (candidates.includes(n)) {
      freq.set(n, (freq.get(n) ?? 0) + 1);
    }
  }

  let leastFreq = Infinity;
  let pick = candidates[0]!;
  for (const [num, count] of freq.entries()) {
    if (count < leastFreq) {
      leastFreq = count;
      pick = num;
    }
  }
  return pick;
}
