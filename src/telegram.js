"use strict";

const TelegramBot = require("node-telegram-bot-api");
const fs = require("fs");
const path = require("path");
const {
  getCsvTokenAddressForPair,
  getCsvTokenSymbolForPair,
} = require("./csv");

const {
  htmlLink,
  bscScanAddressUrl,
  etherscanAddressUrl,
  basescanAddressUrl,
  checkHoneypot,
} = require("./utils");
const { telegram: logger } = require("./logger");

let botInstance = null;
let subscribers = new Set();
let subscribersMap = {}; // { [chainKey: string]: number[] }
let tokenOverride = null;
let refreshHandlers = new Map();
let refreshListenerSetup = false;
// Skip preferences: chatId -> Set of type labels
let skipTypesByChat = new Map();
function normalizeTypeLabel(label) {
  try {
    const raw = String(label || "").trim();
    // Strip trailing similarity score like " (99.8%)"
    const noScore = raw.replace(/\s*\(\d{1,3}(?:\.\d+)?%\)\s*$/, "");
    // If Proxy(...), prefer the inner main classification (e.g., Proxy (Spam (Max)) -> Spam)
    const proxyMatch = noScore.match(/^Proxy\s*\(([^)]+)\)/i);
    const base = proxyMatch ? proxyMatch[1] : noScore;
    // Reduce to main classification before subtype in parentheses, e.g. "BEP20 (XYZ)" -> "BEP20"
    return base.trim();
  } catch (_) {
    return String(label || "");
  }
}

let SKIPS_FILE = null;
let SKIPS_FILE_SET = false;
let CHAIN_OVERRIDE_KEY = null;

// Subscribers file path (single file; per-chain mapping inside)
let SUBSCRIBERS_FILE = process.env.SUBSCRIBERS_FILE
  ? path.join(__dirname, "..", process.env.SUBSCRIBERS_FILE)
  : path.join(__dirname, "..", "subscribers.json");

function getChainKey() {
  if (CHAIN_OVERRIDE_KEY) return String(CHAIN_OVERRIDE_KEY);
  const envChain = (process.env.CHAIN || "").toLowerCase();
  if (envChain === "bsc") return "56";
  if (envChain === "eth") return "1";
  if (envChain === "base") return "8453";
  return "default";
}

function linkForAddress(addr) {
  const chainKey = getChainKey();
  if (chainKey === "56") return bscScanAddressUrl(addr);
  if (chainKey === "8453") return basescanAddressUrl(addr);
  return etherscanAddressUrl(addr);
}

function setChainIdKey(id) {
  try {
    if (id == null) return;
    CHAIN_OVERRIDE_KEY = String(id);
  } catch (_) {}
}

function setSubscribersFile(filePath) {
  try {
    if (!filePath || typeof filePath !== "string") return;
    const resolved = path.isAbsolute(filePath)
      ? filePath
      : path.join(__dirname, "..", filePath);
    SUBSCRIBERS_FILE = resolved;
    SUBSCRIBERS_FILE_SET = true;
  } catch (_) {}
}

// Load subscribers from file on startup
function loadSubscribers() {
  try {
    if (fs.existsSync(SUBSCRIBERS_FILE)) {
      const data = fs.readFileSync(SUBSCRIBERS_FILE, "utf8");
      let parsed = {};
      try {
        parsed = JSON.parse(data);
      } catch (_) {
        parsed = {};
      }
      const chainKey = getChainKey();
      // Backward compatibility: file might be a flat array
      if (Array.isArray(parsed)) {
        subscribersMap = { [chainKey]: parsed };
      } else if (parsed && typeof parsed === "object") {
        subscribersMap = parsed;
      } else {
        subscribersMap = {};
      }
      const list = Array.isArray(subscribersMap[chainKey])
        ? subscribersMap[chainKey]
        : [];
      subscribers = new Set(list);
      logger.info(
        `Loaded ${subscribers.size} subscribers for chain ${chainKey} from ${SUBSCRIBERS_FILE}`
      );
    }
  } catch (error) {
    logger.error("Error loading subscribers", error.message);
  }
}

// Save subscribers to file
function saveSubscribers() {
  try {
    const chainKey = getChainKey();
    const mapCopy = { ...(subscribersMap || {}) };
    mapCopy[chainKey] = Array.from(subscribers);
    fs.writeFileSync(SUBSCRIBERS_FILE, JSON.stringify(mapCopy), "utf8");
    logger.info(
      `Saved ${subscribers.size} subscribers for chain ${chainKey} to ${SUBSCRIBERS_FILE}`
    );
  } catch (error) {
    logger.error("Error saving subscribers", error.message);
  }
}

