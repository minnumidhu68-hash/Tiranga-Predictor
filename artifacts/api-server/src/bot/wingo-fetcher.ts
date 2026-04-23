import axios from "axios";
import { logger } from "../lib/logger.js";

export interface WingoApiResult {
  period: string;
  number: number;
  color: string;
  size: string;
}

// Known WinGo platform base URLs — tried automatically, no login needed
export const KNOWN_PLATFORMS: { label: string; url: string }[] = [
  { label: "91Club",       url: "https://api.91club.in" },
  { label: "91Club (www)", url: "https://www.91club.bet" },
  { label: "Daman Games",  url: "https://www.damangames.in" },
  { label: "Daman Club",   url: "https://www.damanclub.com" },
  { label: "TC Lottery",   url: "https://www.tclottery.help" },
  { label: "TC Games",     url: "https://www.tcgames.co" },
  { label: "DiuWin",       url: "https://www.diuwin.com" },
  { label: "Tiranga",      url: "https://www.tiranga.games" },
  { label: "55Club",       url: "https://www.55club.co" },
  { label: "BDGWin",       url: "https://www.bdgwin.com" },
  { label: "MCW",          url: "https://www.mcw.live" },
  { label: "Lottery7",     url: "https://www.lottery7.in" },
  { label: "MantriMall",   url: "https://www.mantrimall.in" },
  { label: "Yolo247",      url: "https://www.yolo247.in" },
];

// All known API paths used by WinGo clone platforms
const API_PATHS = [
  "/api/webapi/GetNoaverageEmerdList",
  "/api/webapi/GetEmerdList",
  "/webapi/GetNoaverageEmerdList",
  "/api/webapi/GetEmerdListByPage",
  "/api/webapi/GetWinGoEmerdList",
];

function buildBody(typeId = 1) {
  return { pageSize: 10, pageNo: 1, typeId, language: 0 };
}

function normaliseColor(raw: string): string {
  const s = raw.toLowerCase();
  if (s.includes("red")) return "Red";
  if (s.includes("green")) return "Green";
  if (s.includes("violet") || s.includes("purple")) return "Violet";
  return raw;
}

function normaliseSize(raw: string): string {
  const s = raw.toLowerCase();
  if (s.includes("big") || s === "b") return "Big";
  if (s.includes("small") || s === "s") return "Small";
  return raw;
}

function parseResultList(data: any): WingoApiResult[] {
  const list: any[] =
    data?.data?.list ??
    data?.data?.data ??
    data?.data?.result ??
    data?.list ??
    data?.result ??
    [];

  if (!Array.isArray(list) || list.length === 0) return [];

  return list
    .map((item: any) => {
      const period =
        item.issueNumber ?? item.period ?? item.issue ?? item.periodNum ?? item.issueNo ?? "";
      const numRaw =
        item.number ?? item.num ?? item.openCode ?? item.result ?? item.winNumber ?? "";
      const number = parseInt(String(numRaw), 10);
      const color = normaliseColor(
        item.colour ?? item.color ?? item.openColor ?? item.winColor ?? ""
      );
      const size = normaliseSize(
        item.big_small ?? item.size ?? item.bigSmall ?? item.openSize ?? item.winSize ?? ""
      );
      return { period: String(period), number, color, size };
    })
    .filter((r) => !isNaN(r.number) && r.number >= 0 && r.number <= 9);
}

// Try a single platform URL + path combination, with optional token
async function tryFetch(
  baseUrl: string,
  path: string,
  token = ""
): Promise<WingoApiResult[]> {
  const url = baseUrl.replace(/\/$/, "") + path;
  const headers: Record<string, string> = {
    "Content-Type": "application/json;charset=UTF-8",
    Accept: "application/json, text/plain, */*",
    "User-Agent": "Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36",
    "Accept-Language": "en-US,en;q=0.9",
    Origin: baseUrl,
    Referer: baseUrl + "/",
  };
  if (token) headers["token"] = token;

  const res = await axios.post(url, buildBody(1), {
    headers,
    timeout: 8000,
    validateStatus: () => true,
  });

  if (res.status !== 200 || typeof res.data !== "object") return [];
  return parseResultList(res.data);
}

// Fetch latest result from a configured platform (token is optional)
export async function fetchLatestResult(
  baseUrl: string,
  token = "",
  expectedPeriod?: string
): Promise<WingoApiResult | null> {
  for (const path of API_PATHS) {
    try {
      const results = await tryFetch(baseUrl, path, token);
      if (results.length === 0) continue;

      if (expectedPeriod) {
        const match = results.find((r) => r.period === expectedPeriod);
        if (match) return match;
      }
      return results[0] ?? null;
    } catch (err: any) {
      logger.debug({ err: err?.message, path }, "API path failed");
    }
  }
  return null;
}

// Validate that a platform URL works (no token required)
export async function validateApiUrl(
  baseUrl: string,
  token = ""
): Promise<{ ok: boolean; message: string; result?: WingoApiResult }> {
  for (const path of API_PATHS) {
    try {
      const results = await tryFetch(baseUrl, path, token);
      if (results.length > 0) {
        const latest = results[0]!;
        return {
          ok: true,
          message:
            `✅ *Connected!* Got ${results.length} results.\n` +
            `Latest period: \`${latest.period}\` — Number: *${latest.number}* ${latest.color}`,
          result: latest,
        };
      }
    } catch (err: any) {
      logger.debug({ err: err?.message, path }, "Validation path failed");
    }
  }
  return {
    ok: false,
    message: "❌ Could not get results. The platform may block outside requests or use a different API format.",
  };
}

// Auto-scan all known platforms and return the first one that responds
export async function autoDetectPlatform(): Promise<{
  label: string;
  url: string;
  result: WingoApiResult;
} | null> {
  for (const platform of KNOWN_PLATFORMS) {
    try {
      const validation = await validateApiUrl(platform.url);
      if (validation.ok && validation.result) {
        logger.info({ platform: platform.label }, "Auto-detected working platform");
        return { label: platform.label, url: platform.url, result: validation.result };
      }
    } catch {
      // try next
    }
  }
  return null;
}

// Poll until a new period appears (different from knownPeriod)
export async function pollForNewResult(
  baseUrl: string,
  token = "",
  knownPeriod: string | null,
  maxAttempts = 3,
  intervalMs = 0
): Promise<WingoApiResult | null> {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    for (const path of API_PATHS) {
      try {
        const results = await tryFetch(baseUrl, path, token);
        if (results.length === 0) continue;
        const latest = results[0]!;
        if (!knownPeriod || latest.period !== knownPeriod) {
          return latest;
        }
      } catch {
        // try next path
      }
    }
    if (attempt < maxAttempts - 1 && intervalMs > 0) {
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }
  return null;
}
