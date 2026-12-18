import type { BrowserWallet } from "@meshsdk/core";
import { cst } from "@meshsdk/core";

/**
 * Abort co-signing when the offered transaction spends any UTxO owned by the
 * connected wallet. This is an independent client-side guard: it uses wallet
 * UTxOs (not server data) so a malicious server cannot hide a drain.
 */
export async function assertNoOwnInputs(wallet: BrowserWallet, txCbor: string): Promise<void> {
  const tx = cst.Transaction.fromCbor(cst.TxCBOR(txCbor));
  const body = tx.body();

  const refs: Array<{ txHash: string; outputIndex: number }> = [];
  for (const input of body.inputs().values()) {
    refs.push({ txHash: input.transactionId().toString().toLowerCase(), outputIndex: Number(input.index()) });
  }
  const collaterals = (body as unknown as { collateral?: () => { values: () => Iterable<{ transactionId: () => { toString: () => string }; index: () => number | bigint }> } | undefined }).collateral?.();
  if (collaterals) {
    for (const input of collaterals.values()) {
      refs.push({ txHash: input.transactionId().toString().toLowerCase(), outputIndex: Number(input.index()) });
    }
  }

  const own = [...(await wallet.getUtxos()), ...((await (wallet as unknown as { getCollateral?: () => Promise<any[]> }).getCollateral?.()) ?? [])];
  const ownKeys = new Set(
    own
      .filter((u) => u && u.input && u.input.txHash !== undefined && u.input.outputIndex !== undefined)
      .map((u: any) => String(u.input.txHash).toLowerCase() + "#" + Number(u.input.outputIndex)),
  );

  for (const ref of refs) {
    if (ownKeys.has(ref.txHash + "#" + ref.outputIndex)) {
      throw new Error("The transaction spends your own UTxOs. Not signing.");
    }
  }
}
