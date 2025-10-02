## PancakeSwap V2 New Pair Monitor (BSC)

Watches PancakeSwap V2 `PairCreated` and listens for the first `Mint` (initial liquidity) for pairs that include `WBNB`, `USDT` or `USDC` as either `token0` or `token1`. Sends notifications to a Telegram channel.

### Setup

1. Copy env template and fill values:

```bash
cp .env.example .env
```

Set:

- `BSC_WS_URL`: BSC WebSocket RPC URL (recommended)
- `BSC_HTTP_URL`: optional HTTP RPC fallback if no WS
- `TELEGRAM_BOT_TOKEN`: Bot token from BotFather
- `TELEGRAM_CHAT_ID`: Channel or group chat id (bot must be admin for channels)
- `BSCSCAN_API_KEY`: Optional. If set, the bot will fetch token contract source for the non-base token (not WBNB/USDT/USDC) on first liquidity and save it under `tokens/<address>.sol` (or `.json` for multi-file sources).

### Install & Run

```bash
npm install
node src/index.js
```
 
### Notes

- Tokens monitored (mainnet): `WBNB`, `USDT`, `USDC`.
- The initial liquidity (`Mint`) watcher auto-stops after ~15 minutes.
- This script is best run on a reliable WS endpoint to avoid missed events.