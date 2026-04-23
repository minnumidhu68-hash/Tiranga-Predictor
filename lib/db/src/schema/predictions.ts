import {
  pgTable,
  serial,
  text,
  integer,
  boolean,
  timestamp,
  bigint,
} from "drizzle-orm/pg-core";

export const predictionsTable = pgTable("predictions", {
  id: serial("id").primaryKey(),
  telegramUserId: bigint("telegram_user_id", { mode: "number" }).notNull(),
  telegramUsername: text("telegram_username"),
  period: text("period"),
  level: integer("level").notNull().default(1),
  cycleId: text("cycle_id").notNull(),
  predColor: text("pred_color").notNull(),
  predSize: text("pred_size"),
  predNumber: integer("pred_number").notNull(),
  actualNumber: integer("actual_number"),
  actualColor: text("actual_color"),
  actualSize: text("actual_size"),
  won: boolean("won"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const wingoResultsCache = pgTable("wingo_results_cache", {
  id: serial("id").primaryKey(),
  period: text("period").notNull().unique(),
  number: integer("number").notNull(),
  color: text("color").notNull(),
  size: text("size").notNull(),
  fetchedAt: timestamp("fetched_at").defaultNow().notNull(),
});

export type Prediction = typeof predictionsTable.$inferSelect;
export type InsertPrediction = typeof predictionsTable.$inferInsert;
export type WingoResult = typeof wingoResultsCache.$inferSelect;
export type InsertWingoResult = typeof wingoResultsCache.$inferInsert;
