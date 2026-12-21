import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { GiftCardProvider } from "liquivest-off-chain";

import { CreateStreamTab } from "./CreateStreamTab.tsx";
import { FactoringMarketTab } from "./FactoringMarketTab.tsx";
import { GovernanceTab } from "./GovernanceTab.tsx";
import { SmartWalletTab } from "./SmartWalletTab.tsx";
import { StreamsTab } from "./StreamsTab.tsx";

const noopProvider = {
  fetchUTxOs: vi.fn(async () => []),
  fetchAddressUTxOs: vi.fn(async () => []),
} as unknown as GiftCardProvider;

describe("frontend tabs offline smoke render", () => {
  it("renders StreamsTab offline", () => {
    const html = renderToStaticMarkup(
      <StreamsTab
        lang="en"
        network="preprod"
        contract={null}
        streams={[]}
        pkh=""
        address=""
        wallet={null}
        provider={null}
        apiBase="http://localhost:8787"
        walletConnected={false}
        buyoutFeeBps={30}
        feeCollectorAddress=""
        nowMs={1_000_000}
        busy={false}
        onRefresh={vi.fn()}
        onExecuteTx={vi.fn()}
      />,
    );
    expect(html.length).toBeGreaterThan(0);
  });

  it("renders FactoringMarketTab offline", () => {
    const html = renderToStaticMarkup(
      <FactoringMarketTab
        lang="en"
        network="preprod"
        contract={null}
        streams={[]}
        pkh=""
        walletConnected={false}
        buyoutFeeBps={30}
        nowMs={1_000_000}
        busy={false}
        onExecuteTx={vi.fn()}
      />,
    );
    expect(html).toContain("Orderbook");
  });

  it("renders CreateStreamTab offline", () => {
    const html = renderToStaticMarkup(
      <CreateStreamTab
        lang="en"
        contract={null}
        walletAddress=""
        walletAssets={[]}
        walletConnected={false}
        busy={false}
        onExecuteTx={vi.fn()}
      />,
    );
    expect(html).toContain("Create Vesting Stream");
  });

  it("renders SmartWalletTab offline", () => {
    const html = renderToStaticMarkup(
      <SmartWalletTab
        lang="en"
        network="preprod"
        provider={noopProvider}
        wallet={null}
        contract={null}
        settingsClient={null}
        pkh=""
        address=""
        busy={false}
        onExecuteTx={vi.fn()}
      />,
    );
    expect(html).toContain("Smart Wallet");
  });

  it("renders GovernanceTab offline", () => {
    const html = renderToStaticMarkup(
      <GovernanceTab
        lang="en"
        network="preprod"
        provider={noopProvider}
        wallet={null}
        contract={null}
        settingsClient={null}
        deployment={null}
        settingsState={null}
        pkh=""
        busy={false}
        onDeploymentChange={vi.fn()}
        onExecuteTx={vi.fn()}
      />,
    );
    expect(html).toContain("Governance");
  });
});
