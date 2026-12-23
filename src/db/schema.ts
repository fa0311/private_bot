import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export type StoredAttachment = {
  type: "image" | "video" | "audio" | "file" | "sticker";
  name: string;
  url: string;
  preview?: string;
};

export type StoredMessage = { text?: string; attachments: StoredAttachment[] };

export const lineMessages = sqliteTable("line_message", {
  id: text().primaryKey(),
  name: text().notNull(),
  message: text({ mode: "json" }).$type<StoredMessage>().notNull(),
  discordChannelId: text(),
  discordMessageId: text(),
});

export const sentMessages = sqliteTable("sent_message", {
  sentAt: integer().primaryKey(),
  name: text().notNull(),
  message: text({ mode: "json" }).$type<StoredMessage>().notNull(),
  discordChannelId: text(),
  discordMessageId: text(),
});