// Add subscriber
function addSubscriber(chatId) {
  subscribers.add(chatId);
  saveSubscribers();
  logger.success(
    `Added subscriber: ${chatId} (total: ${subscribers.size})`
  );
}

// Remove subscriber
function removeSubscriber(chatId) {
  subscribers.delete(chatId);
  saveSubscribers();
  logger.info(
    `Removed subscriber: ${chatId} (total: ${subscribers.size})`
  );
}

// Get all subscribers
function getSubscribers() {
  return Array.from(subscribers);
}

function setBotToken(token) {
  tokenOverride = token || tokenOverride;
}

function initBot() {
  if (!botInstance) {
    // Using a single subscribers file; mapping per chain inside the file
    // Use single skips file across all chains
    if (!SKIPS_FILE_SET) {
      try {
        const provided = process.env.SKIPS_FILE;
        SKIPS_FILE = provided
          ? path.join(__dirname, "..", provided)
          : path.join(__dirname, "..", "skips.json");
      } catch (_) {
        SKIPS_FILE = path.join(__dirname, "..", "skips.json");
      }
      SKIPS_FILE_SET = true;
      logger.info(`Using skips file: ${SKIPS_FILE}`);
    }
    const token = tokenOverride || process.env.TELEGRAM_BOT_TOKEN;
    if (!token) throw new Error("TELEGRAM_BOT_TOKEN is not set");
    botInstance = new TelegramBot(token, { polling: true });
    loadSubscribers();
    // load skips
    try {
      if (SKIPS_FILE && fs.existsSync(SKIPS_FILE)) {
        const data = fs.readFileSync(SKIPS_FILE, "utf8");
        const obj = JSON.parse(data || "{}");
        const map = new Map();
        for (const [k, arr] of Object.entries(obj)) {
          const normed = Array.isArray(arr)
            ? arr.map((t) => normalizeTypeLabel(t))
            : [];
          map.set(String(k), new Set(normed));
        }
        skipTypesByChat = map;
        logger.info(`Loaded skip prefs from ${SKIPS_FILE}`);
      }
    } catch (e) {
      logger.error("Error loading skip prefs", e?.message || e);
    }

    // Register /skips command to show current skipped types for this user
    try {
      botInstance.onText(/^\/skips\b/i, (msg) => {
        const chatId = msg.chat.id;
        const list = Array.from(skipTypesByChat.get(String(chatId)) || []);
        const title = "Your skipped contract types:";
        const lines = list.length > 0 ? list.map((t) => `• ${t}`) : ["(none)"];
        const text = [title, "", ...lines].join("\n");
        const keyboard = list.length
          ? {
              reply_markup: {
                inline_keyboard: list.map((t) => [
                  { text: `✅ Unskip ${t}`, callback_data: `unskip:${t}` },
                ]),
              },
            }
          : {};
        sendMessage(chatId, text, keyboard).catch(() => {});
      });
    } catch (_) {}

    // Register /help command
    try {
      botInstance.onText(/^\/help(?:@[\w_]+)?\b/i, (msg) => {
        const chatId = msg.chat.id;
        const helpLines = [
          `<b>Available commands</b>`,
          ``,
          `/start — Subscribe to notifications`,
          `/stop — Unsubscribe from notifications`,
          `/detect <code>tokenAddress</code> — Detect V2/V3 pairs with known bases and show status`,
          `/skips — List your skipped contract types with Unskip buttons`,
          ``,
          `<b>Inline buttons</b>`,
          `🔄 Refresh — Update reserves/balances and classification`,
          `🚫 Skip type — Stop receiving messages of that contract type`,
        ].join("\n");
        sendMessage(chatId, helpLines).catch(() => {});
      });
    } catch (_) {}
  }
  return botInstance;
}

async function sendMessage(chatId, text, options = {}) {
  return botInstance.sendMessage(chatId, text, {
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...options,
  });
}

// Edit an existing message
async function editMessage(chatId, messageId, text, options = {}) {
  return botInstance.editMessageText(text, {
    chat_id: chatId,
    message_id: messageId,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...options,
  });
}

async function deleteMessage(chatId, messageId) {
  return botInstance.deleteMessage(chatId, messageId);
}

