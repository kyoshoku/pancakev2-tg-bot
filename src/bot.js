"use strict";

require("dotenv").config();
const { ethers } = require("ethers");
const path = require("path");

const {
  FACTORY_V2_ABI,
  FACTORY_V3_ABI,
  PAIR_ABI,
  POOL_V3_ABI,
  ERC20_ABI,
  getTokensForChain,
} = require("./constants");
const {
  sendMessage,
  editMessage,
  broadcastMessage,
  addSubscriber,
  removeSubscriber,
  onStartCommand,
  onStopCommand,
  onDetectCommand,
  registerRefreshHandler,
  setBotToken,
  setSubscribersFile,
  setChainIdKey,
  deleteMessage,
  answerCallbackQuery,
  initBot,
} = require("./telegram");
const {
  retry,
  bscScanAddressUrl,
  etherscanAddressUrl,
  basescanAddressUrl,
  isTokenBased,
  describePairGeneric,
  checkHoneypot,
  getTopHolders,
} = require("./utils");
const { buildV2PairMessage, buildV3PoolMessage } = require("./buildMsg");
const {
  initializeCSV,
  appendToCSV,
  readCSVData,
  upsertCSVRow,
} = require("./csv");
const {
  getProviderForChain,
  fetchAndSaveTokenSourceGeneric,
} = require("./classification");
const { bot: logger } = require("./logger");
const axios = require("axios");

// Minimal ABI to read ERC20 balances reliably
const ERC20_BALANCE_ABI = [
  "function balanceOf(address) view returns (uint256)",
];

// Chain config
const CHAIN = (process.env.CHAIN || "bsc").toLowerCase();
const IS_BSC = CHAIN === "bsc";
const IS_BASE = CHAIN === "base";
const CHAIN_ID = IS_BSC ? 56 : IS_BASE ? 8453 : 1;

const TOKENS = getTokensForChain(CHAIN_ID);

const FACTORY_V2_ADDRESS = IS_BSC
  ? "0xca143ce32fe78f1f7019d7d551a6402fc5350c73"
  : IS_BASE
  ? "0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6" // Uniswap V2-like on Base (Sushiswap)
  : "0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f";
const FACTORY_V3_ADDRESS = IS_BSC
  ? "0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865"
  : IS_BASE
  ? "0x33128a8fC17869897dcE68Ed026d694621f6FDfD" // Uniswap V3 Base
  : "0x1F98431c8aD98523631AE4a59f267346ea31F984";

logger.chain(`Chain: ${CHAIN}`);
logger.chain(`Factory V2: ${FACTORY_V2_ADDRESS}`);
logger.chain(`Factory V3: ${FACTORY_V3_ADDRESS}`);

// Telegram setup
try {
  const token = IS_BSC
    ? process.env.TELEGRAM_BOT_TOKEN_BSC || process.env.TELEGRAM_BOT_TOKEN
    : IS_BASE
    ? process.env.TELEGRAM_BOT_TOKEN_BASE || process.env.TELEGRAM_BOT_TOKEN
    : process.env.TELEGRAM_BOT_TOKEN_ETH || process.env.TELEGRAM_BOT_TOKEN;
  if (token) setBotToken(token);
  setSubscribersFile(process.env.SUBSCRIBERS_FILE || "subscribers.json");
  setChainIdKey(CHAIN_ID);
} catch (_) {}

// Provider
const provider = getProviderForChain(CHAIN_ID);

// For V2: find pair address via factoryV2.getPair(token, base)
const factoryV2 = new ethers.Contract(
  FACTORY_V2_ADDRESS,
  FACTORY_V2_ABI,
  provider
);
// For V3: find pool address via factoryV3.getPool(token, base, fee) common fees
const factoryV3 = new ethers.Contract(
  FACTORY_V3_ADDRESS,
  FACTORY_V3_ABI,
  provider
);

function isWatchedToken(address) {
  const targetSet = new Set(
    Object.values(TOKENS).map((t) => ethers.getAddress(t.address))
  );
  try {
    return targetSet.has(ethers.getAddress(address));
  } catch (_) {
    return false;
  }
}

