"use strict";

const { ethers } = require("ethers");
const fs = require("fs");
const path = require("path");
const axios = require("axios");
const { utils: logger } = require("./logger");

// Generic retry with jittered backoff
function retry(fn, options = {}) {
  const retries = options.retries ?? 3;
  const minDelayMs = options.minDelayMs ?? 400;
  const maxDelayMs = options.maxDelayMs ?? 1200;
  let attempt = 0;
  return new Promise(async (resolve, reject) => {
    while (true) {
      try {
        const res = await fn();
        return resolve(res);
      } catch (err) {
        if (attempt >= retries) return reject(err);
        const delay = Math.min(maxDelayMs, minDelayMs * Math.pow(2, attempt));
        const jitter = Math.floor(Math.random() * 250);
        await new Promise((res) => setTimeout(res, delay + jitter));
        attempt += 1;
      }
    }
  });
}

function bscScanAddressUrl(address) {
  return `https://bscscan.com/address/${address}`;
}

function etherscanAddressUrl(address) {
  return `https://etherscan.io/address/${address}`;
}

function basescanAddressUrl(address) {
  return `https://basescan.org/address/${address}`;
}

function htmlLink(url, label) {
  return `<a href="${url}">${label}</a>`;
}

function formatAmountForTg(value) {
  if (value == null) return "";
  const str = String(value);
  return `<code>${str}</code>`;
}

function isTokenBased(address, tokens) {
  const bases = new Set(
    Object.values(tokens).map((t) => ethers.getAddress(t.address))
  );
  const isBased = bases.has(ethers.getAddress(address));
  return isBased;
}

// ====== Source saving utilities ======

function getSourcesOutDir() {
  return path.join(__dirname, "..", "sources");
}

function ensureDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (_) {}
}

function saveVerifiedSource(address, contractName, source) {
  if (!address || !source) return null;
  const outDir = getSourcesOutDir();
  ensureDir(outDir);
  const isMulti = source.startsWith('{"language"') || source.startsWith("{{");
  if (isMulti) {
    const filePath = path.join(outDir, `${address}.json`);
    fs.writeFileSync(filePath, source, { encoding: "utf8" });
    return filePath;
  }
  const filePath = path.join(outDir, `${address}.sol`);
  const header = `// ${contractName || address.slice(0, 10)} @ ${address}\n`;
  fs.writeFileSync(filePath, header + source, { encoding: "utf8" });
  return filePath;
}

// ====== Pair/token helpers (chain-agnostic) ======

async function getTokenMetaGeneric(provider, tokenAddress, ERC20_ABI) {
  return await retry(
    async () => {
      const erc20 = new ethers.Contract(tokenAddress, ERC20_ABI, provider);
      const [symbol, decimals] = await Promise.all([
        erc20.symbol().catch(() => ethers.getAddress(tokenAddress).slice(0, 6)),
        erc20.decimals().catch(() => 18),
      ]);
      return { symbol, decimals: Number(decimals) };
    },
    { retries: 2, minDelayMs: 300, maxDelayMs: 800 }
  );
}

async function describePairGeneric(provider, pairAddress, PAIR_ABI, ERC20_ABI) {
  const pair = new ethers.Contract(pairAddress, PAIR_ABI, provider);
  try {
    const [token0, token1] = await Promise.all([pair.token0(), pair.token1()]);
    const [m0, m1] = await Promise.all([
      getTokenMetaGeneric(provider, token0, ERC20_ABI),
      getTokenMetaGeneric(provider, token1, ERC20_ABI),
    ]);
    return {
      token0,
      token1,
      sym0: m0.symbol,
      sym1: m1.symbol,
      dec0: m0.decimals,
      dec1: m1.decimals,
    };
  } catch (_) {
    const t0 = pairAddress;
    const t1 = pairAddress;
    return {
      token0: t0,
      token1: t1,
      sym0: ethers.getAddress(pairAddress).slice(0, 6),
      sym1: ethers.getAddress(pairAddress).slice(0, 6),
      dec0: 18,
      dec1: 18,
    };
  }
}

