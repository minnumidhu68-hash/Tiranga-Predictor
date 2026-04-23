import { Router } from "express";
import { db } from "@workspace/db";
import { userSettingsTable, predictionsTable, wingoResultsCache } from "@workspace/db";
import { eq, and, desc, sql } from "drizzle-orm";
import { getWingoResult, checkColorWin, colorEmoji, sizeEmoji, resultColorDisplay, WingoSize } from "../bot/wingo.js";
import { bot, sendNextPrediction } from "../bot/index.js";
import { logger } from "../lib/logger.js";

const router = Router();

const MARTINGALE_BETS = [3, 11, 25, 61] as const;

function martingale(_baseBet: number, level: number): number {
  return MARTINGALE_BETS[Math.min(level, 4) - 1] ?? 61;
}

function levelNetProfit(level: number): number {
  let net = 0;
  for (let i = 1; i < level; i++) net -= MARTINGALE_BETS[i - 1]!;
  net += MARTINGALE_BETS[level - 1]!;
  return net;
}

function levelBadge(level: number): string {
  if (level === 1) return "1️⃣ Level 1";
  if (level === 2) return "2️⃣ Level 2";
  return "3️⃣ Level 3";
}

// POST /api/webhook/result
// Called from browser bookmarklet or extension with user's secret key
router.post("/webhook/result", async (req, res) => {
  try {
    const { secret, number, period } = req.body as {
      secret?: string;
      number?: number | string;
      period?: string;
    };

    if (!secret) {
      return res.status(400).json({ ok: false, error: "Missing secret" });
    }

    const num = Number(number);
    if (isNaN(num) || num < 0 || num > 9) {
      return res.status(400).json({ ok: false, error: "Invalid number (must be 0-9)" });
    }

    const rows = await db
      .select()
      .from(userSettingsTable)
      .where(eq(userSettingsTable.webhookSecret, secret))
      .limit(1);

    if (rows.length === 0) {
      return res.status(401).json({ ok: false, error: "Invalid secret" });
    }

    const settings = rows[0]!;
    const userId = settings.telegramUserId;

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

    const actualResult = getWingoResult(num);
    await db
      .insert(wingoResultsCache)
      .values({
        period: period ?? Date.now().toString(),
        number: num,
        color: actualResult.color,
        size: actualResult.size,
      })
      .onConflictDoNothing();

    const sendMsg = (text: string, extra?: any) =>
      bot.telegram.sendMessage(userId, text, extra);

    if (pending.length === 0) {
      await sendMsg(
        `🤖 *Browser result received!*\n\nResult: \`${num}\` ${resultColorDisplay(actualResult)} | ${sizeEmoji(actualResult.size)}\n\n_Generating next prediction..._`,
        { parse_mode: "Markdown" }
      );
      sendNextPrediction(
        userId,
        settings.telegramUsername ?? "",
        userId,
        sendMsg
      ).catch((e) => logger.error({ e }, "auto-predict error (no pending)"));
      return res.json({ ok: true, won: null, message: "Result saved, auto-predicting" });
    }

    const pred = pending[0]!;
    const colorWon = checkColorWin(pred.predColor as any, actualResult);
    const exactNum = pred.predNumber === num;
    const sizeWon = pred.predSize
      ? (pred.predSize as WingoSize) === actualResult.size
      : false;
    const won = sizeWon;

    await db
      .update(predictionsTable)
      .set({
        actualNumber: num,
        actualColor: actualResult.color,
        actualSize: actualResult.size,
        won,
        period: period ?? pred.period ?? Date.now().toString(),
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
    const webhookSizeIcon = actualResult.size === "Big" ? "🔼" : "🔽";
    const webhookPredSizeIcon = pred.predSize === "Big" ? "🔼" : "🔽";
    const sizeCheck = sizeWon
      ? `✅ *${pred.predSize ?? "—"}* size was correct! 🎉`
      : `❌ *${pred.predSize ?? "—"}* size was wrong. Result: ${webhookSizeIcon} *${actualResult.size}*`;

    let msg =
      `🌐 _Browser auto-detected!_\n\n` +
      `${combinedBanner} — ${levelBadge(pred.level)}\n` +
      `━━━━━━━━━━━━━━━━━━\n\n` +
      `🎲 *Result:* \`${num}\` ${resultColorDisplay(actualResult)} | ${webhookSizeIcon} *${actualResult.size}*\n` +
      `🎯 *Prediction:* ${colorEmoji(pred.predColor as any)} *${pred.predColor}* | ${webhookPredSizeIcon} *${pred.predSize ?? "—"}* #${pred.predNumber}\n` +
      `${sizeCheck}\n` +
      `${colorCheck}\n`;

    if (sizeWon && exactNum) msg += `🎯 *EXACT NUMBER HIT! Maximum payout!*\n`;

    if (sizeWon) {
      const netProfit = levelNetProfit(pred.level);
      msg +=
        `\n💰 *Bet:* ${settings.currency}${thisBet} → 💵 *Profit: +${settings.currency}${netProfit}*\n` +
        `🔄 *Size Win! Cycle complete — back to Level 1.*`;
    } else if (pred.level < 4) {
      const nextBet = martingale(settings.baseBet, pred.level + 1);
      msg +=
        `\n💰 *Bet:* ${settings.currency}${thisBet} → ❌ *Size Lost*\n` +
        `⬆️ *Move to ${levelBadge(pred.level + 1)} — Bet: ${settings.currency}${nextBet}*\n` +
        `_Generating Level ${pred.level + 1} prediction..._`;
    } else {
      msg +=
        `\n💰 *Bet:* ${settings.currency}${thisBet} → ❌ *Size Lost*\n` +
        `🔄 *All 4 levels used — resetting to Level 1...*`;
    }

    await sendMsg(msg, { parse_mode: "Markdown" });

    sendNextPrediction(
      userId,
      settings.telegramUsername ?? "",
      userId,
      sendMsg
    ).catch((e) => logger.error({ e }, "auto-predict error (after result)"));

    return res.json({ ok: true, won, number: num });
  } catch (err) {
    logger.error({ err }, "Webhook error");
    return res.status(500).json({ ok: false, error: "Internal error" });
  }
});

export default router;