function shouldNotifyByBaseReserve({ token0, token1, reserve0, reserve1 }) {
  try {
    const t0 = ethers.getAddress(token0);
    const t1 = ethers.getAddress(token1);

    let baseMeta = null;
    for (const t of Object.values(TOKENS || {})) {
      const addr = ethers.getAddress(t.address);
      if (t0 === addr || t1 === addr) {
        baseMeta = {
          symbol: t.symbol,
          decimals: t.decimals,
          reserve: t0 === addr ? reserve0 : reserve1,
        };
        break;
      }
    }
    if (!baseMeta) return false;

    let threshold;
    if (
      baseMeta.symbol === "USDT" ||
      baseMeta.symbol === "USDC" ||
      baseMeta.symbol === "BUSD" ||
      baseMeta.symbol === "DAI"
    ) {
      threshold = ethers.parseUnits("1000", baseMeta.decimals);
    } else if (baseMeta.symbol === (IS_BSC ? "WBNB" : "WETH")) {
      threshold = ethers.parseUnits("1", baseMeta.decimals);
    } else {
      return false;
    }

    return (
      baseMeta.reserve &&
      (baseMeta.reserve.gte
        ? baseMeta.reserve.gte(threshold)
        : baseMeta.reserve >= threshold)
    );
  } catch (_) {
    return false;
  }
}

async function describePair(pairAddress) {
  return await describePairGeneric(provider, pairAddress, PAIR_ABI, ERC20_ABI);
}

function linkForAddress(addr) {
  if (IS_BSC) return bscScanAddressUrl(addr);
  if (IS_BASE) return basescanAddressUrl(addr);
  return etherscanAddressUrl(addr);
}

function linkForHolders(addr) {
  return linkForAddress(addr).replace("address", "token") + "#balances";
}

// ===== Shared helpers to eliminate duplication between V2/V3 handlers =====
function getCsvSymbolMapForChain() {
  const rows = readCSVData();
  const norm = (a) => {
    try {
      return ethers.getAddress(a);
    } catch (_) {
      return a;
    }
  };
  const byAddr = new Map();
  for (const r of rows) {
    if (!r || String(r.chainId) !== String(CHAIN_ID)) continue;
    const a = norm(r.address);
    if (!a || !r.symbol) continue;
    // Avoid poisoning map with mismatched base symbols
    const known = Object.values(TOKENS).find((t) => t.symbol === r.symbol);
    if (known) {
      try {
        const knownAddr = norm(known.address);
        if (knownAddr !== norm(r.address)) {
          // Symbol claims a known base but address doesn't match; skip
          continue;
        }
      } catch (_) {}
    }
    byAddr.set(a, r.symbol);
  }
  return { byAddr, norm };
}

function getCsvClassificationForPair(pairAddress) {
  try {
    const rows = readCSVData();
    const pid = String(CHAIN_ID);
    const target = String(pairAddress).toLowerCase();
    for (const r of rows) {
      if (!r) continue;
      if (String(r.chainId) !== pid) continue;
      if (String(r.pair || "").toLowerCase() === target) {
        return r.classification || null;
      }
    }
  } catch (_) {}
  return null;
}

function getCsvDescribeForAddress(pairAddress, orderTokens) {
  try {
    const rows = readCSVData();
    const pid = String(CHAIN_ID);
    const target = String(pairAddress).toLowerCase();
    const norm = (a) => {
      try {
        return ethers.getAddress(a);
      } catch (_) {
        return String(a || "").toLowerCase();
      }
    };
    const ot0 =
      orderTokens && orderTokens.token0 ? norm(orderTokens.token0) : null;
    const ot1 =
      orderTokens && orderTokens.token1 ? norm(orderTokens.token1) : null;
    const resolveSymDec = (addr, csvSymbol) => {
      // Prefer known base token metadata when address matches
      for (const v of Object.values(TOKENS)) {
        if (norm(v.address) === norm(addr)) {
          return { sym: v.symbol, dec: v.decimals };
        }
      }
      // Use CSV symbol only if it does not falsely claim a known base symbol
      if (csvSymbol) {
        const clashes = Object.values(TOKENS).find(
          (v) => v.symbol === csvSymbol
        );
        if (!clashes || norm(clashes.address) === norm(addr)) {
          return { sym: csvSymbol, dec: 18 };
        }
      }
      return { sym: String(addr).slice(0, 6), dec: 18 };
    };
    for (const r of rows) {
      if (!r) continue;
      if (String(r.chainId) !== pid) continue;
      if (String(r.pair || "").toLowerCase() !== target) continue;
      const otherAddr = norm(r.address);
      const otherSym = r.symbol || null;
      const baseSym = r.base || null;
      if (!ot0 || !ot1) {
        return null;
      }
      // Determine which on-chain slot is the CSV "other" address; the other slot is base
      if (ot0 === otherAddr) {
        // token0 is other, token1 is base
        const res0 = resolveSymDec(orderTokens.token0, otherSym);
        const res1 = resolveSymDec(orderTokens.token1, baseSym);
        return {
          token0: orderTokens.token0,
          token1: orderTokens.token1,
          sym0: res0.sym,
          sym1: res1.sym,
          dec0: res0.dec,
          dec1: res1.dec,
        };
      }
      if (ot1 === otherAddr) {
        // token1 is other, token0 is base
        const res0 = resolveSymDec(orderTokens.token0, baseSym);
        const res1 = resolveSymDec(orderTokens.token1, otherSym);
        return {
          token0: orderTokens.token0,
          token1: orderTokens.token1,
          sym0: res0.sym,
          sym1: res1.sym,
          dec0: res0.dec,
          dec1: res1.dec,
        };
      }
      // If the other address isn't either token, return null to fallback
      return null;
    }
  } catch (_) {}
  return null;
}

