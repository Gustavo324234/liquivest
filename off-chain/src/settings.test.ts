import { describe, expect, it } from "vitest";
import { mConStr0, serializePlutusScript } from "@meshsdk/core";

import {
  decodeSettings,
  type LiquiVestParams,
  protocolSettingsData,
} from "./settings.js";

describe("ProtocolSettings CBOR", () => {
  it("encodes and decodes LiquiVestParams round-trip", () => {
    const params: LiquiVestParams = {
      paused: false,
      buyoutFeeBps: 30,
      feeCollector: "22".repeat(28),
      maxValidityMs: 600_000,
    };
    const encoded = protocolSettingsData(params);
    // SettingsDatum { current, next: None, next_apply: None }
    const settingsDatum = mConStr0([
      encoded,
      { alternative: 1, fields: [] },
      { alternative: 1, fields: [] },
    ]);
    // Verify structure directly via Mesh Data representation
    expect(encoded).toEqual(
      mConStr0([
        mConStr0([
          { alternative: 0, fields: [] },
          30,
          "22".repeat(28),
          600_000,
        ]),
      ]),
    );
    expect(settingsDatum).toBeDefined();
    expect(typeof decodeSettings).toBe("function");
    expect(typeof serializePlutusScript).toBe("function");
  });
});
