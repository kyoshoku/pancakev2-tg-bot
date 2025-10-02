const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

/**
 * Recursively collect all files with a given extension under a directory
 * @param {string} rootDir
 * @param {string} ext extension including dot, e.g. ".sol"
 * @returns {Promise<string[]>}
 */
async function collectFilesWithExtension(rootDir, ext) {
  /** @type {string[]} */
  const results = [];

  async function walk(currentDir) {
    const entries = await fsp.readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(ext.toLowerCase())) {
        results.push(fullPath);
      }
    }
  }

  await walk(rootDir);
  return results;
}

/**
 * Compute a stable hash of file contents excluding the first line.
 * Handles both \n and \r\n newlines by splitting on /\r?\n/.
 * @param {string} filePath
 * @returns {Promise<string>} sha256 hex digest
 */
async function computeContentHashSkipFirstLine(filePath) {
  const content = await fsp.readFile(filePath, 'utf8');
  const lines = content.split(/\r?\n/);
  const body = lines.slice(1).join('\n');
  const hash = crypto.createHash('sha256');
  hash.update(body);
  return hash.digest('hex');
}

/**
 * Decide which file to keep between two duplicates: keep the oldest by mtime.
 * @param {string} a
 * @param {string} b
 * @returns {Promise<{keep:string, remove:string}>}
 */
async function chooseKeepOldest(a, b) {
  const [statA, statB] = await Promise.all([fsp.stat(a), fsp.stat(b)]);
  if (statA.mtimeMs <= statB.mtimeMs) {
    return { keep: a, remove: b };
  }
  return { keep: b, remove: a };
}

async function main() {
  const repoRoot = path.resolve(__dirname, '..');
  const sourcesDir = path.join(repoRoot, 'sources');
  const apply = process.argv.includes('--apply');

  // Validate sources directory exists
  if (!fs.existsSync(sourcesDir)) {
    console.error(`Sources directory not found: ${sourcesDir}`);
    process.exit(1);
  }

  const files = await collectFilesWithExtension(sourcesDir, '.sol');
  // Sort for determinism
  files.sort((a, b) => a.localeCompare(b));

  /** @type {Map<string, string>} */
  const hashToKeptFile = new Map();
  /** @type {Map<string, string[]>} */
  const hashToDuplicates = new Map();

  for (const file of files) {
    try {
      const hash = await computeContentHashSkipFirstLine(file);
      if (!hashToKeptFile.has(hash)) {
        hashToKeptFile.set(hash, file);
        hashToDuplicates.set(hash, []);
        continue;
      }

      const currentKept = hashToKeptFile.get(hash);
      if (!currentKept) {
        hashToKeptFile.set(hash, file);
        hashToDuplicates.set(hash, []);
        continue;
      }

      const { keep, remove } = await chooseKeepOldest(currentKept, file);
      if (keep !== currentKept) {
        // Swap: new file is older, so keep it and move previous kept to duplicates
        hashToKeptFile.set(hash, keep);
        const list = hashToDuplicates.get(hash) || [];
        list.push(currentKept);
        hashToDuplicates.set(hash, list);
      } else {
        const list = hashToDuplicates.get(hash) || [];
        list.push(remove);
        hashToDuplicates.set(hash, list);
      }
    } catch (err) {
      console.error(`Failed processing ${file}:`, err);
    }
  }

  // Aggregate duplicates to remove
  const toRemove = Array.from(hashToDuplicates.values()).flat();

  if (toRemove.length === 0) {
    console.log('No duplicate Solidity files found (excluding first line).');
    return;
  }

  console.log('Detected duplicate groups (excluding first line differences):');
  for (const [hash, kept] of hashToKeptFile.entries()) {
    const dups = hashToDuplicates.get(hash) || [];
    if (dups.length === 0) continue;
    console.log(`\nHash: ${hash}`);
    console.log(` Keep: ${kept}`);
    for (const dup of dups) {
      console.log(`  Dup: ${dup}`);
    }
  }

  if (!apply) {
    console.log(`\nDry run complete. ${toRemove.length} files would be removed. Use --apply to delete.`);
    return;
  }

  let removedCount = 0;
  for (const filePath of toRemove) {
    try {
      await fsp.unlink(filePath);
      removedCount += 1;
      console.log(`Removed: ${filePath}`);
    } catch (err) {
      console.error(`Failed to remove ${filePath}:`, err);
    }
  }

  console.log(`\nDone. Removed ${removedCount} duplicate file(s).`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});