// Minimal on-chain helpers to get token ordering without fetching ERC20 metadata
async function getPairTokens(pairAddress) {
  try {
    const pair = new ethers.Contract(pairAddress, PAIR_ABI, provider);
    const [t0, t1] = await Promise.all([pair.token0(), pair.token1()]);
    return { token0: t0, token1: t1 };
  } catch (_) {
    return { token0: null, token1: null };
  }
}

async function getPoolTokens(poolAddress) {
  try {
    const pool = new ethers.Contract(poolAddress, POOL_V3_ABI, provider);
    const [t0, t1] = await Promise.all([pool.token0(), pool.token1()]);
    return { token0: t0, token1: t1 };
  } catch (_) {
    return { token0: null, token1: null };
  }
}

function buildDisplayFromRaw({
  token0,
  token1,
  sym0,
  sym1,
  dec0,
  dec1,
  raw0,
  raw1,
}) {
  const amount0 = ethers.formatUnits(raw0, dec0 ?? 18);
  const amount1 = ethers.formatUnits(raw1, dec1 ?? 18);

  const { byAddr, norm } = getCsvSymbolMapForChain();

  const isBase0 = isTokenBased(token0, TOKENS);
  const displayToken0 = isBase0 ? token0 : token1;
  const displayToken1 = isBase0 ? token1 : token0;
  const csvSym0 = byAddr.get(norm(displayToken0));
  const csvSym1 = byAddr.get(norm(displayToken1));
  const knownSym0 = (() => {
    for (const t of Object.values(TOKENS))
      if (norm(t.address) === norm(displayToken0)) return t.symbol;
    return null;
  })();
  const knownSym1 = (() => {
    for (const t of Object.values(TOKENS))
      if (norm(t.address) === norm(displayToken1)) return t.symbol;
    return null;
  })();
  const displaySym0 = csvSym0 || knownSym0 || (isBase0 ? sym0 : sym1);
  const displaySym1 = csvSym1 || knownSym1 || (isBase0 ? sym1 : sym0);
  const displayAmt0 = isBase0 ? amount0 : amount1;
  const displayAmt1 = isBase0 ? amount1 : amount0;

  return {
    isBase0,
    displayToken0,
    displayToken1,
    displaySym0,
    displaySym1,
    displayAmt0,
    displayAmt1,
    amount0,
    amount1,
  };
}

async function classifyNonBaseToken(token0, token1) {
  try {
    const bases = new Set(
      Object.values(TOKENS).map((t) => ethers.getAddress(t.address))
    );
    const nonBaseAddress = bases.has(ethers.getAddress(token0))
      ? token1
      : bases.has(ethers.getAddress(token1))
      ? token0
      : null;
    if (!nonBaseAddress) return null;
    return await fetchAndSaveTokenSourceGeneric(
      nonBaseAddress,
      CHAIN_ID,
      process.env.ETHERSCAN_API_KEY,
      new Map()
    );
  } catch (ex) {
    logger.error("Classification error", ex);
    return null;
  }
}

