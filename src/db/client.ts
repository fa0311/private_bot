import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { lineMessages } from "./schema.js";

export const createDatabase = async (file: string) => {
  await mkdir(dirname(file), { recursive: true });
  const db = drizzle(`file:${file}`);
  await migrate(db, { migrationsFolder: "drizzle" });

  const getLineMessage = (id: string) => db.select().from(lineMessages).where(eq(lineMessages.id, id)).get();

  const getLineMessageByDiscordUrl = (discordUrl: string) =>
    db.select().from(lineMessages).where(eq(lineMessages.discordUrl, discordUrl)).get();

  const saveLineMessage = async (message: typeof lineMessages.$inferInsert) => {
    await db.insert(lineMessages).values(message).onConflictDoNothing();
  };

  return { getLineMessage, getLineMessageByDiscordUrl, saveLineMessage };
};
