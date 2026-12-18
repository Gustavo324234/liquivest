# LiquiVest frontend

## Independent stream UTxO check

Before the locker co-signs a `MutualEarlySettle` transaction, the frontend reads
the stream UTxO directly from Koios through `POST /utxo_info` with
`_extended: true`. It compares address, lovelace, every native asset
(policy, name and quantity), and the inline datum bytes against the stream view
returned by the LiquiVest backend. Any difference, empty response, or provider
error aborts signing.

This path does not pass through the LiquiVest backend. Configure it with:

```env
VITE_INDEPENDENT_KOIOS_URL=https://preprod.koios.rest/api/v1
```

The URL must point to a provider that is not the LiquiVest backend. Leave it
empty to use `https://api.koios.rest/api/v1` on mainnet or
`https://preprod.koios.rest/api/v1` on preprod/testnet.
