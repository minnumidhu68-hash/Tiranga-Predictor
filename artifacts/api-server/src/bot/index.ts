import { Telegraf, Markup } from "telegraf";
import { db } from "@workspace/db";
import {
  predictionsTable,
  wingoResultsCache,
  userSettingsTable,
} from "@workspace/db";
import { desc, eq, and, sql } from "drizzle-orm";
import {
  predictLevel1,
  predictLevel2,
  predictLevel3,
  predictLevel4,
  predictWithConfidence,
  buildRecentResults,
} from "./predictor.js";
import {
  getWingoResult,
  getColorFrequency,
  colorEmoji,
  sizeEmoji,
  checkColorWin,
  resultColorDisplay,
  resultColorEmoji,
  WingoColor,
  WingoSize,
} from "./wingo.js";
import { logger } from "../lib/logger.js";
import {
  fetchLatestResult,
  validateApiUrl,
  pollForNewResult,
  autoDetectPlatform,
  KNOWN_PLATFORMS,
} from "./wingo-fetcher.js";
import crypto from "crypto";

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) throw new Error("TELEGRAM_BOT_TOKEN is not set");

export const bot = new Telegraf(token);

// ── Helpers ────────────────────────────────────────────────────────────────

async function getRecentNumbers(limit = 40): Promise<number[]> {
  const rows = await db
    .select({ number: wingoResultsCache.number })
    .from(wingoResultsCache)
    .orderBy(desc(wingoResultsCache.fetchedAt))
    .limit(limit);
  return rows.map((r) => r.number).reverse();
}

async function saveToCache(number: number, period?: string) {
  const result = getWingoResult(number);
  await db
    .insert(wingoResultsCache)
    .values({
      period: period ?? Date.now().toString(),
      number,
      color: result.color,
      size: result.size,
    })
    .onConflictDoNothing();
}

async function getUserSettings(userId: number) {
  const rows = await db
    .select()
    .from(userSettingsTable)
    .where(eq(userSettingsTable.telegramUserId, userId))
    .limit(1);
  return rows[0] ?? { baseBet: 10, currency: "₹", apiUrl: null, apiToken: null, webhookSecret: null, telegramUsername: null, predictionMode: "normal" };
}

async function setPredictionMode(
  userId: number,
  username: string,
  mode: "normal" | "confidence",
) {
  await db
    .insert(userSettingsTable)
    .values({
      telegramUserId: userId,
      telegramUsername: username,
      baseBet: 10,
      currency: "₹",
      predictionMode: mode,
    })
    .onConflictDoUpdate({
      target: userSettingsTable.telegramUserId,
      set: { predictionMode: mode, updatedAt: new Date() },
    });
}

async function saveUserSettings(
  userId: number,
  username: string,
  baseBet: number,
  currency: string
) {
  await db
    .insert(userSettingsTable)
    .values({ telegramUserId: userId, telegramUsername: username, baseBet, currency })
    .onConflictDoUpdate({
      target: userSettingsTable.telegramUserId,
      set: { baseBet, currency, updatedAt: new Date() },
    });
}

async function saveApiSettings(
  userId: number,
  username: string,
  apiUrl: string,
  apiToken = ""
) {
  await db
    .insert(userSettingsTable)
    .values({
      telegramUserId: userId,
      telegramUsername: username,
      baseBet: 10,
      currency: "₹",
      apiUrl,
      apiToken,
    })
    .onConflictDoUpdate({
      target: userSettingsTable.telegramUserId,
      set: { apiUrl, apiToken, updatedAt: new Date() },
    });
}

async function getOrCreateWebhookSecret(userId: number, username: string): Promise<string> {
  const rows = await db
    .select()
    .from(userSettingsTable)
    .where(eq(userSettingsTable.telegramUserId, userId))
    .limit(1);

  if (rows[0]?.webhookSecret) return rows[0].webhookSecret;

  const secret = crypto.randomBytes(16).toString("hex");
  await db
    .insert(userSettingsTable)
    .values({
      telegramUserId: userId,
      telegramUsername: username,
      baseBet: 10,
      currency: "₹",
      webhookSecret: secret,
    })
    .onConflictDoUpdate({
      target: userSettingsTable.telegramUserId,
      set: { webhookSecret: secret, updatedAt: new Date() },
    });
  return secret;
}

function normalizeBaseUrl(raw: string): string {
  // Strip ALL whitespace (including trailing space that breaks Telegram URL buttons),
  // strip trailing slash, and auto-prepend https:// if the user pasted a bare host.
  let s = raw.replace(/\s+/g, "").replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  return s;
}

function getWebhookBaseUrl(): string {
  // 1. Manual override (set this in Secrets after first publish for stability)
  const override = process.env.PUBLIC_BASE_URL;
  if (override && override.trim()) return normalizeBaseUrl(override);
  // 2. Production deployment — REPLIT_DOMAINS is comma-separated, take the first
  //    (the .replit.app or custom domain that runs 24/7)
  if (process.env.NODE_ENV === "production" && process.env.REPLIT_DOMAINS) {
    const first = process.env.REPLIT_DOMAINS.split(",")[0]?.trim();
    if (first) return `https://${first}`;
  }
  // 3. Dev workspace
  const dev = process.env.REPLIT_DEV_DOMAIN;
  if (dev) return `https://${dev}`;
  // 4. Local fallback
  return `http://localhost:${process.env.PORT ?? 3000}`;
}

function generatePeriodNumber(): string {
  const now = new Date();
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(now.getUTCDate()).padStart(2, "0");
  const minutesSinceMidnight = now.getUTCHours() * 60 + now.getUTCMinutes();
  const seq = String(minutesSinceMidnight + 1).padStart(4, "0");
  return `${yyyy}${mm}${dd}${seq}`;
}

// Fixed Martingale bet amounts (₹3 → ₹11 → ₹25 → ₹61)
const MARTINGALE_BETS = [3, 11, 25, 61] as const;

// Bot version + build info — shown in /start so you can tell which bot is replying.
// Bump the version when you ship meaningful logic changes.
const BOT_VERSION = "v2.6";
const BOT_BUILD_DATE = new Date().toISOString().slice(0, 10);
const BOT_ENV = process.env["NODE_ENV"] === "production" ? "🟢 LIVE" : "🟡 DEV";

function martingale(_baseBet: number, level: number): number {
  return MARTINGALE_BETS[Math.min(level, 4) - 1] ?? 61;
}

// Net profit if you win at a given level (accounts for all prior losses)
function levelNetProfit(level: number): number {
  let net = 0;
  for (let i = 1; i < level; i++) net -= MARTINGALE_BETS[i - 1]!;
  net += MARTINGALE_BETS[level - 1]!;
  return net;
}

function martingaleBlock(
  _baseBet: number,
  currency: string,
  currentLevel: number
): string {
  const [b1, b2, b3, b4] = MARTINGALE_BETS;
  const totalRisk = b1 + b2 + b3 + b4;
  const mark = (lvl: number) => (lvl === currentLevel ? "👉" : "  ");

  return (
    `\n💰 *Martingale Bet Plan (Size Win):*\n` +
    `${mark(1)} 1️⃣ L1: *${currency}${b1}*  → win = *+${currency}${levelNetProfit(1)}*\n` +
    `${mark(2)} 2️⃣ L2: *${currency}${b2}*  → win = *+${currency}${levelNetProfit(2)}*\n` +
    `${mark(3)} 3️⃣ L3: *${currency}${b3}* → win = *+${currency}${levelNetProfit(3)}*\n` +
    `${mark(4)} 4️⃣ L4: *${currency}${b4}* → win = *+${currency}${levelNetProfit(4)}*\n` +
    `💡 _Max risk: ${currency}${totalRisk} if all 4 lose_`
  );
}

async function getUserState(userId: number): Promise<{
  nextLevel: number;
  cycleId: string;
  lastPred: typeof predictionsTable.$inferSelect | null;
  cycleHistory: typeof predictionsTable.$inferSelect[];
}> {
  const recent = await db
    .select()
    .from(predictionsTable)
    .where(eq(predictionsTable.telegramUserId, userId))
    .orderBy(desc(predictionsTable.createdAt))
    .limit(4);

  if (recent.length === 0) {
    return {
      nextLevel: 1,
      cycleId: crypto.randomUUID(),
      lastPred: null,
      cycleHistory: [],
    };
  }

  const lastPred = recent[0]!;

  if (lastPred.won === null) {
    return {
      nextLevel: lastPred.level,
      cycleId: lastPred.cycleId,
      lastPred,
      cycleHistory: recent.filter((r) => r.cycleId === lastPred.cycleId),
    };
  }

  if (lastPred.won === true) {
    return {
      nextLevel: 1,
      cycleId: crypto.randomUUID(),
      lastPred,
      cycleHistory: [],
    };
  }

  const nextLevel = lastPred.level >= 4 ? 1 : lastPred.level + 1;
  const cycleId = nextLevel === 1 ? crypto.randomUUID() : lastPred.cycleId;
  const cycleHistory = recent.filter((r) => r.cycleId === lastPred.cycleId);

  return { nextLevel, cycleId, lastPred, cycleHistory };
}

