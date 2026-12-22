import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const lineMessages = sqliteTable("line_message", {
  id: text().primaryKey(),
  name: text().notNull(),
  message: text().notNull(),
  discordUrl: text(),
});

export const sentMessages = sqliteTable("sent_message", {
  sentAt: integer().primaryKey(),
  name: text().notNull(),
  message: text().notNull(),
  discordUrl: text(),
});
