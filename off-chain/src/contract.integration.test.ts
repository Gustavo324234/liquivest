import { describe, it } from "vitest";

const hasDevnet = Boolean(process.env.INDEXER_URL);

describe.skipIf(!hasDevnet)("LiquiVest E2E (Yaci DevKit)", () => {
  it("will be implemented in LV-06", () => {});
});
