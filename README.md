# tradingview-hyperliquid-webhook

Free `$0/mo`, self-hosted **Cloudflare Worker** that converts **TradingView webhook JSON alerts** into **Hyperliquid Core + ALL HIP-3 (`perpDexs`)** orders (Mainnet & Testnet) using a limited **API Agent Key** — with built-in **holiday oracle-freeze guards**, **TradingView IP allowlist**, and **4 clean PineScript v6 scripts**.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/pjrpjr/tradingview-hyperliquid-webhook)

> **Don't want to self-host?** Use the hosted non-US cloud wizard at **[https://afterbell.fastmesh.dev](https://afterbell.fastmesh.dev)** *(strictly HTTP 451 geo-fenced for US, Canada-Ontario, and OFAC jurisdictions)*.

## Why This Architecture Matters

- **Dynamic `perpDexs` + `assetId` resolution**: Resolves Core perps AND every HIP-3 deployer (`xyz`, `flx`, `vntl`, `hyna`, `km`, `abcd`, `cash`, `para`, `mkts`, `io`, etc.) dynamically at runtime on both **Mainnet** (11 `perpDexs`) and **Testnet** (299 `perpDexs`, where `xyz` is index `65` and `BTC` is not index `0`).
- **Zero main-wallet key risk**: Enforces limited Hyperliquid **API Agent Keys** (`extraAgents` check + `agentAddr !== mainWallet` guard). Agent Keys can place orders only — **they cannot withdraw funds**.
- **5 Hard Risk Guards**:
  1. `BLOCKED_ORACLE_FREEZE`: blocks opening non-crypto HIP-3 orders during weekend & major holiday external-feed pauses (2026-12-24 18:00 UTC early close, 2026-12-25 Christmas Day, 2027-01-01 New Year's Day). `reduce_only: true` closes still pass!
  2. `BLOCKED_REDUCE_ONLY`: optional close-only panic switch.
  3. `BLOCKED_CAP`: per-order `MAX_NOTIONAL_USD` hard ceiling.
  4. `BLOCKED_WHITELIST`: optional allowed coin list.
  5. `BLOCKED_RATE`: hourly orders cap (`MAX_ORDERS_PER_HOUR`).
- **TradingView Official Webhook IP Allowlist** (enabled by default): accepts server-to-server alerts strictly from `52.89.214.238`, `34.212.75.30`, `54.218.53.128`, `52.32.178.7` (AWS `us-west-2`, `<3s` reply).
- **Constant-time SHA-256 token auth**: returns `404` on unknown/missing webhook tokens.
- **Canonical Hyperliquid L1 Signing**: pure JS (`@msgpack/msgpack` + `@noble/curves` + `@noble/hashes`) — zero Node polyfills, exact Python-SDK byte parity (`Alo` Post-Only ALWAYS omits `builder`).

## Quick Deploy (Self-Hosted · 100% Free Tier)

```bash
git clone https://github.com/pjrpjr/tradingview-hyperliquid-webhook
cd tradingview-hyperliquid-webhook
npm install

# Set secrets (NEVER commit these to git!)
npx wrangler secret put WEBHOOK_TOKEN         # e.g. openssl rand -hex 24
npx wrangler secret put HL_AGENT_PRIVATE_KEY  # LIMITED API Agent Key ONLY!
npx wrangler secret put HL_MAIN_WALLET        # 0x main wallet (enforces extraAgents check)

npx wrangler deploy
```

### Dry-Run Smoke Test

```bash
curl -X POST "https://<your-worker>.workers.dev/webhook/<WEBHOOK_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"coin":"xyz:NVDA","side":"buy","notional_usd":250,"price":135,"tif":"Alo","dry_run":true}'
```

### TradingView Alert Payload Schema

```json
{
  "coin": "xyz:NVDA",
  "side": "buy",
  "notional_usd": 250,
  "price": {{close}},
  "tif": "Alo",
  "reduce_only": false
}
```

- `tif`: `"Alo"` (Post-Only Maker, `builder` ALWAYS omitted / `0 bps`), `"Ioc"` (market-like with `slippage_bps` buffer, default `30`), or `"Gtc"` (note: `Gtc` orders may cross immediately as taker).
- `reduce_only`: `true` bypasses holiday freeze & notional caps so risk-reducing exits always execute.

## Included PineScript v6 Templates (`pinescript/`)

All 4 scripts are 100% educational, pure `// @version=6` source code containing **zero** promo links, referral codes, or external URLs (compliant with TradingView Community Scripts House Rules):

1. `01_holiday_gap_range_guard.pine` — Session-close anchor + ATR gap bands + session-end reduce-only flatten alert.
2. `02_ema_atr_trend_follower.pine` — EMA crossover trend strategy with ATR trailing stops.
3. `03_vwap_basis_reversion.pine` — Intraday VWAP z-score mean reversion with `Alo` post-only JSON alerts.
4. `04_multi_tf_breakout_alert.pine` — Multi-timeframe Donchian breakout with cooldown gate.

## Optional AfterBell Builder Fee Disclosure (v3 Dual-Track)

Pure self-hosting with `BUILDER_ADDRESS=""` and `BUILDER_BPS="0"` charges **`0.0 bps`**. If you use hosted AfterBell (`https://afterbell.fastmesh.dev`, Builder `0x8c0734ece873c40c545bda3de6ca2f4eff5124fa`), exchange/HIP-3 base fees apply separately and optional builder fees are:

- **Personal self-use**: **`Alo` Post-Only = `0.0 bps` forever** (`builder` omitted); **`Market` / `Ioc` / `Gtc` = `0.0 bps`** first **`$5,000`** cumulative volume, **`2.0 bps` (`f=20`)** thereafter (`ApproveBuilderFee` `maxFeeRate: "0.02%"`).
- **KOL Signal Direct** (`?ref=<kol>&bps=<2..6>`): explicit user-signed `2–6 bps` (`0.02%–0.06%`), split **`60% KOL / 40% AfterBell`**, publicly audited via Hyperliquid `builder_fills` CSV. Each subscriber binds their own webhook URL to their own TradingView Alert.

## Security & Risk Notice

- **NEVER** paste a main-wallet private key or seed phrase into any Worker or cloud service. Only use a limited Hyperliquid API Agent Key with a short expiry (`valid_until`, max 180d).
- In-isolate `hourlyCounter` resets across Cloudflare POPs/restarts; bind a Durable Object or D1 table for strict global rate limiting.
- Perpetual futures carry full-loss liquidation risk, especially during holiday internal-oracle windows and reopens. Nothing here is financial advice.

## License

MIT — see [LICENSE](./LICENSE).