// V2 handler
async function onNewPair(pairAddress, token0, token1) {
  const watch = isWatchedToken(token0) || isWatchedToken(token1);
  if (!watch) return;

  retry(
    async () => {
      try {
        const { token0, token1, sym0, sym1, dec0, dec1 } = await describePair(
          pairAddress
        );
        logger.pair(`New V2 Pair: ${pairAddress} ${sym0},${sym1}`);

        const pair = new ethers.Contract(pairAddress, PAIR_ABI, provider);
        const reserves = await pair.getReserves();
        const reserve0 = reserves[0];
        const reserve1 = reserves[1];

        const shouldNotify = shouldNotifyByBaseReserve({
          token0,
          token1,
          reserve0,
          reserve1,
        });
        if (!shouldNotify) {
          logger.warn("V2 Pair: insufficient reserve, skipped");
          return;
        }

        const {
          isBase0,
          displayToken0,
          displayToken1,
          displaySym0,
          displaySym1,
          displayAmt0,
          displayAmt1,
          amount0,
          amount1,
        } = buildDisplayFromRaw({
          token0,
          token1,
          sym0,
          sym1,
          dec0,
          dec1,
          raw0: reserve0,
          raw1: reserve1,
        });

        const clsType = await retry(
          async () => await classifyNonBaseToken(token0, token1),
          { retries: 3, minDelayMs: 800, maxDelayMs: 1800 }
        ).catch(() => null);
        logger.debug("V2 Pair classification", clsType);

        const displayType =
          clsType && /^0x/i.test(String(clsType)) ? "unknown" : clsType;

        // Get honeypot information
        let honeypotInfo = await checkHoneypot(
          displayToken1,
          pairAddress,
          CHAIN_ID
        );
        let holderInfo = await getTopHolders(displayToken1, CHAIN_ID);

        const msg = buildV2PairMessage(
          {
            displayToken0,
            displayToken1,
            displaySym0,
            displaySym1,
            typeInfo: displayType,
            amount0: displayAmt0,
            amount1: displayAmt1,
            pairAddress,
            honeypotInfo,
            holderInfo,
          },
          {
            dexLabel: IS_BSC ? "PancakeSwap" : "Uniswap",
            linkForAddress,
            linkForHolders,
          }
        );

        const keyboard = {
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: "🔄 Refresh",
                  callback_data: `refresh:v2:${pairAddress}`,
                },
                {
                  text: "🚫 Skip type",
                  callback_data: `skip:${displayType || "unknown"}`,
                },
              ],
            ],
          },
        };
        await broadcastMessage(msg, {
          ...keyboard,
          __typeLabel: displayType || "unknown",
        });

        await appendToCSV({
          chainId: CHAIN_ID,
          type: "V2",
          pair_address: pairAddress,
          base_token_symbol: displaySym0,
          other_token_address: displayToken1,
          other_token_symbol: displaySym1,
          classification: displayType,
          reserve0: amount0,
          reserve1: amount1,
        });
      } catch (_) {}
    },
    { retries: 3 }
  );
}

