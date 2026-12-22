import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createLineMessageStore } from "../src/utils/line/store";

test("quoted messages survive a restart", () => {
  const file = join(mkdtempSync(join(tmpdir(), "private_bot-")), "data", "test.db");
  createLineMessageStore(file).set({ id: "1" }, { name: "a", message: "hello" });

  const store = createLineMessageStore(file);
  expect(store.get({ id: "2", quotedMessageId: "1" })?.data?.message).toBe("hello");
  expect(store.get({ id: "2", quotedMessageId: "0" })).toEqual({ data: undefined });
  expect(store.get({ id: "2" })).toBeUndefined();
});