// Broadcast message to all subscribers
async function broadcastMessage(text, options = {}) {
  const subscriberList = getSubscribers();

  if (subscriberList.length === 0) {
    logger.warn("No subscribers to broadcast to");
    return;
  }

  logger.info(
    `Broadcasting to ${subscriberList.length} subscribers`
  );

  const typeLabel =
    options && options.__typeLabel ? String(options.__typeLabel) : null;
  const promises = subscriberList.map(async (chatId) => {
    try {
      if (typeLabel) {
        const set = skipTypesByChat.get(String(chatId));
        const norm = normalizeTypeLabel(typeLabel);
        if (set && (set.has(typeLabel) || set.has(norm))) {
          return;
        }
      }
      await botInstance.sendMessage(chatId, text, {
        parse_mode: "HTML",
        disable_web_page_preview: true,
        ...options,
      });
    } catch (error) {
      logger.error(`Failed to send to ${chatId}`, error.message);
      // If user blocked the bot or chat doesn't exist, remove them
      if (
        error.response &&
        (error.response.statusCode === 403 || error.response.statusCode === 400)
      ) {
        removeSubscriber(chatId);
      }
    }
  });

  await Promise.allSettled(promises);
}

function onStartCommand(handler) {
  botInstance.onText(/^\/start\b/i, handler);
}

function onStopCommand(handler) {
  botInstance.onText(/^\/stop\b/i, handler);
}

// Register /detect command with token address argument
function onDetectCommand(handler) {
  try {
    // Accept /detect and /detect@BotName with a proper EVM address argument
    botInstance.onText(
      /^\/detect(?:@[\w_]+)?\s+(0x[a-fA-F0-9]{40})\b/i,
      handler
    );
  } catch (_) {}
}

// Register callback query handler (for inline keyboard buttons)
function onCallbackQuery(handler) {
  botInstance.on("callback_query", handler);
}

// Answer callback to remove loading state
function answerCallbackQuery(callbackQueryId, text = "", showAlert = false) {
  try {
    return botInstance.answerCallbackQuery(callbackQueryId, {
      text,
      show_alert: showAlert,
    });
  } catch (_) {}
}

