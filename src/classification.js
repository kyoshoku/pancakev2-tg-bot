"use strict";

const { ethers } = require("ethers");
const fs = require("fs");
const path = require("path");
const axios = require("axios");

const {
  saveVerifiedSource,
  saveBytecode,
  writeNoVerifiedNote,
} = require("./utils");
const { default: stringSimilarity } = require("string-similarity-js");

function loadKnownContractTypePatterns() {
  const dir = path.join(__dirname, "..", "bytecodes");
  const patterns = [];

  function scanDirectory(currentDir, relativePath = "") {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const ent of entries) {
      const fullPath = path.join(currentDir, ent.name);
      if (ent.isDirectory()) {
        scanDirectory(fullPath, path.join(relativePath, ent.name));
      } else if (ent.isFile()) {
        if (ent.name.includes(".")) continue;
        try {
          const content = fs.readFileSync(fullPath, "utf8").trim();
          if (!content) continue;
          const typeName = relativePath
            ? `${relativePath}/${ent.name}`
            : ent.name;
          patterns.push({ typeName, pattern: content.toLowerCase() });
        } catch (_) {}
      }
    }
  }

  scanDirectory(dir);
  return patterns;
}

function formatClassificationWithSubLabel(typeName) {
  if (!typeName || typeof typeName !== "string") return typeName;
  if (typeName.includes("/")) {
    const parts = typeName.split("/");
    const mainType = parts[0];
    const subLabel = parts[1];
    return `${mainType} (${subLabel})`;
  }
  return typeName;
}

function calculateSimilarity(str1, str2) {
  if (!str1 || !str2) return 0;
  if (str1 === str2) return 1;
  if (str1.length === str2.length) {
    let diff = 0;
    for (let i = 0; i < str1.length; i++) {
      if (str1[i] !== str2[i]) diff++;
    }
    const len = str1.length || 1;
    return 1 - diff / len;
  }

  return stringSimilarity(str1, str2);
}

function isProxyClassification(label) {
  if (!label) return false;
  const normalized = String(label).toLowerCase();
  return (
    normalized === "proxy" ||
    normalized.startsWith("proxy ") ||
    normalized.startsWith("proxy(") ||
    normalized.startsWith("proxy (")
  );
}

function extractImplementationFromMinimalProxyBytecode(bytecode) {
  if (!bytecode) return null;
  const norm = String(bytecode).toLowerCase();
  const match = norm.match(/363d3d373d3d3d363d73([0-9a-f]{40})5af4/);
  if (match && match[1]) {
    try {
      return ethers.getAddress("0x" + match[1]);
    } catch (_) {
      return null;
    }
  }
  return null;
}

function getRpcUrlForChain(chainId) {
  if (String(chainId) === "56") return process.env.BSC_HTTP_URL;
  if (String(chainId) === "1") return process.env.ETH_HTTP_URL;
  if (String(chainId) === "8453") return process.env.BASE_HTTP_URL;

  return null;
}

function getProviderForChain(chainId) {
  const url = getRpcUrlForChain(chainId);
  if (!url) return null;
  try {
    return new ethers.JsonRpcProvider(url);
  } catch (_) {
    return null;
  }
}

async function ethGetCodeViaRpc(chainId, address) {
  try {
    const provider = getProviderForChain(chainId);
    if (!provider) return null;
    const code = await provider.getCode(address).catch(async () => {
      try {
        return await provider.send("eth_getCode", [address, "latest"]);
      } catch (_) {
        return null;
      }
    });
    if (typeof code === "string" && code.startsWith("0x")) return code;
  } catch (_) {}
  return null;
}

async function ethGetStorageAtViaRpc(chainId, address, slotHex) {
  try {
    const provider = getProviderForChain(chainId);
    if (!provider) return null;
    const val = await provider.send("eth_getStorageAt", [
      address,
      slotHex,
      "latest",
    ]);
    if (typeof val === "string") return val;
  } catch (_) {}
  return null;
}

