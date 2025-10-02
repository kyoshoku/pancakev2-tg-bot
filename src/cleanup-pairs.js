"use strict";

require("dotenv").config();
const { ethers } = require("ethers");
const fs = require("fs");
const path = require("path");
const { readCSVData } = require("./csv");
const { getTokensForChain, ERC20_ABI } = require("./constants");

const csvFilePath = path.join(__dirname, "..", "token_pairs.csv");

// Multicall ABI
const MULTICALL_ABI = [
  "function aggregate(tuple(address target, bytes callData)[] calls) view returns (uint256 blockNumber, bytes[] returnData)",
  "function tryAggregate(bool requireSuccess, tuple(address target, bytes callData)[] calls) view returns (tuple(bool success, bytes returnData)[] returnData)",
];

// Provider helper
const { getProviderForChain } = require("./classification");


// Multicall3 addresses by chain
const MULTICALL_ADDRESSES = {
  1: "0xcA11bde05977b3631167028862bE2a173976CA11", // Ethereum Mainnet
  56: "0xcA11bde05977b3631167028862bE2a173976CA11", // BSC
  8453: "0xcA11bde05977b3631167028862bE2a173976CA11", // Base
};

function checkThreshold(baseToken, balance) {
  // Check threshold
  let threshold;
  if (
    baseToken.symbol === "USDT" ||
    baseToken.symbol === "USDC" ||
    baseToken.symbol === "BUSD" ||
    baseToken.symbol === "DAI"
  ) {
    threshold = ethers.parseUnits("100", baseToken.decimals);
  } else if (baseToken.symbol === "WBNB" || baseToken.symbol === "WETH") {
    threshold = ethers.parseUnits("0.1", baseToken.decimals);
  } else {
    return { shouldRemove: false, reason: "Unknown base token" };
  }

  const shouldRemove = balance < threshold;
  const balanceFormatted = ethers.formatUnits(balance, baseToken.decimals);

  return {
    shouldRemove,
    reason: shouldRemove
      ? `Low balance: ${balanceFormatted} ${
          baseToken.symbol
        } (threshold: ${ethers.formatUnits(threshold, baseToken.decimals)} ${
          baseToken.symbol
        })`
      : `OK: ${balanceFormatted} ${baseToken.symbol}`,
    baseToken: baseToken.symbol,
    balance: balanceFormatted,
  };
}

async function checkPairBalances(pairAddresses, chainId, baseTokenSymbol) {
  try {
    const provider = getProviderForChain(chainId);
    const TOKENS = getTokensForChain(chainId);
    const multicallAddress = MULTICALL_ADDRESSES[chainId];

    if (!multicallAddress) {
      throw new Error(`No multicall address for chain ${chainId}`);
    }

    console.log(
      `[Cleanup] Using multicall address ${multicallAddress} for chain ${chainId}`
    );

    const multicall = new ethers.Contract(
      multicallAddress,
      MULTICALL_ABI,
      provider
    );

    // Get base token address for this chain
    const baseToken = TOKENS[baseTokenSymbol];

    if (!baseToken) {
      throw new Error(
        `Base token ${baseTokenSymbol} not found for chain ${chainId}`
      );
    }

    // Prepare balance calls for each pair
    const calls = [];
    for (const pairAddress of pairAddresses) {
      const erc20 = new ethers.Contract(baseToken.address, ERC20_ABI, provider);
      calls.push({
        target: baseToken.address,
        callData: erc20.interface.encodeFunctionData("balanceOf", [
          pairAddress,
        ]),
      });
    }

    // Execute multicall with tryAggregate
    const returnData = await multicall.tryAggregate(false, calls);

    // Process results
    const results = [];
    for (let i = 0; i < pairAddresses.length; i++) {
      try {
        const balanceCall = returnData[i];

        if (!balanceCall.success) {
          results.push({
            shouldRemove: false,
            reason: "Balance call failed",
          });
          continue;
        }

        const balance = ethers.AbiCoder.defaultAbiCoder().decode(
          ["uint256"],
          balanceCall.returnData
        )[0];

        results.push(checkThreshold(baseToken, balance));
      } catch (error) {
        results.push({
          shouldRemove: false,
          reason: `Error: ${error.message}`,
        });
      }
    }

    return results;
  } catch (error) {
    console.log(`[Cleanup] Multicall failed: ${error.message}`);
    return null;
  }
}