function saveBytecode(address, bytecode) {
  if (!address || !bytecode || bytecode === "0x") return null;
  const outDir = getSourcesOutDir();
  ensureDir(outDir);
  const filePath = path.join(outDir, `${address}.bytecode`);
  fs.writeFileSync(filePath, bytecode, { encoding: "utf8" });
  return filePath;
}

function writeNoVerifiedNote(address, status, message) {
  if (!address) return null;
  const outDir = getSourcesOutDir();
  ensureDir(outDir);
  const filePath = path.join(outDir, `${address}.txt`);
  fs.writeFileSync(
    filePath,
    `No verified source available for ${address}. Status=${status}, message=${message}\n`,
    { encoding: "utf8" }
  );
  return filePath;
}

// ====== API utilities ======

// Check honeypot status via honeypot API
async function checkHoneypot(tokenAddress, pairAddress, chainId) {
  try {
    const url = `https://api.honeypot.is/v2/IsHoneypot?address=${tokenAddress}&pair=${pairAddress}&chainID=${chainId}`;

    const response = await axios.get(url, {
      headers: {
        Accept: "application/json",
        "User-Agent": "TelegramBot/1.0",
      },
    });

    if (response.status !== 200) {
      logger.api(`Honeypot HTTP error: ${response.statusText}`);
      return null;
    }

    const data = response.data;

    const honeypotInfo = {
      isHoneypot: data.honeypotResult?.isHoneypot,
      risk: data.summary?.risk,
      riskLevel: data.summary?.riskLevel,
      buyTax: data.simulationResult?.buyTax,
      sellTax: data.simulationResult?.sellTax,
      transferTax: data.simulationResult?.transferTax,
      totalHolders: data.token.totalHolders,
    };

    return honeypotInfo;
  } catch (error) {
    logger.api(`Honeypot API error: ${error?.message || error}`);
    return null;
  }
}

// Check holder count via honeypot API
async function getTopHolders(tokenAddress, chainId) {
  try {
    const url = `https://api.honeypot.is/v1/TopHolders?address=${tokenAddress}&chainID=${chainId}`;

    const response = await axios.get(url, {
      headers: {
        Accept: "application/json",
        "User-Agent": "CleanupBot/1.0",
      },
      timeout: 10000, // 10 second timeout
    });

    if (response.status !== 200) {
      logger.holder(`HTTP error: ${response.statusText}`);
      return null;
    }

    const data = response.data;
    if (data && data.holders && Array.isArray(data.holders)) {
      // Calculate total supply from all holders' balances
      const totalSupply = Number(ethers.formatUnits(data.totalSupply, 18));

      // Process all holders with their addresses, calculated percentages, balances, and contract status
      const allHolders = data.holders.map((holder) => {
        const balance = Number(ethers.formatUnits(holder.balance || 0, 18));
        const percentage = totalSupply > 0 ? (balance / totalSupply) * 100 : 0; // Calculate percentage with 2 decimal places

        return {
          address: holder.address,
          percentage: percentage,
          balance: holder.balance || 0,
          isContract: holder.isContract || false,
        };
      });

      // Filter for contract holders first
      const contractHolders = allHolders.filter(holder => holder.isContract);
      
      let topHolders;
      if (contractHolders.length > 0) {
        // If we have contract holders, use them (up to 5)
        topHolders = contractHolders.slice(0, 5);
      } else {
        // If no contract holders, fall back to top 5 normal users
        const normalHolders = allHolders.filter(holder => !holder.isContract);
        topHolders = normalHolders.slice(0, 5);
      }

      return {
        topHolders: topHolders,
      };
    }

    return null;
  } catch (error) {
    logger.holder(`API error for ${tokenAddress}: ${error?.message || error}`);
    return null;
  }
}

module.exports = {
  retry,
  bscScanAddressUrl,
  etherscanAddressUrl,
  basescanAddressUrl,
  htmlLink,
  formatAmountForTg,
  isTokenBased,
  getTokenMetaGeneric,
  describePairGeneric,
  saveVerifiedSource,
  saveBytecode,
  writeNoVerifiedNote,
  checkHoneypot,
  getTopHolders,
};