function mainMenuKeyboard() {
  return Markup.keyboard([
    ["✅ Enter Result", "🔮 Predict"],
    ["📊 Stats", "📜 History", "💰 Profit"],
    ["📈 Analysis", "💰 Set Bet", "🎯 Mode"],
    ["📡 Poller Link", "🌐 Browser Link"],
    ["📱 Termux Bridge", "🤖 Auto Mode"],
  ]).resize();
}

function numberKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback("0️⃣", "num_0"),
      Markup.button.callback("1️⃣", "num_1"),
      Markup.button.callback("2️⃣", "num_2"),
      Markup.button.callback("3️⃣", "num_3"),
      Markup.button.callback("4️⃣", "num_4"),
    ],
    [
      Markup.button.callback("5️⃣", "num_5"),
      Markup.button.callback("6️⃣", "num_6"),
      Markup.button.callback("7️⃣", "num_7"),
      Markup.button.callback("8️⃣", "num_8"),
      Markup.button.callback("9️⃣", "num_9"),
    ],
  ]);
}

function betAmountKeyboard(currency: string) {
  const amounts = [10, 20, 50, 100, 200, 500, 1000];
  const rows: ReturnType<typeof Markup.button.callback>[][] = [];
  for (let i = 0; i < amounts.length; i += 4) {
    rows.push(
      amounts.slice(i, i + 4).map((a) =>
        Markup.button.callback(`${currency}${a}`, `bet_${a}`)
      )
    );
  }
  return Markup.inlineKeyboard(rows);
}

function levelBadge(level: number): string {
  if (level === 1) return "1️⃣ Level 1";
  if (level === 2) return "2️⃣ Level 2";
  if (level === 3) return "3️⃣ Level 3";
  return "4️⃣ Level 4";
}

function levelWarning(level: number): string {
  if (level === 1) return "";
  if (level === 2) return "\n⚠️ _Level 1 size lost — recovery bet (2×)_";
  if (level === 3) return "\n🚨 _L1 & L2 size lost — recovery bet (4×)_";
  return "\n🔥 _L1, L2 & L3 size lost — FINAL recovery (8×)_";
}

// ── sendNextPrediction (1 prediction per minute round) ───────────────────────

export async function sendNextPrediction(
  userId: number,
  username: string,
  chatId: number,
  replyFn: (msg: string, extra?: any) => Promise<any>
) {
  const [recentNumbers, { nextLevel, cycleId, lastPred, cycleHistory }, settings] =
    await Promise.all([
      getRecentNumbers(40),
      getUserState(userId),
      getUserSettings(userId),
    ]);

  if (lastPred && lastPred.won === null) {
    await replyFn(
      `⏳ *Waiting for result of current prediction*\n\n` +
        `${levelBadge(lastPred.level)} — ${colorEmoji(lastPred.predColor as WingoColor)} *${lastPred.predColor}* #${lastPred.predNumber}\n\n` +
        `_Tap_ ✅ *Enter Result* _when the round ends, or wait for auto-detection if API is set._`,
      { parse_mode: "Markdown", ...mainMenuKeyboard() }
    );
    return;
  }

  const recentResults = buildRecentResults(recentNumbers);

  // Confidence Mode: only predict when ≥3 of 4 signals agree, otherwise SKIP.
  if (settings.predictionMode === "confidence") {
    const check = predictWithConfidence(recentResults, nextLevel);
    if (check.prediction === null) {
      const breakdown = check.votes.length > 0
        ? check.votes.map((v) => `${v.name}=${v.vote === "Big" ? "B" : "S"}`).join(" ")
        : "(not enough rounds)";
      await replyFn(
        `⏸ *SKIP this round* — Confidence Mode\n` +
          `━━━━━━━━━━━━━━━━━━\n\n` +
          `🎯 *Reason:* ${check.reason}\n` +
          `🗳 *Votes (${check.agree}/4):* ${breakdown}\n\n` +
          `_Wait for the round to finish, enter the result, then tap_ 🔮 *Predict* _again._\n` +
          `_To bet every round, tap_ 🎯 *Mode* _and switch to Normal._`,
        { parse_mode: "Markdown", ...mainMenuKeyboard() },
      );
      return;
    }
  }

  let pred;
  if (settings.predictionMode === "confidence") {
    // Use the consensus prediction (already validated above)
    pred = predictWithConfidence(recentResults, nextLevel).prediction!;
  } else if (nextLevel === 1) {
    pred = predictLevel1(recentResults);
  } else if (nextLevel === 2) {
    const prev = cycleHistory.find((r) => r.level === 1);
    const prevColor = (prev?.actualColor ?? "Red") as WingoColor;
    pred = predictLevel2(recentResults, prevColor);
  } else if (nextLevel === 3) {
    const prev = cycleHistory.find((r) => r.level === 2);
    const prevColor = (prev?.actualColor ?? "Red") as WingoColor;
    pred = predictLevel3(recentResults, prevColor);
  } else {
    const prev = cycleHistory.find((r) => r.level === 3);
    const prevColor = (prev?.actualColor ?? "Red") as WingoColor;
    pred = predictLevel4(recentResults, prevColor);
  }

  const period = generatePeriodNumber();
  const bet = martingale(settings.baseBet, nextLevel);

  await db.insert(predictionsTable).values({
    telegramUserId: userId,
    telegramUsername: username,
    period,
    level: nextLevel,
    cycleId,
    predColor: pred.color,
    predSize: pred.size,
    predNumber: pred.number,
  });

  const mbBlock = martingaleBlock(settings.baseBet, settings.currency, nextLevel);
  const warning = levelWarning(nextLevel);
  const sizeIcon = pred.size === "Big" ? "🔼" : "🔽";

  const msg =
    `🔮 *Wingo 1-Min Prediction* — ${levelBadge(nextLevel)}${warning}\n` +
    `━━━━━━━━━━━━━━━━━━\n\n` +
    `🎨 *Colour:* ${colorEmoji(pred.color)} *${pred.color}*\n` +
    `📏 *Size:* ${sizeIcon} *${pred.size}*\n` +
    `🔢 *Number:* *#${pred.number}*\n` +
    `📊 *Confidence:* ${pred.confidence}\n` +
    `🧠 *Strategy:* _${pred.strategy}_\n\n` +
    `⏱ *Period:* \`${period}\`\n` +
    `${mbBlock}\n\n` +
    `_Bet_ *${settings.currency}${bet}* _on_ ${colorEmoji(pred.color)} *${pred.color}* | ${sizeIcon} *${pred.size}*\n` +
    `_Enter result when round ends ↓_`;

  await replyFn(msg, { parse_mode: "Markdown", ...mainMenuKeyboard() });
}

// ── Auto-polling: users with API configured get results automatically ────────

// Track which users have auto-polling enabled and their last known period
const autoPollingUsers = new Map<number, { chatId: number; lastPeriod: string | null }>();

export function enableAutoPolling(userId: number, chatId: number, lastPeriod: string | null = null) {
  autoPollingUsers.set(userId, { chatId, lastPeriod });
  logger.info({ userId }, "Auto-polling enabled");
}

export function disableAutoPolling(userId: number) {
  autoPollingUsers.delete(userId);
  logger.info({ userId }, "Auto-polling disabled");
}

export function isAutoPollingEnabled(userId: number): boolean {
  return autoPollingUsers.has(userId);
}