// Register a centralized refresh handler for inline buttons.
// builder(address, query) should return { text, keyboard } to edit message.
function registerRefreshHandler(kind, builder) {
  if (!kind || typeof builder !== "function") return;
  refreshHandlers.set(kind, builder);
  if (refreshListenerSetup) return;
  botInstance.on("callback_query", async (query) => {
    try {
      const data = query && query.data ? String(query.data) : "";
      logger.debug(`Processing callback: ${data}`);
      // Handle skip button: data format "skip:<typeLabel>"
      if (data.startsWith("skip:")) {
        const typeLabel = data.slice(5);
        const chatId = query.message.chat.id;
        // add skip preference
        try {
          const key = String(chatId);
          const set = skipTypesByChat.get(key) || new Set();
          if (typeLabel) {
            set.add(normalizeTypeLabel(typeLabel));
          }
          skipTypesByChat.set(key, set);
          if (SKIPS_FILE) {
            const obj = {};
            for (const [k, s] of skipTypesByChat.entries())
              obj[k] = Array.from(s);
            fs.writeFileSync(SKIPS_FILE, JSON.stringify(obj), "utf8");
          }
        } catch (_) {}
        await answerCallbackQuery(query.id, `Skipped: ${typeLabel}`, false);
        return;
      }
      // Handle unskip button: data format "unskip:<typeLabel>"
      if (data.startsWith("unskip:")) {
        const typeLabel = data.slice(7);
        const chatId = query.message.chat.id;
        try {
          const key = String(chatId);
          const set = skipTypesByChat.get(key) || new Set();
          const norm = normalizeTypeLabel(typeLabel);
          if (typeLabel && set.has(typeLabel)) set.delete(typeLabel);
          if (norm && set.has(norm)) set.delete(norm);
          skipTypesByChat.set(key, set);
          if (SKIPS_FILE) {
            const obj = {};
            for (const [k, s] of skipTypesByChat.entries())
              obj[k] = Array.from(s);
            fs.writeFileSync(SKIPS_FILE, JSON.stringify(obj), "utf8");
          }
        } catch (_) {}
        // Re-render skip list if this callback came from /skips message
        try {
          const list = Array.from(skipTypesByChat.get(String(chatId)) || []);
          const title = "Your skipped contract types:";
          const lines =
            list.length > 0 ? list.map((t) => `• ${t}`) : ["(none)"];
          const text = [title, "", ...lines].join("\n");
          const keyboard = list.length
            ? {
                reply_markup: {
                  inline_keyboard: list.map((t) => [
                    { text: `✅ Unskip ${t}`, callback_data: `unskip:${t}` },
                  ]),
                },
              }
            : {};
          await editMessage(chatId, query.message.message_id, text, keyboard);
        } catch (_) {}
        await answerCallbackQuery(query.id, `Unskipped: ${typeLabel}`, false);
        return;
      }
      // Handle honeypot check: data format "hp:<pairAddress>"
      if (data.startsWith("hp:")) {
        const pairAddress = data.substring(3);
        const tokenAddress = getCsvTokenAddressForPair(pairAddress);
        const tokenSymbol = getCsvTokenSymbolForPair(pairAddress);

        if (!tokenAddress) {
          await answerCallbackQuery(
            query.id,
            "Token address not found in CSV",
            false
          );
          return;
        }

        const chatId = query.message.chat.id;
        const chainId = getChainKey();

        await answerCallbackQuery(query.id, "Checking honeypot...", false);

        try {
          const honeypotData = await checkHoneypot(
            tokenAddress,
            pairAddress,
            chainId
          );

          const tokenDisplay = tokenSymbol
            ? htmlLink(linkForAddress(tokenAddress), tokenSymbol)
            : `\`${tokenAddress}\``;
          let resultText = "";

          if (honeypotData && typeof honeypotData === "object") {
            // Parse the actual API response structure
            const isHoneypot = honeypotData.honeypotResult?.isHoneypot;
            const buyTax = honeypotData.simulationResult?.buyTax;
            const sellTax = honeypotData.simulationResult?.sellTax;
            const transferTax = honeypotData.simulationResult?.transferTax;
            const risk = honeypotData.summary?.risk;
            const riskLevel = honeypotData.summary?.riskLevel;
            const flags = honeypotData.flags || [];
            const contractOpenSource = honeypotData.contractCode?.openSource;
            const isProxy = honeypotData.contractCode?.isProxy;

            resultText += `${tokenDisplay} ${
              isHoneypot ? "🚨 Honeypot" : ""
            }\n`;
            resultText += "━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n";

            resultText += `🚨 Risk Level: (${risk}/${riskLevel})\n`;
            if (buyTax !== undefined && buyTax !== null)
              resultText += `📈 **Buy Tax:**  ${buyTax}%\n`;
            if (sellTax !== undefined && sellTax !== null)
              resultText += `📉 **Sell Tax:**   ${sellTax}%\n`;
            if (transferTax !== undefined && transferTax !== null)
              resultText += `🔄 **Tran Tax:**   ${transferTax}%\n`;

            // Contract information
            if (contractOpenSource !== undefined)
              resultText += `   • Verified: ${
                contractOpenSource ? "✅" : "❌"
              }`;
            if (isProxy !== undefined)
              resultText += `   • Proxy: ${isProxy ? "✅" : "❌"}`;

            if (flags.length > 0) {
              resultText += `\n🚩 **Flags:** ${flags.join(", ")}\n`;
            }
          } else {
            resultText += `${tokenDisplay}\n`;
            resultText += "━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n";
            resultText += "❌ *Failed to check honeypot status*\n";
            resultText += "API request failed or returned no data.";
            if (honeypotData) {
              resultText += `\n\nRaw response: ${JSON.stringify(honeypotData)}`;
            }
          }

          await sendMessage(chatId, resultText);
          await answerCallbackQuery(
            query.id,
            "Honeypot check completed",
            false
          );
        } catch (error) {
          logger.honeypot(`Error: ${error?.message || error}`);
          await answerCallbackQuery(
            query.id,
            "Failed to check honeypot",
            false
          );
        }
        return;
      }
      if (!data.startsWith("refresh:")) return;
      const parts = data.split(":");
      const handlerKind = parts[1];
      const address = parts[2];
      const chatId = query.message.chat.id;
      const messageId = query.message.message_id;
      const handler = refreshHandlers.get(handlerKind);
      if (!handler) {
        await answerCallbackQuery(query.id, "No handler", false);
        return;
      }
      const result = await handler(address, query);
      if (result === null) {
        return;
      }
      const text = result && result.text ? String(result.text) : "";
      const keyboard = result && result.keyboard ? result.keyboard : {};
      const currentText =
        query.message && query.message.text ? String(query.message.text) : "";
      if (text && currentText !== text) {
        try {
          await editMessage(chatId, messageId, text, keyboard);
          await answerCallbackQuery(query.id, `Refreshed ${address}`, false);
        } catch (err) {
          logger.error(`Refresh error: ${err?.message || err}`);
          await answerCallbackQuery(query.id, "Failed to refresh", false);
        }
      } else {
        await answerCallbackQuery(query.id, "No changes", false);
      }
    } catch (e) {
      logger.error(`Refresh error: ${e?.message || e}`);
      await answerCallbackQuery(query.id, "Failed to refresh", false);
    }
  });
  refreshListenerSetup = true;
}

module.exports = {
  sendMessage,
  editMessage,
  deleteMessage,
  setBotToken,
  setSubscribersFile,
  setChainIdKey,
  broadcastMessage,
  addSubscriber,
  removeSubscriber,
  getSubscribers,
  initBot,
  onStartCommand,
  onStopCommand,
  onDetectCommand,
  onCallbackQuery,
  answerCallbackQuery,
  registerRefreshHandler,
};
