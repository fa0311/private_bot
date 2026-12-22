import { sqliteTable, text } from "drizzle-orm/sqlite-core";

export const lineMessages = sqliteTable("line_message", {
  id: text().primaryKey(),
  name: text().notNull(),
  message: text().notNull(),
  discordUrl: text(),
});