// Main auto-polling loop — runs every 60 seconds, checks all enabled users
async function runAutoPollingLoop() {
  if (autoPollingUsers.size === 0) return;

  for (const [userId, state] of autoPollingUsers.entries()) {
    try {
      const settings = await getUserSettings(userId);
      if (!settings.apiUrl) {
        autoPollingUsers.delete(userId);
        continue;
      }

      // Try to fetch a new result (token is optional — many platforms need none)
      const result = await pollForNewResult(
        settings.apiUrl,
        settings.apiToken ?? "",
        state.lastPeriod,
        1,
        0
      );

      if (!result) continue;

      // Update tracked period
      autoPollingUsers.set(userId, { chatId: state.chatId, lastPeriod: result.period });

      const actualNum = result.number;
      const actualResult = getWingoResult(actualNum);

      // Save to cache
      await saveToCache(actualNum, result.period);

      // Find pending prediction for this user
      const pending = await db
        .select()
        .from(predictionsTable)
        .where(
          and(
            eq(predictionsTable.telegramUserId, userId),
            sql`${predictionsTable.won} IS NULL`
          )
        )
        .orderBy(desc(predictionsTable.createdAt))
        .limit(1);

      const userSettings = await getUserSettings(userId);
      const sendMsg = (text: string, extra?: any) =>
        bot.telegram.sendMessage(state.chatId, text, extra);

      if (pending.length === 0) {
        // No pending prediction — just notify and auto-generate new one
        await sendMsg(
          `🤖 *Auto-result detected!*\n\n` +
            `🎲 Result: \`${actualNum}\` ${resultColorDisplay(actualResult)} | ${sizeEmoji(actualResult.size)}\n` +
            `_Period:_ \`${result.period}\`\n\n` +
            `_Generating next prediction..._`,
          { parse_mode: "Markdown" }
        );
        await sendNextPrediction(
          userId,
          settings.telegramUsername ?? "",
          state.chatId,
          sendMsg
        );
        continue;
      }

      const pred = pending[0]!;
      const colorWon = checkColorWin(pred.predColor as WingoColor, actualResult);
      const exactNum = pred.predNumber === actualNum;
      const sizeWon = pred.predSize
        ? (pred.predSize as WingoSize) === actualResult.size
        : false;
      const won = sizeWon;
      const thisBet = martingale(userSettings.baseBet, pred.level);

      await db
        .update(predictionsTable)
        .set({
          actualNumber: actualNum,
          actualColor: actualResult.color,
          actualSize: actualResult.size,
          won,
          period: result.period,
        })
        .where(eq(predictionsTable.id, pred.id));

      const autoCombinedBanner =
        sizeWon && colorWon
          ? "🏆🏆 *DOUBLE WIN!* (Size + Colour)"
          : sizeWon
            ? "🏆 *SIZE WIN!*"
            : colorWon
              ? `✅ *COLOUR WIN* — ❌ *Size Lost* (advancing level...)`
              : "❌ *LOSS*";
      const colorCheck = colorWon
        ? `✅ *${pred.predColor}* colour was correct!`
        : `❌ *${pred.predColor}* colour was wrong. Result: ${resultColorDisplay(actualResult)}`;
      const autoSizeIcon = actualResult.size === "Big" ? "🔼" : "🔽";
      const autoPredSizeIcon = pred.predSize === "Big" ? "🔼" : "🔽";
      const sizeCheck = sizeWon
        ? `✅ *${pred.predSize ?? "—"}* size was correct! 🎉`
        : `❌ *${pred.predSize ?? "—"}* size was wrong. Result: ${autoSizeIcon} *${actualResult.size}*`;

      let msg =
        `🤖 _Auto-detected!_\n\n` +
        `${autoCombinedBanner} — ${levelBadge(pred.level)}\n` +
        `━━━━━━━━━━━━━━━━━━\n\n` +
        `🎲 *Result:* \`${actualNum}\` ${resultColorDisplay(actualResult)} | ${autoSizeIcon} *${actualResult.size}*\n` +
        `🎯 *Prediction:* ${colorEmoji(pred.predColor as WingoColor)} *${pred.predColor}* | ${autoPredSizeIcon} *${pred.predSize ?? "—"}* #${pred.predNumber}\n` +
        `${sizeCheck}\n` +
        `${colorCheck}\n`;

      if (sizeWon && exactNum) msg += `🎯 *EXACT NUMBER HIT! Maximum payout!*\n`;

      if (sizeWon) {
        const netProfit = levelNetProfit(pred.level);
        msg +=
          `\n💰 *Bet:* ${userSettings.currency}${thisBet} → 💵 *Profit: +${userSettings.currency}${netProfit}*\n` +
          `🔄 *Size Win! Cycle complete — back to Level 1.*`;
      } else if (pred.level < 4) {
        const nextBet = martingale(userSettings.baseBet, pred.level + 1);
        msg +=
          `\n💰 *Bet:* ${userSettings.currency}${thisBet} → ❌ *Size Lost*\n` +
          `⬆️ *Move to ${levelBadge(pred.level + 1)} — Bet: ${userSettings.currency}${nextBet}*\n` +
          `_Generating recovery prediction..._`;
      } else {
        msg +=
          `\n💰 *Bet:* ${userSettings.currency}${thisBet} → ❌ *Size Lost*\n` +
          `🔄 *All 4 levels used — resetting to Level 1...*`;
      }

      await sendMsg(msg, { parse_mode: "Markdown", ...mainMenuKeyboard() });

      // Auto-generate next prediction
      await sendNextPrediction(
        userId,
        settings.telegramUsername ?? "",
        state.chatId,
        sendMsg
      );
    } catch (err) {
      logger.error({ err, userId }, "Auto-polling error for user");
    }
  }
}

// Start the polling interval — checks every 60 seconds (1 per minute round)
let pollingInterval: NodeJS.Timeout | null = null;

function startPollingInterval() {
  if (pollingInterval) return;
  // Align to minute boundaries for clean 1-min rounds
  const now = Date.now();
  const msToNextMinute = 60_000 - (now % 60_000);
  setTimeout(() => {
    runAutoPollingLoop().catch((err) => logger.error({ err }, "Polling loop error"));
    pollingInterval = setInterval(() => {
      runAutoPollingLoop().catch((err) => logger.error({ err }, "Polling loop error"));
    }, 60_000);
  }, msToNextMinute);
  logger.info({ msToNextMinute }, "Auto-polling interval scheduled");
}

// ── handleResult (manual or internal) ────────────────────────────────────────

async function handleResult(
  userId: number,
  username: string,
  chatId: number,
  actualNum: number,
  replyFn: (msg: string, extra?: any) => Promise<any>
) {
  const actualResult = getWingoResult(actualNum);
  await saveToCache(actualNum);

  const pending = await db
    .select()
    .from(predictionsTable)
    .where(
      and(
        eq(predictionsTable.telegramUserId, userId),
        sql`${predictionsTable.won} IS NULL`
      )
    )
    .orderBy(desc(predictionsTable.createdAt))
    .limit(1);

  const settings = await getUserSettings(userId);

  if (pending.length === 0) {
    await replyFn(
      `✅ *Result saved:* \`${actualNum}\` ${resultColorDisplay(actualResult)} | ${sizeEmoji(actualResult.size)}\n\n_No pending prediction. Tap_ 🔮 *Predict* _to get the next one._`,
      { parse_mode: "Markdown", ...mainMenuKeyboard() }
    );
    return;
  }

  const pred = pending[0]!;
  const colorWon = checkColorWin(pred.predColor as WingoColor, actualResult);
  const exactNum = pred.predNumber === actualNum;
  const sizeWon = pred.predSize
    ? (pred.predSize as WingoSize) === actualResult.size
    : false;
  const won = sizeWon;

  await db
    .update(predictionsTable)
    .set({
      actualNumber: actualNum,
      actualColor: actualResult.color,
      actualSize: actualResult.size,
      won,
      period: pred.period ?? Date.now().toString(),
    })
    .where(eq(predictionsTable.id, pred.id));

  const thisBet = martingale(settings.baseBet, pred.level);
  const combinedBanner =
    sizeWon && colorWon
      ? "🏆🏆 *DOUBLE WIN!* (Size + Colour)"
      : sizeWon
        ? "🏆 *SIZE WIN!*"
        : colorWon
          ? `✅ *COLOUR WIN* — ❌ *Size Lost* (advancing level...)`
          : "❌ *LOSS*";
  const colorCheck = colorWon
    ? `✅ *${pred.predColor}* colour was correct!`
    : `❌ *${pred.predColor}* colour was wrong. Result: ${resultColorDisplay(actualResult)}`;
  const sizeIcon = actualResult.size === "Big" ? "🔼" : "🔽";
  const predSizeIcon = pred.predSize === "Big" ? "🔼" : "🔽";
  const sizeCheck = sizeWon
    ? `✅ *${pred.predSize ?? "—"}* size was correct! 🎉`
    : `❌ *${pred.predSize ?? "—"}* size was wrong. Result: ${sizeIcon} *${actualResult.size}*`;

  let msg =
    `${combinedBanner} — ${levelBadge(pred.level)}\n` +
    `━━━━━━━━━━━━━━━━━━\n\n` +
    `🎲 *Result:* \`${actualNum}\` ${resultColorDisplay(actualResult)} | ${sizeIcon} *${actualResult.size}*\n` +
    `🎯 *Prediction:* ${colorEmoji(pred.predColor as WingoColor)} *${pred.predColor}* | ${predSizeIcon} *${pred.predSize ?? "—"}* #${pred.predNumber}\n` +
    `${sizeCheck}\n` +
    `${colorCheck}\n`;

  if (sizeWon && exactNum) {
    msg += `🎯 *EXACT NUMBER HIT! Maximum payout!*\n`;
  }

  if (sizeWon) {
    const netProfit = levelNetProfit(pred.level);
    msg +=
      `\n💰 *Bet:* ${settings.currency}${thisBet} → 💵 *Profit: +${settings.currency}${netProfit}*\n` +
      `🔄 *Size Win! Cycle complete — back to Level 1.*`;
  } else if (pred.level < 4) {
    const nextBet = martingale(settings.baseBet, pred.level + 1);
    msg +=
      `\n💰 *Bet:* ${settings.currency}${thisBet} → ❌ *Size Lost*\n` +
      `⬆️ *Move to ${levelBadge(pred.level + 1)} — Generating recovery prediction...*\n` +
      `_Bet: ${settings.currency}${nextBet}_`;
  } else {
    msg +=
      `\n💰 *Bet:* ${settings.currency}${thisBet} → ❌ *Size Lost*\n` +
      `🔄 *All 4 levels used — resetting to Level 1...*`;
  }

  await replyFn(msg, { parse_mode: "Markdown", ...mainMenuKeyboard() });

  await sendNextPrediction(userId, username, chatId, replyFn);
}

