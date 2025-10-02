"use strict";

require("dotenv").config();
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { fetchAndSaveTokenSourceGeneric } = require("./classification");

function printUsageAndExit() {
  console.log(
    [
      "Usage:",
      "  node src/save-sources.js --chain <bsc|eth> --file <addresses.txt>",
      "  node src/save-sources.js --chain <bsc|eth> 0xAddr1 0xAddr2 ...",
    ].join("\n")
  );
  process.exit(1);
}

function parseArgs(argv) {
  const args = { chain: null, file: null, addrs: [] };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--chain") {
      args.chain = argv[++i];
    } else if (a === "--file") {
      args.file = argv[++i];
    } else if (a === "--help" || a === "-h") {
      printUsageAndExit();
    } else if (a && a.startsWith("0x")) {
      args.addrs.push(a);
    }
  }
  return args;
}

async function main() {
  const { chain, file, addrs } = parseArgs(process.argv);
  if (!chain || (addrs.length === 0 && !file)) {
    printUsageAndExit();
  }

  let chainId, apiKey;
  if (chain.toLowerCase() === "bsc") {
    chainId = 56;
  } else if (chain.toLowerCase() === "eth") {
    chainId = 1;
  } else if (chain.toLowerCase() === "base") {
    chainId = 8453;
  } else {
    console.log("Unknown chain:", chain);
    printUsageAndExit();
  }

  apiKey = process.env.ETHERSCAN_API_KEY;

  let addresses = [...addrs];
  if (file) {
    try {
      const content = fs.readFileSync(path.resolve(file), "utf8");
      const lines = content
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && l.startsWith("0x"));
      addresses.push(...lines);
    } catch (e) {
      console.log("Failed to read file:", file, e?.message || e);
      process.exit(1);
    }
  }
  // De-duplicate and normalize
  const normalized = [];
  const seen = new Set();
  for (const a of addresses) {
    try {
      const n = ethers.getAddress(a);
      if (!seen.has(n)) {
        seen.add(n);
        normalized.push(n);
      }
    } catch (_) {}
  }
  if (normalized.length === 0) {
    console.log("No valid addresses provided.");
    process.exit(0);
  }

  console.log(
    `[sources] Fetching ${normalized.length} addresses on chain ${chainId}...`
  );
  const contractTypes = new Map();
  let ok = 0;
  for (const addr of normalized) {
    try {
      const type = await fetchAndSaveTokenSourceGeneric(
        addr,
        chainId,
        apiKey,
        contractTypes
      );
      console.log(`[sources] ${addr} -> ${type || "unknown"}`);
      ok++;
    } catch (e) {
      console.log(`[sources] ${addr} failed:`, e?.message || e);
    }
  }
  console.log(`[sources] Completed. Success: ${ok}/${normalized.length}`);
}

main().catch((e) => {
  console.error("Fatal:", e?.message || e);
  process.exit(1);
});