// V3 handler
async function onNewV3Pool(pairAddress, token0, token1, fee, tickSpacing) {
  const watch = isWatchedToken(token0) || isWatchedToken(token1);
  if (!watch) return;

  retry(
    async () => {
      try {
        const { token0, token1, sym0, sym1, dec0, dec1 } = await describePair(
          pairAddress
        );
        logger.pair(`New V3 Pool: ${pairAddress} ${sym0},${sym1}`);

        const erc0 = new ethers.Contract(token0, ERC20_BALANCE_ABI, provider);
        const erc1 = new ethers.Contract(token1, ERC20_BALANCE_ABI, provider);
        const [bal0, bal1] = await Promise.all([
          erc0.balanceOf(pairAddress).catch(() => 0n),
          erc1.balanceOf(pairAddress).catch(() => 0n),
        ]);

        const shouldNotify = shouldNotifyByBaseReserve({
          token0,
          token1,
          reserve0: bal0,
          reserve1: bal1,
        });
        if (!shouldNotify) {
          logger.warn("V3 Pool: insufficient reserve, skipped");
          return;
        }

        const disp = buildDisplayFromRaw({
          token0,
          token1,
          sym0,
          sym1,
          dec0,
          dec1,
          raw0: bal0,
          raw1: bal1,
        });

        const clsType = await (async () => {
          const bases = new Set(
            Object.values(TOKENS).map((t) => ethers.getAddress(t.address))
          );
          const nonBaseAddress = bases.has(ethers.getAddress(token0))
            ? token1
            : bases.has(ethers.getAddress(token1))
            ? token0
            : null;
          if (!nonBaseAddress) return null;
          try {
            return await retry(
              async () =>
                await fetchAndSaveTokenSourceGeneric(
                  nonBaseAddress,
                  CHAIN_ID,
                  process.env.ETHERSCAN_API_KEY,
                  new Map()
                ),
              { retries: 3, minDelayMs: 800, maxDelayMs: 1800 }
            ).catch(() => null);
          } catch (_) {
            return null;
          }
        })();
        logger.debug("V3 Pool classification", clsType);

        const {
          isBase0,
          displayToken0,
          displayToken1,
          displaySym0,
          displaySym1,
          displayAmt0,
          displayAmt1,
        } = disp;

        const displayTypeV3 =
          clsType && /^0x/i.test(String(clsType)) ? "unknown" : clsType;

        // Get honeypot information
        let honeypotInfo = await checkHoneypot(
          displayToken1,
          pairAddress,
          CHAIN_ID
        );

        const msg = buildV3PoolMessage(
          {
            displayToken0,
            displayToken1,
            displaySym0,
            displaySym1,
            typeInfo: displayTypeV3,
            amount0: displayAmt0,
            amount1: displayAmt1,
            pairAddress,
            honeypotInfo,
          },
          {
            dexLabel: IS_BSC ? "PancakeSwap" : "Uniswap",
            linkForAddress,
            linkForHolders,
          }
        );
        const keyboardV3 = {
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: "🔄 Refresh",
                  callback_data: `refresh:v3:${pairAddress}`,
                },
                {
                  text: "🚫 Skip type",
                  callback_data: `skip:${displayTypeV3 || "unknown"}`,
                },
              ],
            ],
          },
        };
        await broadcastMessage(msg, {
          ...keyboardV3,
          __typeLabel: displayTypeV3 || "unknown",
        });

        await appendToCSV({
          chainId: CHAIN_ID,
          type: "V3",
          pair_address: pairAddress,
          base_token_symbol: displaySym0,
          other_token_address: displayToken1,
          other_token_symbol: displaySym1,
          classification: clsType,
          reserve0: "",
          reserve1: "",
        });
      } catch (_) {}
    },
    { retries: 3 }
  );
}

