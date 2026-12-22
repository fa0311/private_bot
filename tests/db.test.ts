import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createDatabase } from "../src/db/client";
import { getSentAt } from "../src/utils/line/line";

test("LINE messages survive a restart", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "private_bot-")), "data", "test.db");
  const before = await createDatabase(file);
  await before.saveLineMessage({ id: "1", name: "a", message: { text: "hello", attachments: [] } });

  const after = await createDatabase(file);
  expect((await after.getLineMessage("1"))?.message.text).toBe("hello");
  expect(await after.getLineMessage("0")).toBeUndefined();
});

test("a quoted message is found by its send time", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "private_bot-")), "test.db");
  const db = await createDatabase(file);
  const sentAt = 1797963405876;
  await db.saveSentMessage({ sentAt: sentAt - 1000, name: "a", message: { text: "before", attachments: [] } });
  await db.saveSentMessage({ sentAt, name: "a", message: { text: "quoted", attachments: [] } });
  await db.saveSentMessage({ sentAt: sentAt + 1000, name: "a", message: { text: "after", attachments: [] } });

  expect((await db.getSentMessage(getSentAt("646144446328733901"), 1000))?.message.text).toBe("quoted");
  expect(await db.getSentMessage(sentAt + 5000, 1000)).toBeUndefined();
});
