import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createDatabase } from "../src/db/client";

test("LINE messages survive a restart", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "private_bot-")), "data", "test.db");
  const before = await createDatabase(file);
  await before.saveLineMessage({ id: "1", name: "a", message: "hello" });

  const after = await createDatabase(file);
  expect((await after.getLineMessage("1"))?.message).toBe("hello");
  expect(await after.getLineMessage("0")).toBeUndefined();
});