async function refreshMessage(
  queryId,
  chatId,
  messageId,
  pairAddress,
  order,
  isV2
) {
  let token0, token1, sym0, sym1, dec0, dec1;
  const csv = getCsvDescribeForAddress(pairAddress, order);
  if (csv) {
    ({ token0, token1, sym0, sym1, dec0, dec1 } = csv);
  } else {
    ({ token0, token1, sym0, sym1, dec0, dec1 } = await describePair(
      pairAddress
    ));
  }
  const erc0 = new ethers.Contract(token0, ERC20_BALANCE_ABI, provider);
  const erc1 = new ethers.Contract(token1, ERC20_BALANCE_ABI, provider);
  const [bal0, bal1] = await Promise.all([
    erc0.balanceOf(pairAddress).catch(() => 0n),
    erc1.balanceOf(pairAddress).catch(() => 0n),
  ]);

  const {
    displayToken0,
    displayToken1,
    displaySym0,
    displaySym1,
    displayAmt0,
    displayAmt1,
  } = buildDisplayFromRaw({
    token0,
    token1,
    sym0,
    sym1,
    dec0,
    dec1,
    raw0: bal0,
    raw1: bal1,
  });

  const currentReserve0 = parseFloat(displayAmt0);
  const currentReserve1 = parseFloat(displayAmt1);

  // Define thresholds based on token type
  const getThreshold = (symbol) => {
    const stablecoins = ["USDC", "USDT", "BUSD", "DAI"];
    const wrappedNative = ["WBNB", "WETH"];

    if (stablecoins.includes(symbol)) return 100;
    if (wrappedNative.includes(symbol)) return 0.1;
    return 0; // No threshold for other tokens
  };

  const threshold0 = getThreshold(displaySym0);
  const threshold1 = getThreshold(displaySym1);

  const droppedBelowThreshold =
    (threshold0 > 0 && currentReserve0 < threshold0) ||
    (threshold1 > 0 && currentReserve1 < threshold1);

  if (droppedBelowThreshold) {
    try {
      await answerCallbackQuery(
        queryId,
        "Pair balances dropped below threshold (< 100 USD/0.1 WBNB)",
        false
      );
      await deleteMessage(chatId, messageId);
    } catch (ex) {}
    return null; // Signal to not update the message
  }

  // Prefer CSV classification if this pool address was logged as pair
  let clsType = getCsvClassificationForPair(pairAddress);
  if (!clsType || clsType === "unknown") {
    clsType = await classifyNonBaseToken(token0, token1);
  }
  const typeInfo =
    clsType && /^0x/i.test(String(clsType)) ? "unknown" : clsType;

  // Get honeypot information for refresh
  let honeypotInfo = await checkHoneypot(displayToken1, pairAddress, CHAIN_ID);
  let holderInfo = await getTopHolders(displayToken1, CHAIN_ID);

  const text = isV2
    ? buildV2PairMessage(
        {
          displayToken0,
          displayToken1,
          displaySym0,
          displaySym1,
          typeInfo,
          amount0: displayAmt0,
          amount1: displayAmt1,
          pairAddress,
          honeypotInfo,
          holderInfo,
        },
        {
          dexLabel: IS_BSC ? "PancakeSwap" : "Uniswap",
          linkForAddress,
          linkForHolders,
        }
      )
    : buildV3PoolMessage(
        {
          displayToken0,
          displayToken1,
          displaySym0,
          displaySym1,
          typeInfo,
          amount0: displayAmt0,
          amount1: displayAmt1,
          pairAddress,
          honeypotInfo,
          holderInfo,
        },
        {
          dexLabel: IS_BSC ? "PancakeSwap" : "Uniswap",
          linkForAddress,
          linkForHolders,
        }
      );

  upsertCSVRow({
    chainId: CHAIN_ID,
    type: isV2 ? "V2" : "V3",
    pair_address: pairAddress,
    base_token_symbol: displaySym0,
    other_token_address: displayToken1,
    other_token_symbol: displaySym1,
    classification: typeInfo || "",
    reserve0: displayAmt0,
    reserve1: displayAmt1,
  });
  const keyboard = {
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: "🔄 Refresh",
            callback_data: `refresh:${isV2 ? "v2" : "v3"}:${pairAddress}`,
          },
          {
            text: "🚫 Skip type",
            callback_data: `skip:${typeInfo || "unknown"}`,
          },
        ],
      ],
    },
  };
  return { text, keyboard };
}