// ── Track API setup conversation state ───────────────────────────────────────

const apiSetupState = new Map<number, { step: "url" }>();

// ── Bot Commands ──────────────────────────────────────────────────────────────

bot.start(async (ctx) => {
  const userId = ctx.from.id;
  const username = ctx.from.username ?? ctx.from.first_name ?? "Trader";

  await ctx.reply(
    `👋 *Welcome, ${username}!*\n\n` +
      `🔮 *Wingo 1-Min Prediction Bot*\n` +
      `━━━━━━━━━━━━━━━━━━\n` +
      `${BOT_ENV}  •  *${BOT_VERSION}*  •  build ${BOT_BUILD_DATE}\n` +
      `━━━━━━━━━━━━━━━━━━\n\n` +
      `I predict the next Wingo 1-minute colour using pattern analysis and 3-level Martingale money management.\n\n` +
      `*Quick Start:*\n` +
      `1. Tap 💰 *Set Bet* → choose your base bet\n` +
      `2. Tap 🔮 *Predict* → place the predicted colour\n` +
      `3. Tap ✅ *Enter Result* after round ends\n\n` +
      `🤖 *Want fully automatic results?*\n\n` +
      `📱 *Termux Bridge (same as WinGo1Min bot)* — Tap *📱 Termux Bridge*, download a tiny script, run it in Termux on your phone. It polls the BDGWin API from your phone and sends every result here automatically. No extension, no clicking.\n\n` +
      `🧩 *Firefox Extension* — Tap *🧩 Extension Setup*, install the extension in Firefox, open the Wingo game page. Extension auto-detects results for 91Club, Daman, TC Lottery and more.\n\n` +
      `🌐 *Bookmarklet* — Tap *🌐 Browser Link*, click the bookmark after each round. Quick and simple.\n\n` +
      `_No automatic method? Tap_ ✅ *Enter Result* _after each round._`,
    { parse_mode: "Markdown", ...mainMenuKeyboard() }
  );
});

// ── Predict ───────────────────────────────────────────────────────────────────

bot.hears("🔮 Predict", async (ctx) => {
  const userId = ctx.from.id;
  const username = ctx.from.username ?? ctx.from.first_name ?? "User";
  const chatId = ctx.chat.id;
  await sendNextPrediction(userId, username, chatId, (msg, extra) =>
    ctx.reply(msg, extra)
  );
});

// ── Enter Result ──────────────────────────────────────────────────────────────

bot.hears("✅ Enter Result", async (ctx) => {
  await ctx.reply("🎲 *What was the result?* Choose the number:", {
    parse_mode: "Markdown",
    ...numberKeyboard(),
  });
});

for (let i = 0; i <= 9; i++) {
  bot.action(`num_${i}`, async (ctx) => {
    const userId = ctx.from.id;
    const username = ctx.from.username ?? ctx.from.first_name ?? "User";
    const chatId = ctx.chat?.id ?? userId;
    await ctx.answerCbQuery(`Result: ${i}`);
    await ctx.editMessageText(`✅ Result entered: *${i}*`, {
      parse_mode: "Markdown",
    });
    await handleResult(userId, username, chatId, i, (msg, extra) =>
      ctx.reply(msg, extra)
    );
  });
}

// ── Set Bet ───────────────────────────────────────────────────────────────────

bot.hears("💰 Set Bet", async (ctx) => {
  const userId = ctx.from.id;
  const settings = await getUserSettings(userId);
  await ctx.reply(
    `💰 *Set your base bet*\nCurrent: *${settings.currency}${settings.baseBet}*\n\nChoose an amount:`,
    { parse_mode: "Markdown", ...betAmountKeyboard(settings.currency) }
  );
});

// ── Prediction Mode toggle ───────────────────────────────────────────────────
bot.hears("🎯 Mode", async (ctx) => {
  const userId = ctx.from.id;
  const settings = await getUserSettings(userId);
  const current = settings.predictionMode === "confidence" ? "🎯 Confidence" : "⚡ Normal";
  await ctx.reply(
    `🎯 *Prediction Mode*\n` +
      `━━━━━━━━━━━━━━━━━━\n\n` +
      `*Current:* ${current}\n\n` +
      `⚡ *Normal* — Predicts every round using the full pattern strategy. Use when you want to bet every minute.\n\n` +
      `🎯 *Confidence* — Only predicts when 3 of 4 independent signals (Pattern, Frequency, Momentum, Run-Trend) agree. When they disagree, the bot tells you to ⏸ SKIP. Higher win rate per bet, but you bet fewer rounds.\n\n` +
      `_⚠️ No strategy guarantees wins. Confidence Mode reduces risk by skipping uncertain rounds — it does NOT guarantee 9/10 wins. Always bet what you can afford to lose._`,
    {
      parse_mode: "Markdown",
      ...Markup.inlineKeyboard([
        [
          Markup.button.callback("⚡ Normal", "mode_normal"),
          Markup.button.callback("🎯 Confidence", "mode_confidence"),
        ],
      ]),
    },
  );
});

bot.action("mode_normal", async (ctx) => {
  const userId = ctx.from.id;
  const username = ctx.from.username ?? ctx.from.first_name ?? "";
  await setPredictionMode(userId, username, "normal");
  await ctx.answerCbQuery("Switched to Normal mode");
  await ctx.editMessageText(
    `✅ *Mode: ⚡ Normal*\n\nThe bot will now predict every round using the full pattern strategy.`,
    { parse_mode: "Markdown" },
  );
});

bot.action("mode_confidence", async (ctx) => {
  const userId = ctx.from.id;
  const username = ctx.from.username ?? ctx.from.first_name ?? "";
  await setPredictionMode(userId, username, "confidence");
  await ctx.answerCbQuery("Switched to Confidence mode");
  await ctx.editMessageText(
    `✅ *Mode: 🎯 Confidence*\n\n` +
      `The bot will now only predict when 3 of 4 signals agree. On uncertain rounds it will tell you to ⏸ SKIP.\n\n` +
      `_Higher win rate per bet, fewer bets per hour._`,
    { parse_mode: "Markdown" },
  );
});

for (const amt of [10, 20, 50, 100, 200, 500, 1000]) {
  bot.action(`bet_${amt}`, async (ctx) => {
    const userId = ctx.from.id;
    const username = ctx.from.username ?? ctx.from.first_name ?? "";
    const settings = await getUserSettings(userId);
    await saveUserSettings(userId, username, amt, settings.currency);
    await ctx.answerCbQuery(`Base bet set to ${settings.currency}${amt}`);
    const [b1, b2, b3, b4] = MARTINGALE_BETS;
    await ctx.editMessageText(
      `✅ *Currency set to ${settings.currency}*\n\n` +
      `📋 *Fixed Martingale Plan:*\n` +
      `• 1️⃣ Level 1: ${settings.currency}${b1}  → profit *+${settings.currency}${levelNetProfit(1)}*\n` +
      `• 2️⃣ Level 2: ${settings.currency}${b2}  → profit *+${settings.currency}${levelNetProfit(2)}*\n` +
      `• 3️⃣ Level 3: ${settings.currency}${b3} → profit *+${settings.currency}${levelNetProfit(3)}*\n` +
      `• 4️⃣ Level 4: ${settings.currency}${b4} → profit *+${settings.currency}${levelNetProfit(4)}*`,
      { parse_mode: "Markdown" }
    );
  });
}

// ── Auto Mode (enable/disable automatic polling) ──────────────────────────────

bot.hears("🤖 Auto Mode", async (ctx) => {
  const userId = ctx.from.id;
  const settings = await getUserSettings(userId);

  if (!settings.apiUrl) {
    return ctx.reply(
      `🤖 *Auto Mode*\n\n` +
        `Auto mode fetches results automatically every minute — no tapping needed.\n\n` +
        `⚠️ *No platform connected yet.*\n` +
        `Tap 🔗 *Set API* to pick your Wingo platform and connect instantly.`,
      { parse_mode: "Markdown", ...mainMenuKeyboard() }
    );
  }

  if (isAutoPollingEnabled(userId)) {
    disableAutoPolling(userId);
    return ctx.reply(
      `🤖 *Auto Mode: OFF*\n\nAutomatic result detection has been disabled.\nYou'll need to tap ✅ *Enter Result* manually after each round.\n\nTap 🤖 *Auto Mode* again to re-enable.`,
      { parse_mode: "Markdown", ...mainMenuKeyboard() }
    );
  } else {
    enableAutoPolling(userId, ctx.chat.id);
    startPollingInterval();
    return ctx.reply(
      `🤖 *Auto Mode: ON!* ✅\n\n` +
        `I'm now automatically fetching results from:\n\`${settings.apiUrl}\`\n\n` +
        `Every minute I'll detect the new result and:\n` +
        `• Tell you Win or Loss\n` +
        `• Generate the next prediction automatically\n\n` +
        `_No need to tap anything — just place your bets!_\n\n` +
        `Tap 🤖 *Auto Mode* again to turn it off.`,
      { parse_mode: "Markdown", ...mainMenuKeyboard() }
    );
  }
});

