"use strict";

const fs = require("fs");
const path = require("path");
const { csv: logger } = require("./logger");

const csvFilePath = path.join(__dirname, "..", "token_pairs.csv");

function initializeCSV() {
  if (!fs.existsSync(csvFilePath)) {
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
    logger.info("Initialized CSV file:", csvFilePath);
  }
}

function readCSVData() {
  try {
    if (!fs.existsSync(csvFilePath)) {
      return [];
    }
    const content = fs.readFileSync(csvFilePath, "utf8");
    const lines = content.trim().split("\n");
    if (lines.length <= 1) return [];
    const data = [];
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const fields = line.match(/("(?:[^"]|"")*"|[^,]+)/g) || [];
      if (fields.length >= 7) {
        data.push({
          chainId: fields[0].replace(/"/g, ""),
          pair: fields[1].replace(/"/g, ""),
          base: fields[2].replace(/"/g, ""),
          address: fields[3].replace(/"/g, ""),
          symbol: fields[4].replace(/"/g, ""),
          classification: fields[5].replace(/"/g, ""),
          reserve0: fields[6] ? fields[6].replace(/"/g, "") : "",
          reserve1: fields[7] ? fields[7].replace(/"/g, "") : "",
          type: fields[8] ? fields[8].replace(/"/g, "") : "",
        });
      }
    }
    return data;
  } catch (error) {
    console.error("[CSV] Error reading CSV:", error.message);
    return [];
  }
}

function writeCSVData(data) {
  try {
    const headers = [
      "chainId",
      "pair",
      "base",
      "address",
      "symbol",
      "classification",
      "reserve0",
      "reserve1",
      "type",
    ];
    const writeStream = fs.createWriteStream(csvFilePath, {
      encoding: "utf8",
    });
    writeStream.write(headers.join(",") + "\n");
    const chunkSize = 1000;
    for (let i = 0; i < data.length; i += chunkSize) {
      const chunk = data.slice(i, i + chunkSize);
      const csvRows = chunk.map((row) =>
        [
          `"${row.chainId}"`,
          `"${row.pair}"`,
          `"${row.base}"`,
          `"${row.address}"`,
          `"${row.symbol}"`,
          `"${row.classification}"`,
          `"${row.reserve0}"`,
          `"${row.reserve1}"`,
          `"${row.type}"`,
        ].join(",")
      );
      writeStream.write(csvRows.join("\n") + "\n");
    }
    writeStream.end();
  } catch (error) {
    logger.error("[CSV] Error writing file:", error.message);
  }
}

function upsertCSVRow(row) {
  try {
    const data = readCSVData();
    const keyChain = String(row.chainId);
    const keyPair = String(row.pair_address);
    let found = false;
    for (let i = 0; i < data.length; i++) {
      const r = data[i];
      if (String(r.chainId) === keyChain && String(r.pair) === keyPair) {
        data[i] = {
          chainId: keyChain,
          pair: keyPair,
          base: String(row.base_token_symbol || r.base || ""),
          address: String(row.other_token_address || r.address || ""),
          symbol: String(row.other_token_symbol || r.symbol || ""),
          classification: String(row.classification || r.classification || ""),
          reserve0: String(row.reserve0 ?? r.reserve0 ?? ""),
          reserve1: String(row.reserve1 ?? r.reserve1 ?? ""),
          type: String(row.type ?? r.type ?? ""),
        };
        found = true;
        break;
      }
    }
    if (!found) {
      data.push({
        chainId: keyChain,
        pair: keyPair,
        base: String(row.base_token_symbol || ""),
        address: String(row.other_token_address || ""),
        symbol: String(row.other_token_symbol || ""),
        classification: String(row.classification || ""),
        reserve0: String(row.reserve0 || ""),
        reserve1: String(row.reserve1 || ""),
        type: String(row.type || ""),
      });
    }
    writeCSVData(data);
  } catch (error) {
    logger.error("[CSV] Error upserting CSV row:", error.message);
  }
}

function appendToCSV(data) {
  const csvRow =
    [
      data.chainId,
      data.pair_address,
      data.base_token_symbol,
      data.other_token_address,
      data.other_token_symbol,
      data.classification || "",
      data.reserve0 || "",
      data.reserve1 || "",
      data.type || "",
    ]
      .map((field) => `"${String(field).replace(/"/g, '""')}"`)
      .join(",") + "\n";
  fs.appendFileSync(csvFilePath, csvRow, { encoding: "utf8" });
}

function getCsvTokenAddressForPair(pairAddress) {
  try {
    const data = readCSVData();
    const row = data.find((r) => String(r.pair) === String(pairAddress));
    return row ? row.address : null;
  } catch (error) {
    logger.error("[CSV] Error getting token address for pair:", error.message);
    return null;
  }
}

function getCsvTokenSymbolForPair(pairAddress) {
  try {
    const data = readCSVData();
    const row = data.find((r) => String(r.pair) === String(pairAddress));
    return row ? row.symbol : null;
  } catch (error) {
    logger.error("[CSV] Error getting token symbol for pair:", error.message);
    return null;
  }
}

module.exports = {
  initializeCSV,
  readCSVData,
  writeCSVData,
  appendToCSV,
  upsertCSVRow,
  getCsvTokenAddressForPair,
  getCsvTokenSymbolForPair,
};