function start() {
  initializeCSV();

  initBot();
  factoryV2.on("PairCreated", async (token0, token1, pair, event) => {
    try {
      await onNewPair(pair, token0, token1);
    } catch (_) {}
  });
  logger.info(
    `Listening for new ${IS_BSC ? "PancakeSwap" : "Uniswap"} V2 pairs...`
  );

  factoryV3.on(
    "PoolCreated",
    async (token0, token1, fee, tickSpacing, pool, event) => {
      try {
        await onNewV3Pool(pool, token0, token1, fee, tickSpacing);
      } catch (_) {}
    }
  );
  logger.info(
    `Listening for new ${IS_BSC ? "PancakeSwap" : "Uniswap"} V3 pools...`
  );

  onStartCommand((msg) => {
    const chatId = msg.chat.id;
    try {
      addSubscriber(chatId);
    } catch (_) {}
    const hello = [
      `<b>${IS_BSC ? "PancakeSwap" : "Uniswap"} V2 & V3 Monitor</b>`,
      `✅ You are now subscribed to notifications!`,
      `Use /stop to unsubscribe.`,
      ``,
      `<b>Commands</b>`,
      `/help — Show all commands`,
      `/skips — Manage skipped contract types`,
      ``,
      `<b>Inline buttons</b>`,
      `🔄 Refresh — Update reserves/balances and classification`,
      `🚫 Skip type — Skip this classification (applies to similar types)`,
    ].join("\n");
    sendMessage(chatId, hello).catch(() => {});
  });

  onStopCommand((msg) => {
    const chatId = msg.chat.id;
    try {
      removeSubscriber(chatId);
    } catch (_) {}
    const goodbye = [
      `<b>${IS_BSC ? "PancakeSwap" : "Uniswap"} V2 & V3 Monitor</b>`,
      `❌ You have been unsubscribed from notifications.`,
      `Use /start to subscribe again.`,
    ].join("\n");
    sendMessage(chatId, goodbye).catch(() => {});
  });

  // /detect <tokenAddress>
  onDetectCommand(async (msg, match) => {
    const chatId = msg.chat.id;
    const raw = match && match[1] ? match[1] : null;
    if (!raw) {
      sendMessage(chatId, "Usage: /detect <tokenAddress>").catch(() => {});
      return;
    }
    try {
      const tokenAddress = ethers.getAddress(raw);
      const bases = Object.values(TOKENS).map((t) =>
        ethers.getAddress(t.address)
      );
      // Try broader common fee tiers
      const fees = [100, 500, 2500, 3000, 10000];

      const detectingMsg = await sendMessage(
        chatId,
        `Detecting pairs/pools for <code>${tokenAddress}</code>...`
      ).catch(() => null);

      const foundSet = new Set();
      const found = [];

      // V2 pairs
      for (const base of bases) {
        try {
          const pair = await factoryV2.getPair(tokenAddress, base);
          if (pair && pair !== ethers.ZeroAddress) {
            const addr = ethers.getAddress(pair);
            if (!foundSet.has(addr)) {
              foundSet.add(addr);
              found.push({ kind: "v2", address: addr });
            }
          }
        } catch (e) {}
      }

      // Helper to sort tokens for V3
      const sortTokens = (a, b) =>
        ethers.getAddress(a).toLowerCase() < ethers.getAddress(b).toLowerCase()
          ? [ethers.getAddress(a), ethers.getAddress(b)]
          : [ethers.getAddress(b), ethers.getAddress(a)];

      // V3 pools
      for (const base of bases) {
        const [t0, t1] = sortTokens(tokenAddress, base);
        for (const fee of fees) {
          try {
            const pool = await factoryV3.getPool(t0, t1, fee);
            if (pool && pool !== ethers.ZeroAddress) {
              const addr = ethers.getAddress(pool);
              if (!foundSet.has(addr)) {
                foundSet.add(addr);
                found.push({ kind: "v3", address: addr });
              }
            }
          } catch (e) {}
        }
      }

      if (found.length === 0) {
        if (detectingMsg && detectingMsg.message_id) {
          await editMessage(
            chatId,
            detectingMsg.message_id,
            `No pairs/pools found for <code>${tokenAddress}</code>.`
          ).catch(() => {});
        } else {
          sendMessage(chatId, "No pairs/pools found for this token.").catch(
            () => {}
          );
        }
        return;
      }

      if (detectingMsg && detectingMsg.message_id) {
        await editMessage(
          chatId,
          detectingMsg.message_id,
          `Found <b>${found.length}</b> pairs/pools for <code>${tokenAddress}</code>...`
        ).catch(() => {});
      }

      // For each found, trigger a refresh render once
      for (const item of found.slice(0, 5)) {
        const address = item.address;
        logger.debug(`Detecting ${item.kind} ${address}`);
        const order =
          item.kind === "v2"
            ? await getPairTokens(address)
            : await getPoolTokens(address);
        const result = await refreshMessage(
          "detect",
          chatId,
          0,
          address,
          order,
          item.kind === "v2"
        );
        if (result && result.text) {
          await sendMessage(chatId, result.text, result.keyboard).catch(
            () => {}
          );
        }
      }
    } catch (e) {
      logger.error("Detection failed", e?.message || e);
      sendMessage(chatId, "Failed to detect pairs for this token.").catch(
        () => {}
      );
    }
  });

  // Refresh handlers
  registerRefreshHandler("v2", async (pairAddress, query) => {
    const order = await getPairTokens(pairAddress);

    return await refreshMessage(
      query.id,
      query.message.chat.id,
      query.message.message_id,
      pairAddress,
      order,
      true
    );
  });

  registerRefreshHandler("v3", async (poolAddress, query) => {
    const order = await getPoolTokens(poolAddress);

    return await refreshMessage(
      query.id,
      query.message.chat.id,
      query.message.message_id,
      poolAddress,
      order,
      false
    );
  });
}

start();