// ── Platform picker keyboard ──────────────────────────────────────────────────

function platformKeyboard() {
  const rows: ReturnType<typeof Markup.button.callback>[][] = [];
  for (let i = 0; i < KNOWN_PLATFORMS.length; i += 2) {
    const row: ReturnType<typeof Markup.button.callback>[] = [];
    for (let j = i; j < Math.min(i + 2, KNOWN_PLATFORMS.length); j++) {
      row.push(Markup.button.callback(KNOWN_PLATFORMS[j]!.label, `platform_${j}`));
    }
    rows.push(row);
  }
  rows.push([
    Markup.button.callback("🔍 Auto Detect", "platform_auto"),
    Markup.button.callback("🌐 Custom URL",  "platform_custom"),
  ]);
  return Markup.inlineKeyboard(rows);
}

// Helper: save + enable auto-poll and optionally send first prediction
async function connectPlatform(
  userId: number,
  username: string,
  chatId: number,
  label: string,
  url: string,
  replyFn: (msg: string, extra?: any) => Promise<any>
) {
  await replyFn(`⏳ Testing *${label}*...`, { parse_mode: "Markdown" });
  const validation = await validateApiUrl(url);

  if (!validation.ok) {
    return replyFn(
      `❌ *Could not connect to ${label}*\n\n${validation.message}\n\n` +
        `Try a different platform or tap 🌐 *Custom URL* to enter manually.`,
      { parse_mode: "Markdown" }
    );
  }

  await saveApiSettings(userId, username, url);
  enableAutoPolling(userId, chatId, validation.result?.period ?? null);
  startPollingInterval();

  await replyFn(
    `🎉 *${label} connected!*\n\n` +
      `${validation.message}\n\n` +
      `🤖 *Auto Mode is now ON!*\n` +
      `Every minute I'll detect the new round result automatically and send you:\n` +
      `• Win or Loss\n• Next prediction\n\n` +
      `_No tapping needed — just place your bets!_`,
    { parse_mode: "Markdown", ...mainMenuKeyboard() }
  );

  await sendNextPrediction(userId, username, chatId, replyFn);
}

// ── Set API ───────────────────────────────────────────────────────────────────

bot.hears("🔗 Set API", async (ctx) => {
  const userId = ctx.from.id;
  const settings = await getUserSettings(userId);
  const currentLabel = settings.apiUrl
    ? `\n\n✅ _Currently connected: \`${settings.apiUrl}\`_`
    : "";

  await ctx.reply(
    `🔗 *Select your Wingo Platform*\n\n` +
      `Tap your platform below — the bot will connect automatically.\n` +
      `No password or token needed.${currentLabel}`,
    { parse_mode: "Markdown", ...platformKeyboard() }
  );
});

// Handle platform button taps
for (let i = 0; i < KNOWN_PLATFORMS.length; i++) {
  const platform = KNOWN_PLATFORMS[i]!;
  bot.action(`platform_${i}`, async (ctx) => {
    const userId = ctx.from.id;
    const username = ctx.from.username ?? ctx.from.first_name ?? "User";
    const chatId = ctx.chat?.id ?? userId;
    await ctx.answerCbQuery();
    await ctx.editMessageText(`⏳ Connecting to *${platform.label}*...`, { parse_mode: "Markdown" });
    await connectPlatform(userId, username, chatId, platform.label, platform.url, (msg, extra) =>
      ctx.reply(msg, extra)
    );
  });
}

// Auto Detect — try all known platforms
bot.action("platform_auto", async (ctx) => {
  const userId = ctx.from.id;
  const username = ctx.from.username ?? ctx.from.first_name ?? "User";
  const chatId = ctx.chat?.id ?? userId;
  await ctx.answerCbQuery();
  await ctx.editMessageText(`🔍 *Auto-detecting your platform...*\n\nTrying ${KNOWN_PLATFORMS.length} known platforms, please wait...`, { parse_mode: "Markdown" });

  const found = await autoDetectPlatform();
  if (!found) {
    return ctx.reply(
      `❌ *Auto Detect failed*\n\nNo known platform responded.\n\nTap 🌐 *Custom URL* to enter your platform URL manually.`,
      { parse_mode: "Markdown", ...mainMenuKeyboard() }
    );
  }

  await saveApiSettings(userId, username, found.url);
  enableAutoPolling(userId, chatId, found.result.period ?? null);
  startPollingInterval();

  await ctx.reply(
    `🎉 *Auto-detected: ${found.label}!*\n\nLatest period: \`${found.result.period}\` — Number: *${found.result.number}*\n\n` +
      `🤖 *Auto Mode is now ON!*\nI'll detect every round result automatically.\n\n_Generating your first prediction..._`,
    { parse_mode: "Markdown", ...mainMenuKeyboard() }
  );

  await sendNextPrediction(
    userId,
    username,
    chatId,
    (msg, extra) => ctx.reply(msg, extra)
  );
});

// Custom URL
bot.action("platform_custom", async (ctx) => {
  const userId = ctx.from.id;
  await ctx.answerCbQuery();
  await ctx.editMessageText(
    `🌐 *Custom Platform URL*\n\nSend me your platform's base URL.\nExample: \`https://91club.in\`\n\n_No /api/... suffix needed._\n\nSend /cancelapi to cancel.`,
    { parse_mode: "Markdown" }
  );
  apiSetupState.set(userId, { step: "url" });
});

bot.command("cancelapi", async (ctx) => {
  const userId = ctx.from.id;
  apiSetupState.delete(userId);
  await ctx.reply("❌ Setup cancelled.", mainMenuKeyboard());
});

// ── Browser Link ──────────────────────────────────────────────────────────────

bot.hears("🌐 Browser Link", async (ctx) => {
  const userId = ctx.from.id;
  const username = ctx.from.username ?? ctx.from.first_name ?? "User";
  const chatId = ctx.chat.id;
  const secret = await getOrCreateWebhookSecret(userId, username);
  const baseUrl = getWebhookBaseUrl();
  const webhookUrl = `${baseUrl}/api/webhook/result`;

  const jsSnippet =
    `javascript:(function(){` +
    `var s='${secret}';` +
    `var u='${webhookUrl}';` +
    `function send(n,p){` +
    `fetch(u,{method:'POST',headers:{'Content-Type':'application/json'},` +
    `body:JSON.stringify({secret:s,number:n,period:p})})` +
    `.then(r=>r.json()).then(d=>alert('Bot notified! Result: '+n+' | Win: '+d.won))` +
    `.catch(e=>alert('Error: '+e));` +
    `}` +
    `var els=document.querySelectorAll('[class*="number"],[class*="result"],[class*="issue"],[class*="issueNo"]');` +
    `var nums=[];` +
    `els.forEach(function(el){var t=el.textContent.trim();if(/^[0-9]$/.test(t))nums.push(parseInt(t));});` +
    `if(nums.length>0){send(nums[0],null);return;}` +
    `var n=prompt('Auto-detect failed. Enter result number (0-9):');` +
    `if(n!==null&&n>=0&&n<=9)send(parseInt(n),null);` +
    `})()`;

  await ctx.reply(
    `🌐 *Browser Bookmarklet*\n\n` +
      `Copy the text below and save it as a browser bookmark. Then click it on the Wingo results page to send the result to your bot.\n\n` +
      `\`\`\`\n${jsSnippet}\n\`\`\`\n\n` +
      `*How to add:*\n` +
      `1. Create a new bookmark in your browser\n` +
      `2. Set the URL to the code above\n` +
      `3. Click it after each Wingo round\n\n` +
      `⚠️ _This link is personal — don't share it._`,
    { parse_mode: "Markdown", ...mainMenuKeyboard() }
  );
});

// ── Tiranga Poller (browser-based, runs on phone) ────────────────────────────

