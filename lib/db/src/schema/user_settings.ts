import { pgTable, bigint, integer, text, timestamp } from "drizzle-orm/pg-core";

export const userSettingsTable = pgTable("user_settings", {
  telegramUserId: bigint("telegram_user_id", { mode: "number" }).primaryKey(),
  telegramUsername: text("telegram_username"),
  baseBet: integer("base_bet").notNull().default(10),
  currency: text("currency").notNull().default("₹"),
  apiUrl: text("api_url"),
  apiToken: text("api_token"),
  webhookSecret: text("webhook_secret"),
  // "normal"  = predict every round (default)
  // "confidence" = only predict when multiple signals agree, else SKIP
  predictionMode: text("prediction_mode").notNull().default("normal"),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type UserSettings = typeof userSettingsTable.$inferSelect;
export type InsertUserSettings = typeof userSettingsTable.$inferInsert;