async function cleanupLowBalancePairs() {
  console.log(`[Cleanup] Starting cleanup for all chains`);

  const rows = readCSVData();
  console.log(`[Cleanup] Found ${rows.length} total pairs in CSV`);

  const validRows = [];
  const removedRows = [];

  // Group rows by chain for better logging
  const rowsByChain = {};
  rows.forEach((row) => {
    if (row && row.chainId) {
      const chainId = String(row.chainId);
      if (!rowsByChain[chainId]) {
        rowsByChain[chainId] = [];
      }
      rowsByChain[chainId].push(row);
    } else {
      validRows.push(row); // Keep rows without chainId
    }
  });

  console.log(
    `[Cleanup] Processing chains: ${Object.keys(rowsByChain).join(", ")}`
  );

  for (const [chainId, chainRows] of Object.entries(rowsByChain)) {
    console.log(
      `[Cleanup] Processing chain ${chainId} with ${chainRows.length} pairs`
    );

    // Process in batches of 25
    const BATCH_SIZE = 50;
    for (let i = 0; i < chainRows.length; i += BATCH_SIZE) {
      const batch = chainRows.slice(i, i + BATCH_SIZE);
      console.log(
        `[Cleanup] Processing batch ${
          Math.floor(i / BATCH_SIZE) + 1
        }/${Math.ceil(chainRows.length / BATCH_SIZE)} (${batch.length} pairs)`
      );

      // Filter valid pairs
      const validPairs = batch.filter((row) => row.pair);
      const invalidRows = batch.filter((row) => !row.pair);

      if (invalidRows.length > 0) {
        console.log(
          `[Cleanup] Skipping ${invalidRows.length} rows with missing pair addresses`
        );
        invalidRows.forEach((row) => validRows.push(row));
      }

      if (validPairs.length === 0) {
        continue;
      }

      const pairAddresses = validPairs.map((row) => row.pair);
      console.log(
        `[Cleanup] Checking ${pairAddresses.length} pairs on chain ${chainId}`
      );

      // Check pair balances - group by base token first
      const pairsByBaseToken = {};
      for (let i = 0; i < validPairs.length; i++) {
        const pair = validPairs[i];
        const baseToken = pair.base;
        if (!pairsByBaseToken[baseToken]) {
          pairsByBaseToken[baseToken] = [];
        }
        pairsByBaseToken[baseToken].push({ pair, index: i });
      }

      const results = new Array(validPairs.length);
      
      // Process each base token group
      for (const [baseTokenSymbol, pairs] of Object.entries(pairsByBaseToken)) {
        const pairAddresses = pairs.map(p => p.pair.pair);
        const batchResults = await checkPairBalances(pairAddresses, parseInt(chainId), baseTokenSymbol);
        
        if (batchResults) {
          pairs.forEach(({ index }, i) => {
            results[index] = batchResults[i];
          });
        } else {
          pairs.forEach(({ index }) => {
            results[index] = { shouldRemove: false, reason: "Balance check failed" };
          });
        }
      }


      // Create batch results
      const batchResults = validPairs.map((row, index) => ({
        row: row,
        result: results[index],
        skip: false,
      }));

      // Process results
      for (const { row, result, skip } of batchResults) {
        if (skip) {
          validRows.push(row);
          continue;
        }

        if (result.shouldRemove) {
          console.log(
            `[Cleanup] REMOVING: ${row.pair} on chain ${chainId} - ${result.reason}`
          );
          removedRows.push({ ...row, reason: result.reason });
        } else {
          console.log(
            `[Cleanup] KEEPING: ${row.pair} on chain ${chainId} - ${result.reason}`
          );
          validRows.push(row);
        }
      }

      // Small delay between batches to avoid rate limiting
      if (i + BATCH_SIZE < chainRows.length) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  }

  console.log(`[Cleanup] Summary:`);
  console.log(`[Cleanup] - Total rows: ${rows.length}`);
  console.log(`[Cleanup] - Valid rows: ${validRows.length}`);
  console.log(`[Cleanup] - Removed rows: ${removedRows.length}`);

  if (validRows.length > 0) {
    const headers =
      [
        "chainId",
        "pair",
        "base",
        "address",
        "symbol",
        "classification",
        "reserve0",
        "reserve1",
        "type",
      ].join(",") + "\n";
    fs.writeFileSync(csvFilePath, headers, { encoding: "utf8" });

    for (const row of validRows) {
      const csvRow =
        [
          row.chainId,
          row.pair,
          row.base,
          row.address,
          row.symbol,
          row.classification,
          row.reserve0,
          row.reserve1,
          row.type || "",
        ].join(",") + "\n";
      fs.appendFileSync(csvFilePath, csvRow, { encoding: "utf8" });
    }
  } else {
    console.log(`[Cleanup] No pairs removed`);
  }
}

module.exports = {};

// Run the cleanup if this file is executed directly
if (require.main === module) {
  cleanupLowBalancePairs()
    .then(() => {
      console.log("[Cleanup] Cleanup completed");
      process.exit(0);
    })
    .catch((error) => {
      console.error("[Cleanup] Error:", error);
      process.exit(1);
    });
}
