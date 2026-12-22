import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { between, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { lineMessages, sentMessages } from "./schema.js";

export const createDatabase = async (file: string) => {
  await mkdir(dirname(file), { recursive: true });
  const db = drizzle(`file:${file}`);
  await migrate(db, { migrationsFolder: "drizzle" });

  const getLineMessage = (id: string) => db.select().from(lineMessages).where(eq(lineMessages.id, id)).get();

  const getMessageByDiscordId = async (discordMessageId: string) =>
    (await db.select().from(lineMessages).where(eq(lineMessages.discordMessageId, discordMessageId)).get()) ??
    (await db.select().from(sentMessages).where(eq(sentMessages.discordMessageId, discordMessageId)).get());

  const saveLineMessage = async (message: typeof lineMessages.$inferInsert) => {
    await db.insert(lineMessages).values(message).onConflictDoNothing();
  };

  const getSentMessage = (sentAt: number, tolerance: number) =>
    db
      .select()
      .from(sentMessages)
      .where(between(sentMessages.sentAt, sentAt - tolerance, sentAt + tolerance))
      .orderBy(sql`abs(${sentMessages.sentAt} - ${sentAt})`)
      .get();

  const saveSentMessage = async (message: typeof sentMessages.$inferInsert) => {
    await db.insert(sentMessages).values(message);
  };

  return { getLineMessage, getMessageByDiscordId, saveLineMessage, getSentMessage, saveSentMessage };
};