async function sendPollerLink(ctx: any) {
  const userId = ctx.from.id;
  const username = ctx.from.username ?? ctx.from.first_name ?? "User";
  const secret = await getOrCreateWebhookSecret(userId, username);
  const baseUrl = getWebhookBaseUrl();
  const webhookUrl = `${baseUrl}/api/webhook/result`;
  const pollerUrl =
    `${baseUrl}/poller` +
    `?w=${encodeURIComponent(webhookUrl)}` +
    `&s=${encodeURIComponent(secret)}` +
    `&g=WinGo_1M`;

  // Send instructions as plain text (no Markdown — long URLs with underscores
  // break Telegram's Markdown parser). Use an inline button for the link itself.
  const text =
    `📡 Tiranga Poller — Browser Method\n` +
    `━━━━━━━━━━━━━━━━━━\n\n` +
    `This replaces Termux. It opens in your phone's browser, polls the public Tiranga draw feed every minute, and sends results to your bot automatically.\n\n` +
    `How to use:\n` +
    `1️⃣ Tap "Open Poller" below on the same phone you use for Tiranga\n` +
    `2️⃣ Tap "Test fetch" — confirms your phone can reach the feed\n` +
    `3️⃣ Tap "Test webhook" — confirms results reach the bot\n` +
    `4️⃣ Tap "▶ Start Polling" — leave the tab open\n` +
    `5️⃣ Optional: browser menu → Add to Home Screen (installs as PWA — survives way longer in background)\n\n` +
    `🔋 Stay-alive tricks built in:\n` +
    `• Silent audio loop (stops mobile Chrome from suspending the tab)\n` +
    `• Screen wake-lock (screen can dim but tab keeps running)\n` +
    `• Auto-recovery if your phone slept — fetches missed periods\n\n` +
    `⚠️ If you fully close the tab the browser kills it — that's an OS rule. For phone-off 24/7, use Termux Bridge.\n\n` +
    `🔐 The link is personal — don't share it.`;

  await ctx.reply(text, {
    disable_web_page_preview: true,
    reply_markup: {
      inline_keyboard: [[{ text: "📡 Open Poller (one-tap)", url: pollerUrl }]],
    },
  });
  // Send the keyboard back as a separate message so menu stays visible
  await ctx.reply("Menu:", mainMenuKeyboard());
}

bot.hears("📡 Poller Link", sendPollerLink);
bot.command("poller", sendPollerLink);

// ── /status — live diagnostics ───────────────────────────────────────────────

async function sendStatus(ctx: any) {
  const userId = ctx.from.id;
  const username = ctx.from.username ?? ctx.from.first_name ?? "User";
  const baseUrl = getWebhookBaseUrl();

  // last result the poller forwarded (any user — cache is shared)
  const lastCacheRows = await db
    .select()
    .from(wingoResultsCache)
    .orderBy(desc(wingoResultsCache.fetchedAt))
    .limit(1);
  const lastCache = lastCacheRows[0];

  // last prediction for this user (resolved or not)
  const lastPredRows = await db
    .select()
    .from(predictionsTable)
    .where(eq(predictionsTable.telegramUserId, userId))
    .orderBy(desc(predictionsTable.createdAt))
    .limit(1);
  const lastPred = lastPredRows[0];

  // win / loss tally for this user (resolved predictions only)
  const tallyRows = await db
    .select({
      total: sql<number>`COUNT(*)::int`,
      wins: sql<number>`SUM(CASE WHEN ${predictionsTable.won} = true THEN 1 ELSE 0 END)::int`,
    })
    .from(predictionsTable)
    .where(
      and(
        eq(predictionsTable.telegramUserId, userId),
        sql`${predictionsTable.won} IS NOT NULL`
      )
    );
  const total = tallyRows[0]?.total ?? 0;
  const wins = tallyRows[0]?.wins ?? 0;
  const losses = total - wins;
  const winRate = total > 0 ? Math.round((wins / total) * 100) : 0;

  // Poller health: how long since last cache entry?
  const ageMs = lastCache ? Date.now() - new Date(lastCache.fetchedAt).getTime() : null;
  const ageSec = ageMs !== null ? Math.floor(ageMs / 1000) : null;
  let pollerStatus = "❓ Unknown — no results received yet";
  if (ageSec !== null) {
    if (ageSec < 90) pollerStatus = `🟢 Live (last result ${ageSec}s ago)`;
    else if (ageSec < 300) pollerStatus = `🟡 Slow (last result ${Math.round(ageSec / 60)}m ago)`;
    else pollerStatus = `🔴 Down (last result ${Math.round(ageSec / 60)}m ago) — reopen the poller tab`;
  }

  const lastResultLine = lastCache
    ? `${lastCache.number} (${lastCache.color}, ${lastCache.size}) period ${lastCache.period}`
    : "—";
  const lastPredLine = lastPred
    ? `Lvl ${lastPred.level} → ${lastPred.predColor}/${lastPred.predSize ?? "—"} #${lastPred.predNumber}` +
      (lastPred.won === null ? " (pending)" : lastPred.won ? " ✅ WON" : " ❌ lost")
    : "—";

  const text =
    `📊 Live Status — ${BOT_VERSION} ${BOT_ENV}\n` +
    `━━━━━━━━━━━━━━━━━━\n\n` +
    `👤 You: ${username} (${userId})\n` +
    `🌐 Live URL: ${baseUrl}\n\n` +
    `📡 Poller: ${pollerStatus}\n\n` +
    `🎲 Last result: ${lastResultLine}\n` +
    `🎯 Last prediction: ${lastPredLine}\n\n` +
    `📈 Your stats: ${wins}W / ${losses}L  (${winRate}% win rate, ${total} rounds)`;

  await ctx.reply(text, { disable_web_page_preview: true, ...mainMenuKeyboard() });
}

bot.command("status", sendStatus);

// ── Termux Bridge ────────────────────────────────────────────────────────────

bot.hears("📱 Termux Bridge", async (ctx) => {
  const userId = ctx.from.id;
  const username = ctx.from.username ?? ctx.from.first_name ?? "User";
  const secret = await getOrCreateWebhookSecret(userId, username);
  const baseUrl = getWebhookBaseUrl();
  const webhookUrl = `${baseUrl}/api/webhook/result`;
  const scriptUrl = `${baseUrl}/api/download/bridge`;

  await ctx.reply(
    `📱 *Termux Auto-Result Bridge*\n` +
      `━━━━━━━━━━━━━━━━━━\n\n` +
      `This is the *same method* the WinGo1Min bot uses — a script running on your phone polls the Wingo results API directly. It works because phone IPs are not blocked.\n\n` +
      `*Supported platforms:* BDGWin, 91Club, Daman, TC Lottery, Tiranga, DiuWin, 55Club and more — auto-detected.\n\n` +
      `━━━━━━━━━━━━━━━━━━\n` +
      `📥 *Step 1 — Install packages & download script*\n` +
      `\`\`\`\npkg update && pkg install python curl termux-api -y\ncurl -o wingo_bridge.py "${scriptUrl}"\n\`\`\`\n\n` +
      `🔋 *Step 2 — Run with auto wake-lock + auto-start on reboot*\n` +
      `\`\`\`\npython wingo_bridge.py \\\n  "${webhookUrl}" \\\n  "${secret}" \\\n  --install-boot\n\`\`\`\n\n` +
      `✅ *What happens automatically:*\n` +
      `• Wake lock activated — phone CPU stays on, Termux never dies\n` +
      `• Termux:Boot file created — script starts on every phone reboot\n` +
      `• Platform auto-detected — switches if one goes down\n` +
      `• Results sent here every new round (every ~1 min)\n\n` +
      `━━━━━━━━━━━━━━━━━━\n` +
      `📱 *One-time setup for auto-reboot:*\n` +
      `1. Install *Termux:Boot* app (from F-Droid or Play Store)\n` +
      `2. Open it once so Android gives it permission\n` +
      `3. Done — the script survives reboots automatically\n\n` +
      `⚠️ _Your secret key is private — never share it._`,
    { parse_mode: "Markdown", ...mainMenuKeyboard() }
  );
});

// ── Extension Setup ───────────────────────────────────────────────────────────

bot.hears("🧩 Extension Setup", async (ctx) => {
  const userId = ctx.from.id;
  const username = ctx.from.username ?? ctx.from.first_name ?? "User";
  const secret = await getOrCreateWebhookSecret(userId, username);
  const baseUrl = getWebhookBaseUrl();
  const downloadUrl = `${baseUrl}/api/download/extension`;
  const webhookUrl = `${baseUrl}/api/webhook/result`;

  await ctx.reply(
    `🧩 *Firefox Auto-Detect Extension*\n` +
      `━━━━━━━━━━━━━━━━━━\n\n` +
      `This extension watches the Wingo game page and *automatically* sends every round result to your bot — no clicking needed.\n\n` +
      `*Supported platforms:*\n` +
      `91Club • Daman Games • TC Lottery • DiuWin • Tiranga • 55Club • BDGWin • MCW\n\n` +
      `━━━━━━━━━━━━━━━━━━\n` +
      `📥 *Step 1 — Download the extension*\n` +
      `Open this link in *Firefox* (not Chrome):\n` +
      `\`${downloadUrl}\`\n\n` +
      `📲 *Step 2 — Install it*\n` +
      `• *Firefox on Android:* Go to Settings → Add-ons → tap the downloaded file\n` +
      `• *Firefox on PC:* \`about:addons\` → ⚙️ → Install Add-on From File → select the .xpi\n\n` +
      `⚙️ *Step 3 — Configure it*\n` +
      `Tap the extension icon (puzzle piece) and enter:\n\n` +
      `🌐 *Server URL:*\n\`${webhookUrl}\`\n\n` +
      `🔑 *Secret Key:*\n\`${secret}\`\n\n` +
      `Tap *Save & Connect*.\n\n` +
      `━━━━━━━━━━━━━━━━━━\n` +
      `✅ *Step 4 — Open the Wingo 1-Min game page*\n` +
      `The extension starts watching automatically. After each round ends you'll get a message in this bot with Win/Loss + the next prediction.\n\n` +
      `⚠️ _Your secret key is private — never share it._`,
    { parse_mode: "Markdown", ...mainMenuKeyboard() }
  );
});