async function resolveProxyImplementationAddressGeneric(
  chainId,
  proxyAddress,
  bytecode,
  apiKey
) {
  const fromBytecode = extractImplementationFromMinimalProxyBytecode(bytecode);
  if (fromBytecode) return fromBytecode;

  const EIP1967_IMPL_SLOT =
    "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
  const storageVal = await ethGetStorageAtViaRpc(
    chainId,
    proxyAddress,
    EIP1967_IMPL_SLOT
  );
  if (storageVal && storageVal !== "0x" && storageVal.length >= 66) {
    const addrHex = "0x" + storageVal.slice(-40);
    try {
      const implAddr = ethers.getAddress(addrHex);
      if (implAddr !== ethers.ZeroAddress) return implAddr;
    } catch (_) {}
  }
  return null;
}

function classifyContractTypeFromBytecode(
  bytecode,
  contractAddress = null,
  contractTypes = null
) {
  if (!bytecode) return contractAddress || null;
  const normalized = String(bytecode).trim().toLowerCase();
  if (!normalized || normalized === "0x") return contractAddress || null;

  if (contractAddress && contractTypes && contractTypes.has(contractAddress)) {
    return contractTypes.get(contractAddress);
  }

  const patterns = loadKnownContractTypePatterns();
  for (const { typeName, pattern } of patterns) {
    if (!pattern) continue;
    if (normalized.includes(pattern)) {
      const formattedTypeName = formatClassificationWithSubLabel(typeName);
      if (contractAddress && contractTypes) {
        contractTypes.set(contractAddress, formattedTypeName);
      }
      return formattedTypeName;
    }
  }

  let bestMatch = null;
  let bestSimilarity = 0;
  const SIMILARITY_THRESHOLD = 0.9;
  for (const { typeName, pattern } of patterns) {
    if (!pattern) continue;
    const lengthDiff = Math.abs(normalized.length - pattern.length);
    const maxLength = Math.max(normalized.length, pattern.length);
    const lengthSimilarity = 1 - lengthDiff / maxLength;
    if (lengthSimilarity >= 0.9) {
      const similarity = calculateSimilarity(normalized, pattern);
      if (similarity >= SIMILARITY_THRESHOLD && similarity > bestSimilarity) {
        bestMatch = typeName;
        bestSimilarity = similarity;
      }
    }
  }

  if (bestMatch) {
    const formattedBestMatch = formatClassificationWithSubLabel(bestMatch);
    const similarityPercent = (bestSimilarity * 100).toFixed(1);
    const label =
      bestSimilarity < 1.0
        ? `${formattedBestMatch} (${similarityPercent}%)`
        : formattedBestMatch;
    if (contractAddress && contractTypes) {
      contractTypes.set(contractAddress, label);
    }
    return label;
  }

  // Persist raw bytecode for future pattern creation
  try {
    fs.writeFileSync(
      path.join(__dirname, "..", "bytecodes", `${contractAddress}`),
      bytecode,
      { encoding: "utf8" }
    );
  } catch (_) {}

  const result = contractAddress || null;
  if (contractAddress && result && contractTypes) {
    contractTypes.set(contractAddress, result);
  }
  return result;
}

