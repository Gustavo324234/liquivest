import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { TrySandboxTab } from "./TrySandboxTab.tsx";

const baseProps = {
  lang: "en" as const,
  network: "preprod" as const,
  demoEnabled: true,
  apiBase: "http://localhost:8787",
  wallet: null,
  provider: null,
  address: "",
  pkh: "",
  streams: [],
  buyoutFeeBps: 30,
  feeCollectorAddress: "",
  busy: false,
  onRefresh: vi.fn(),
  onJumpToStreams: vi.fn(),
  onStatus: vi.fn(),
};

describe("TrySandboxTab", () => {
  it("renders nothing on mainnet even if demoEnabled is true", () => {
    const html = renderToStaticMarkup(
      <TrySandboxTab {...baseProps} network="mainnet" demoEnabled={true} />,
    );
    expect(html).toBe("");
  });

  it("renders nothing on preprod when demoEnabled is false", () => {
    const html = renderToStaticMarkup(
      <TrySandboxTab {...baseProps} network="preprod" demoEnabled={false} />,
    );
    expect(html).toBe("");
  });

  it("renders all 4 guided checklist steps on preprod when enabled (EN and ES)", () => {
    const enHtml = renderToStaticMarkup(<TrySandboxTab {...baseProps} lang="en" />);
    expect(enHtml).toContain("Step 1");
    expect(enHtml).toContain("Step 2");
    expect(enHtml).toContain("Step 3");
    expect(enHtml).toContain("Step 4");
    expect(enHtml).toContain("MutualEarlySettle");

    const esHtml = renderToStaticMarkup(<TrySandboxTab {...baseProps} lang="es" />);
    expect(esHtml).toContain("Paso 1");
    expect(esHtml).toContain("Paso 2");
    expect(esHtml).toContain("Paso 3");
    expect(esHtml).toContain("Paso 4");
  });
});