// ── Stats ─────────────────────────────────────────────────────────────────────

bot.hears("📊 Stats", async (ctx) => {
  const userId = ctx.from.id;
  try {
    const [rows, settings] = await Promise.all([
      db
        .select()
        .from(predictionsTable)
        .where(
          and(
            eq(predictionsTable.telegramUserId, userId),
            sql`${predictionsTable.won} IS NOT NULL`
          )
        ),
      getUserSettings(userId),
    ]);

    if (rows.length === 0) {
      return ctx.reply(
        "📊 No completed predictions yet.\nTap 💰 *Set Bet* then 🔮 *Predict* to start!",
        { parse_mode: "Markdown", ...mainMenuKeyboard() }
      );
    }

    const pct = (n: number, d: number) =>
      d === 0 ? "—" : `${((n / d) * 100).toFixed(1)}%`;

    // Helper: determine colour win from stored data
    const isColorWin = (predColor: string | null, actualNum: number | null): boolean => {
      if (!predColor || actualNum === null) return false;
      if (actualNum === 0) return predColor === "Red" || predColor === "Violet";
      if (actualNum === 5) return predColor === "Green" || predColor === "Violet";
      return actualNum % 2 === 0 ? predColor === "Red" : predColor === "Green";
    };

    const total = rows.length;

    // Size stats (won = size win)
    const sizeWins = rows.filter((r) => r.won).length;
    const sizeLosses = total - sizeWins;

    // Colour stats (computed from stored numbers)
    const colourWins = rows.filter((r) =>
      isColorWin(r.predColor, r.actualNumber)
    ).length;

    // Per-level breakdown
    const byLevel = [1, 2, 3, 4].map((lvl) => {
      const lvlRows = rows.filter((r) => r.level === lvl);
      const lvlSizeWins = lvlRows.filter((r) => r.won).length;
      const lvlColourWins = lvlRows.filter((r) =>
        isColorWin(r.predColor, r.actualNumber)
      ).length;
      return { lvl, total: lvlRows.length, sizeWins: lvlSizeWins, colourWins: lvlColourWins };
    });

    // Best size-win streak
    const sorted = [...rows].sort(
      (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
    );
    let curStreak = 0;
    let maxStreak = 0;
    let curLoss = 0;
    let maxLoss = 0;
    let curType: "win" | "loss" | null = null;
    for (const r of sorted) {
      const type = r.won ? "win" : "loss";
      if (type === curType) {
        curStreak++;
        if (type === "win" && curStreak > maxStreak) maxStreak = curStreak;
        if (type === "loss" && curStreak > maxLoss) maxLoss = curStreak;
      } else {
        curStreak = 1;
        curType = type;
      }
    }

    // P&L: win at level → +betAmount; lose → -betAmount
    let pnl = 0;
    for (const r of rows) {
      if (r.won === null) continue;
      const bet = martingale(settings.baseBet, r.level);
      pnl += r.won ? bet : -bet;
    }

    // Last 10 icon strip (S=size win, C=colour win, ×=both lost)
    const last10 = rows.slice(-10).map((r) => {
      const sw = r.won;
      const cw = isColorWin(r.predColor, r.actualNumber);
      if (sw && cw) return "🏆";
      if (sw) return "📏";
      if (cw) return "🎨";
      return "❌";
    }).join("");

    const autoStatus = isAutoPollingEnabled(userId) ? "🟢 ON" : "🔴 OFF";

    const lvlBadge = ["1️⃣", "2️⃣", "3️⃣", "4️⃣"];
    const lvlLines = byLevel
      .filter((l) => l.total > 0)
      .map(
        (l) =>
          `${lvlBadge[l.lvl - 1]} L${l.lvl}: 📏 Size ${pct(l.sizeWins, l.total)} (${l.sizeWins}/${l.total})  🎨 Colour ${pct(l.colourWins, l.total)}`
      )
      .join("\n");

    await ctx.reply(
      `📊 *Your Stats*\n` +
        `━━━━━━━━━━━━━━━━━━\n\n` +
        `📋 Total rounds: *${total}*\n\n` +
        `📏 *Size Accuracy* (win condition):\n` +
        `  ✅ ${sizeWins} wins  ❌ ${sizeLosses} losses — *${pct(sizeWins, total)}*\n\n` +
        `🎨 *Colour Accuracy* (bonus info):\n` +
        `  ✅ ${colourWins} correct — *${pct(colourWins, total)}*\n\n` +
        `📐 *Size Win Rate Per Level:*\n` +
        `${lvlLines}\n\n` +
        `🔥 Best Size Win Streak: *${maxStreak}*\n` +
        `📈 Last 10: ${last10}\n` +
        `  🏆 Both | 📏 Size only | 🎨 Colour only | ❌ Both lost\n\n` +
        `💰 *Est. P&L* (${settings.currency}3/11/25/61 plan): ` +
        `*${pnl >= 0 ? "+" : ""}${settings.currency}${pnl}*\n\n` +
        `🤖 Auto Mode: ${autoStatus}`,
      { parse_mode: "Markdown", ...mainMenuKeyboard() }
    );
  } catch (err) {
    logger.error({ err }, "Error fetching stats");
    ctx.reply("❌ Error fetching stats.");
  }
});

// ── Profit ────────────────────────────────────────────────────────────────────

bot.hears("💰 Profit", async (ctx) => {
  const userId = ctx.from.id;
  try {
    const [rows, settings] = await Promise.all([
      db
        .select()
        .from(predictionsTable)
        .where(
          and(
            eq(predictionsTable.telegramUserId, userId),
            sql`${predictionsTable.won} IS NOT NULL`
          )
        )
        .orderBy(desc(predictionsTable.createdAt)),
      getUserSettings(userId),
    ]);

    if (rows.length === 0) {
      return ctx.reply(
        `💰 *Profit Tracker*\n\nNo completed rounds yet.\nTap 🔮 *Predict* to get started!`,
        { parse_mode: "Markdown", ...mainMenuKeyboard() }
      );
    }

    // All-time totals
    let totalPnl = 0, totalWins = 0, totalLosses = 0;
    for (const r of rows) {
      const bet = martingale(settings.baseBet, r.level);
      if (r.won) { totalPnl += bet; totalWins++; } else { totalPnl -= bet; totalLosses++; }
    }

    // Today's totals (calendar day in local time)
    const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
    const todayRows = rows.filter((r) => new Date(r.createdAt) >= todayStart);
    let todayPnl = 0, todayWins = 0, todayLosses = 0;
    for (const r of todayRows) {
      const bet = martingale(settings.baseBet, r.level);
      if (r.won) { todayPnl += bet; todayWins++; } else { todayPnl -= bet; todayLosses++; }
    }

    // Per-level breakdown
    const byLevel = [1, 2, 3, 4].map((lvl) => {
      const lvlRows = rows.filter((r) => r.level === lvl);
      let pnl = 0;
      for (const r of lvlRows) {
        const bet = martingale(settings.baseBet, r.level);
        pnl += r.won ? bet : -bet;
      }
      return { lvl, total: lvlRows.length, wins: lvlRows.filter((r) => r.won).length, pnl };
    }).filter((l) => l.total > 0);

    const sign = (n: number) => (n >= 0 ? `+${settings.currency}${n}` : `-${settings.currency}${Math.abs(n)}`);
    const [b1, b2, b3, b4] = MARTINGALE_BETS;

    const lvlLines = byLevel
      .map((l) => `  ${["1️⃣","2️⃣","3️⃣","4️⃣"][l.lvl - 1]} L${l.lvl} (${settings.currency}${martingale(0, l.lvl)}): ${l.wins}W / ${l.total - l.wins}L  *${sign(l.pnl)}*`)
      .join("\n");

    await ctx.reply(
      `💰 *Profit Tracker*\n` +
      `━━━━━━━━━━━━━━━━━━\n\n` +
      `📅 *Today*\n` +
      `  ✅ ${todayWins} wins  ❌ ${todayLosses} losses\n` +
      `  Net: *${sign(todayPnl)}*\n\n` +
      `📆 *All Time*\n` +
      `  ✅ ${totalWins} wins  ❌ ${totalLosses} losses (${rows.length} rounds)\n` +
      `  Net: *${sign(totalPnl)}*\n\n` +
      `📊 *By Level:*\n${lvlLines}\n\n` +
      `📋 *Bet Plan:*\n` +
      `  1️⃣ ${settings.currency}${b1} → 2️⃣ ${settings.currency}${b2} → 3️⃣ ${settings.currency}${b3} → 4️⃣ ${settings.currency}${b4}`,
      { parse_mode: "Markdown", ...mainMenuKeyboard() }
    );
  } catch (err) {
    logger.error({ err }, "Error fetching profit");
    ctx.reply("❌ Error fetching profit data.");
  }
});

// ── Recent ────────────────────────────────────────────────────────────────────

bot.hears("🕐 Recent", async (ctx) => {
  const userId = ctx.from.id;
  try {
    const [rows, settings] = await Promise.all([
      db
        .select()
        .from(predictionsTable)
        .where(eq(predictionsTable.telegramUserId, userId))
        .orderBy(desc(predictionsTable.createdAt))
        .limit(10),
      getUserSettings(userId),
    ]);

    if (rows.length === 0) {
      return ctx.reply(
        "🕐 No predictions yet. Tap 🔮 *Predict* to get started!",
        { parse_mode: "Markdown", ...mainMenuKeyboard() }
      );
    }

    let msg = `🕐 *Last ${rows.length} Predictions*\n━━━━━━━━━━━━━━━━━━\n\n`;

    for (const r of rows) {
      const hasResult = r.won !== null;
      const status = !hasResult ? "⏳" : r.won ? "✅ WIN" : "❌ LOSS";
      const bet = martingale(settings.baseBet, r.level);

      msg += `${levelBadge(r.level)} — ${status}\n`;
      msg += `  ${colorEmoji(r.predColor as WingoColor)} *${r.predColor}* #${r.predNumber} | Bet: ${settings.currency}${bet}`;

      if (hasResult) {
        msg += ` → 🎲 ${r.actualNumber} ${r.actualNumber !== null ? resultColorEmoji(getWingoResult(r.actualNumber!)) : ""}`;
      }
      msg += "\n\n";
    }

    await ctx.reply(msg, { parse_mode: "Markdown", ...mainMenuKeyboard() });
  } catch (err) {
    logger.error({ err }, "Error fetching recent.");
    ctx.reply("❌ Error fetching recent predictions.");
  }
});

// ── History ───────────────────────────────────────────────────────────────────

bot.hears("📜 History", async (ctx) => {
  try {
    const rows = await db
      .select()
      .from(wingoResultsCache)
      .orderBy(desc(wingoResultsCache.fetchedAt))
      .limit(20);

    if (rows.length === 0) {
      return ctx.reply(
        "📜 No result history yet.\nEnter at least one result first.",
        { parse_mode: "Markdown", ...mainMenuKeyboard() }
      );
    }

    const lines = rows
      .slice()
      .reverse()
      .map((r, i) => {
        const res = getWingoResult(r.number);
        const c = resultColorEmoji(res);
        const s = res.size === "Big" ? "🔼" : "🔽";
        return `${String(rows.length - i).padStart(2, " ")}. ${c} *${r.number}* ${s} ${res.size}`;
      });

    const numbers = rows.map((r) => r.number);
    const reds = numbers.filter((n) => getWingoResult(n).mixedColors.includes("Red" as WingoColor)).length;
    const greens = numbers.filter((n) => getWingoResult(n).mixedColors.includes("Green" as WingoColor)).length;
    const bigs = numbers.filter((n) => n >= 5).length;

    await ctx.reply(
      `📜 *Last ${rows.length} Wingo Results*\n━━━━━━━━━━━━━━━━━━\n\n` +
        lines.join("\n") +
        `\n\n━━━━━━━━━━━━━━━━━━\n` +
        `🔴 Red: *${reds}*  🟢 Green: *${greens}*\n` +
        `🔼 Big: *${bigs}*  🔽 Small: *${numbers.length - bigs}*`,
      { parse_mode: "Markdown", ...mainMenuKeyboard() }
    );
  } catch (err) {
    logger.error({ err }, "Error fetching history");
    ctx.reply("❌ Error fetching history.");
  }
});

// ── Analysis ──────────────────────────────────────────────────────────────────

bot.hears("📈 Analysis", async (ctx) => {
  try {
    const recentNumbers = await getRecentNumbers(30);

    if (recentNumbers.length < 5) {
      return ctx.reply(
        "📈 Not enough data yet. Enter at least 5 results first!",
        { parse_mode: "Markdown", ...mainMenuKeyboard() }
      );
    }

    const recentResults = buildRecentResults(recentNumbers);
    const freq = getColorFrequency(recentResults);
    const total = recentResults.length;
    const pct = (n: number) => ((n / total) * 100).toFixed(1);

    const last10 = recentNumbers
      .slice(-10)
      .map((n) => {
        const r = getWingoResult(n);
        return `${resultColorEmoji(r)}${n}`;
      })
      .join(" ");

    const streak = (() => {
      const last = recentResults[recentResults.length - 1]!;
      const sc = last.mixedColors[0]!;
      let len = 1;
      for (let i = recentResults.length - 2; i >= 0; i--) {
        if (recentResults[i]!.mixedColors.includes(sc)) len++;
        else break;
      }
      return { color: sc, len };
    })();

    const bigCnt = recentResults.filter((r) => r.size === "Big").length;
    const smallCnt = total - bigCnt;
    const pred1 = predictLevel1(recentResults);

    await ctx.reply(
      `📈 *Pattern Analysis* (last ${total} rounds)\n` +
        `━━━━━━━━━━━━━━━━━━\n\n` +
        `🎨 *Color Frequency:*\n` +
        `🔴 Red: ${freq.Red} (${pct(freq.Red)}%)\n` +
        `🟢 Green: ${freq.Green} (${pct(freq.Green)}%)\n` +
        `🟣 Violet: ${freq.Violet} (${pct(freq.Violet)}%)\n\n` +
        `📏 *Big / Small:*\n` +
        `🔼 Big (5–9): ${bigCnt} | 🔽 Small (0–4): ${smallCnt}\n\n` +
        `🔥 *Current Streak:* ${streak.len}× ${colorEmoji(streak.color as WingoColor)} ${streak.color}\n\n` +
        `🕐 *Last 10:*\n${last10}\n\n` +
        `🧠 *Level 1 Prediction:*\n` +
        `${colorEmoji(pred1.color)} *${pred1.color}* #${pred1.number}\n` +
        `_${pred1.strategy}_`,
      { parse_mode: "Markdown", ...mainMenuKeyboard() }
    );
  } catch (err) {
    logger.error({ err }, "Error in analysis");
    ctx.reply("❌ Error generating analysis.");
  }
});

// ── /result command ───────────────────────────────────────────────────────────

bot.command("result", async (ctx) => {
  const userId = ctx.from.id;
  const username = ctx.from.username ?? ctx.from.first_name ?? "User";
  const chatId = ctx.chat.id;
  const args = ctx.message.text.split(" ").slice(1);
  const numStr = args[0];
  if (!numStr || isNaN(parseInt(numStr))) {
    return ctx.reply("🎲 *Enter the result number:*", {
      parse_mode: "Markdown",
      ...numberKeyboard(),
    });
  }
  const num = parseInt(numStr);
  if (num < 0 || num > 9) return ctx.reply("❌ Number must be 0–9");
  await handleResult(userId, username, chatId, num, (msg, extra) =>
    ctx.reply(msg, extra)
  );
});

// ── Text interceptor for custom URL flow ─────────────────────────────────────

bot.on("text", async (ctx) => {
  const userId = ctx.from.id;
  const state = apiSetupState.get(userId);
  const text = ctx.message.text.trim();

  if (!state) {
    return ctx.reply("Use the menu buttons below 👇", mainMenuKeyboard());
  }

  // Custom URL entered by user
  if (!text.startsWith("http://") && !text.startsWith("https://")) {
    return ctx.reply(
      "❌ That doesn't look like a valid URL. It should start with `https://`\n\nTry again or send /cancelapi",
      { parse_mode: "Markdown" }
    );
  }

  const cleanUrl = text.replace(/\/$/, "");
  apiSetupState.delete(userId);

  const username = ctx.from.username ?? ctx.from.first_name ?? "";
  const chatId = ctx.chat.id;

  await connectPlatform(
    userId,
    username,
    chatId,
    cleanUrl,
    cleanUrl,
    (msg, extra) => ctx.reply(msg, extra)
  );
});

// ── Start bot ─────────────────────────────────────────────────────────────────

// Global error handler — one bad message must never tear down the bot
bot.catch((err, ctx) => {
  logger.error({ err, updateType: ctx?.updateType }, "Telegraf handler error (caught)");
  try {
    ctx?.reply?.("⚠️ Something went wrong handling that. Try again or send /start.");
  } catch {}
});

export async function startBot() {
  // Don't await launch — it resolves only when the bot stops.
  bot.launch().catch((err) => {
    logger.error({ err }, "Telegram bot launch ended with error");
  });
  logger.info("Telegram bot launched (long polling)");
}

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
