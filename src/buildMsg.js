"use strict";

const { htmlLink, formatAmountForTg } = require("./utils");

function buildPairMessage(
  {
    displayToken0,
    displayToken1,
    displaySym0,
    displaySym1,
    typeInfo,
    amount0,
    amount1,
    pairAddress,
    honeypotInfo,
    holderInfo,
    isV3 = false,
  },
  { dexLabel, linkForAddress, linkForHolders }
) {
  const ts = new Date().toISOString();
  const version = isV3 ? "V3 Pool" : "V2 Pair";
  const linkLabel = isV3 ? "Pool" : "Pair";

  const lines = [
    `<b>🆕 ${dexLabel} ${version}</b>`,
    ``,
    `🪙 ${htmlLink(linkForAddress(displayToken0), displaySym0)} ↔️ ${htmlLink(
      linkForAddress(displayToken1),
      displaySym1
    )}  ${typeInfo}`,
    ``,
    `💧 ${htmlLink(
      linkForAddress(displayToken0),
      displaySym0
    )}: ${formatAmountForTg(amount0)}`,
    `💧 ${htmlLink(
      linkForAddress(displayToken1),
      displaySym1
    )}: ${formatAmountForTg(amount1)}`,
  ];

  // Add honeypot information if available
  if (honeypotInfo) {
    lines.push("");
    if (honeypotInfo.risk || honeypotInfo.riskLevel !== undefined) {
      const rlNum = Number(honeypotInfo.riskLevel);
      if (!Number.isNaN(rlNum)) {
        const riskEmoji = rlNum < 34 ? "🟢" : rlNum < 67 ? "🟡" : "🔴";
        const riskText = honeypotInfo.risk
          ? String(honeypotInfo.risk).toUpperCase()
          : "";
        lines.push(
          `${riskEmoji} Risk: ${riskText}${riskText ? " " : ""}(${rlNum})`
        );
      } else if (honeypotInfo.risk) {
        lines.push(`❓ Risk: ${String(honeypotInfo.risk).toUpperCase()}`);
      }
    }
    if (
      honeypotInfo.buyTax !== undefined &&
      honeypotInfo.buyTax !== null &&
      Number(honeypotInfo.buyTax) > 0
    ) {
      lines.push(`📈 Buy Tax: ${honeypotInfo.buyTax}%`);
    }
    if (
      honeypotInfo.sellTax !== undefined &&
      honeypotInfo.sellTax !== null &&
      Number(honeypotInfo.sellTax) > 0
    ) {
      lines.push(`📉 Sell Tax: ${honeypotInfo.sellTax}%`);
    }
    if (
      honeypotInfo.transferTax !== undefined &&
      honeypotInfo.transferTax !== null &&
      Number(honeypotInfo.transferTax) > 0
    ) {
      lines.push(`🔄 Transfer Tax: ${honeypotInfo.transferTax}%`);
    }
  }

  // Add holder count information if available
  if (holderInfo) {
    lines.push("");
    lines.push(
      `${htmlLink(linkForHolders(displayToken1), "👥 Holders")}: ${
        honeypotInfo.totalHolders
      }`
    );
    if (holderInfo.topHolders && holderInfo.topHolders.length > 0) {
      const emojis = ["🥇", "🥈", "🥉", "4️⃣", "5️⃣"];
      holderInfo.topHolders.forEach((holder, index) => {
        const address =
          holder.address.slice(0, 6) + "..." + holder.address.slice(-4);
        const emoji = emojis[index] || `${index + 1}️⃣`;
        const contractIcon = holder.isContract ? "📄 " : "";
        lines.push(
          `${emoji} ${contractIcon}${htmlLink(
            linkForAddress(holder.address),
            address
          )}:   ${holder.percentage.toFixed(2)}%`
        );
      });
    }
  }

  lines.push(``);
  lines.push(
    `🔗 ${linkLabel}: ${htmlLink(linkForAddress(pairAddress), pairAddress)}`
  );
  lines.push(`⏱️ Time: <code>${ts}</code>`);

  return lines.join("\n");
}

// Legacy wrapper functions for backward compatibility
function buildV2PairMessage(params, options) {
  return buildPairMessage({ ...params, isV3: false }, options);
}

function buildV3PoolMessage(params, options) {
  return buildPairMessage({ ...params, isV3: true }, options);
}

module.exports = {
  buildV2PairMessage,
  buildV3PoolMessage,
};
