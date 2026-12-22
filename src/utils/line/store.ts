import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

type QuotedEventMessage = {
  id: string;
  quotedMessageId?: string;
};

type StoredMessage = {
  name: string;
  message: string;
};

export const createLineMessageStore = (file: string) => {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE IF NOT EXISTS line_message (id TEXT PRIMARY KEY, name TEXT NOT NULL, message TEXT NOT NULL)");
  const select = db.prepare("SELECT name, message FROM line_message WHERE id = ?");
  const insert = db.prepare("INSERT OR REPLACE INTO line_message (id, name, message) VALUES (?, ?, ?)");

  const get = (event: QuotedEventMessage) => {
    if (event.quotedMessageId == null) {
      return undefined;
    }
    return { data: select.get(event.quotedMessageId) as StoredMessage | undefined };
  };

  const set = (event: QuotedEventMessage, { name, message }: StoredMessage) => {
    insert.run(event.id, name, message);
  };

  return { get, set };
};