async function fetchAndPersistSourceGeneric(
  chainId,
  address,
  apiKey,
  options = {}
) {
  const logPrefix = options.logPrefix || "[source]";
  const bytecode = options.bytecode || null;
  const url = `https://api.etherscan.io/v2/api?chainid=${chainId}&module=contract&action=getsourcecode&address=${address}&apikey=${apiKey}`;

  // Check for API rate limit error and retry with delay
  const isApiRateLimitError = (data) => {
    if (!data) return false;
    const msg = String(data.message || data.result || "").toLowerCase();
    return (
      msg.includes("free api access is temporarily unavailable") ||
      msg.includes("unusually high network activity") ||
      msg.includes("upgrading to a paid plan")
    );
  };

  const maxRetries = 3;
  const baseDelay = 5000; // 5 seconds base delay

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const { data } = await axios.get(url, { timeout: 15000 });

      if (!data || !Array.isArray(data.result) || data.result.length === 0) {
        const saved = saveBytecode(address, bytecode);
        return { isVerified: false, savedPath: saved || null };
      }

      // Check for API rate limit error before processing status
      if (String(data.status) !== "1" && isApiRateLimitError(data)) {
        if (attempt < maxRetries) {
          const delay = baseDelay * Math.pow(2, attempt); // Exponential backoff
          console.log(
            `${logPrefix} API rate limited, retrying in ${
              delay / 1000
            }s (attempt ${attempt + 1}/${maxRetries + 1})`
          );
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        } else {
          console.log(`${logPrefix} API rate limited, max retries exceeded`);
          const saved = saveBytecode(address, bytecode);
          return { isVerified: false, savedPath: saved || null };
        }
      }

      if (String(data.status) !== "1") {
        const note = writeNoVerifiedNote(address, data.status, data.message);
        const saved = saveBytecode(address, bytecode);
        return { isVerified: false, savedPath: saved || note || null };
      }
      const entry = data.result[0];
      const contractName = entry.ContractName || address.slice(0, 10);
      const source = entry.SourceCode || "";
      const saved = saveVerifiedSource(address, contractName, source);
      return { isVerified: true, savedPath: saved || null };
    } catch (e) {
      if (attempt < maxRetries) {
        const delay = baseDelay * Math.pow(2, attempt);
        console.log(
          `${logPrefix} Request failed, retrying in ${delay / 1000}s (attempt ${
            attempt + 1
          }/${maxRetries + 1}):`,
          e?.message || e
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }
      const saved = saveBytecode(address, bytecode);
      return { isVerified: false, savedPath: saved || null };
    }
  }
}

async function fetchAndSaveTokenSourceGeneric(
  tokenAddress,
  chainId,
  apiKey,
  contractTypes,
  options
) {
  return new Promise(async (resolve) => {
    let addr = ethers.getAddress(tokenAddress);

    let contractType = null;
    let bytecode = null;
    try {
      const result = await ethGetCodeViaRpc(chainId, addr);
      bytecode = result;
      contractType = classifyContractTypeFromBytecode(
        result,
        addr,
        contractTypes
      );
      if (contractType) {
        contractTypes.set(addr, contractType);
      }
    } catch (_) {}

    let finalType = contractType;
    if (
      bytecode &&
      (isProxyClassification(contractType) ||
        extractImplementationFromMinimalProxyBytecode(bytecode))
    ) {
      try {
        const impl = await resolveProxyImplementationAddressGeneric(
          chainId,
          addr,
          bytecode,
          apiKey
        );
        if (impl) {
          let implBytecode = null;
          try {
            const iraw = await ethGetCodeViaRpc(chainId, impl);
            implBytecode =
              typeof iraw === "string" && iraw.startsWith("0x") ? iraw : null;
          } catch (_) {}
          if (implBytecode) {
            const implType = classifyContractTypeFromBytecode(
              implBytecode,
              impl,
              contractTypes
            );
            if (implType) {
              finalType = `Proxy (${implType})`;
              contractTypes.set(addr, finalType);
            }
            try {
              await fetchAndPersistSourceGeneric(chainId, impl, apiKey, {
                logPrefix: "[proxy]",
                bytecode: implBytecode,
              });
            } catch (_) {}
          }
        }
      } catch (e) {}
    }

    const forcePersist = options && options.forcePersist === true;
    const skipOnKnown = options && options.skipSourceOnKnownType === true;
    const isProxy = isProxyClassification(contractType);

    const shouldPersist =
      !contractType || forcePersist || (isProxy && bytecode);
    const shouldSkip = skipOnKnown && contractType && !isProxy;

    if (shouldPersist && !shouldSkip) {
      await fetchAndPersistSourceGeneric(chainId, addr, apiKey, {
        logPrefix: "[source]",
        bytecode,
      });
    }

    if (shouldSkip) {
      resolve(null);
      return;
    }

    resolve(finalType);
  });
}

module.exports = {
  // classification helpers
  loadKnownContractTypePatterns,
  formatClassificationWithSubLabel,
  calculateSimilarity,
  isProxyClassification,
  extractImplementationFromMinimalProxyBytecode,
  ethGetStorageAtViaRpc,
  resolveProxyImplementationAddressGeneric,
  classifyContractTypeFromBytecode,
  fetchAndPersistSourceGeneric,
  fetchAndSaveTokenSourceGeneric,
  getProviderForChain,
};
