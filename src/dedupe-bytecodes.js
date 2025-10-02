const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { stringSimilarity } = require('string-similarity-js');

function normalizeBytecode(content) {
  if (!content) return '';
  let s = String(content).trim().toLowerCase();
  if (s.startsWith('0x')) s = s.slice(2);
  return s;
}

async function collectAllFiles(rootDir) {
  /** @type {string[]} */
  const results = [];
  async function walk(dir) {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) await walk(full);
      else if (ent.isFile()) results.push(full);
    }
  }
  await walk(rootDir);
  return results;
}

function similarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length === b.length) {
    let diff = 0;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff++;
    return 1 - diff / (a.length || 1);
  }
  return stringSimilarity(a, b);
}

async function chooseKeepOldest(a, b) {
  const [sa, sb] = await Promise.all([fsp.stat(a), fsp.stat(b)]);
  return sa.mtimeMs <= sb.mtimeMs ? { keep: a, remove: b } : { keep: b, remove: a };
}

async function main() {
  const repoRoot = path.resolve(__dirname, '..');
  const bytecodesDir = path.join(repoRoot, 'bytecodes');
  const apply = process.argv.includes('--apply');
  const threshold = 0.95;

  if (!fs.existsSync(bytecodesDir)) {
    console.error(`Bytecodes directory not found: ${bytecodesDir}`);
    process.exit(1);
  }

  const files = (await collectAllFiles(bytecodesDir)).filter((p) => !p.endsWith('/.DS_Store'));
  files.sort((a, b) => a.localeCompare(b));

  const entries = [];
  for (const f of files) {
    try {
      const raw = await fsp.readFile(f, 'utf8');
      const norm = normalizeBytecode(raw);
      if (norm) entries.push({ file: f, content: norm, length: norm.length });
    } catch (_) {}
  }

  // Group by length to reduce comparisons
  const lengthToEntries = new Map();
  for (const e of entries) {
    const list = lengthToEntries.get(e.length) || [];
    list.push(e);
    lengthToEntries.set(e.length, list);
  }

  /** @type {Map<string,string[]>} */
  const keepToRemove = new Map();

  for (const [_len, list] of lengthToEntries.entries()) {
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (!a) continue;
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j];
        if (!b) continue;
        const s = similarity(a.content, b.content);
        if (s >= threshold) {
          const { keep, remove } = await chooseKeepOldest(a.file, b.file);
          const keptList = keepToRemove.get(keep) || [];
          keptList.push(remove);
          keepToRemove.set(keep, keptList);
          // Mark removed entry as null to avoid further comparisons
          if (remove === b.file) list[j] = null;
          else list[i] = null;
        }
      }
    }
  }

  const groups = Array.from(keepToRemove.entries());
  if (groups.length === 0) {
    console.log('No near-duplicate bytecodes found (>= 0.95).');
    return;
  }

  console.log('Near-duplicate bytecode groups (threshold 0.95):');
  for (const [keep, removes] of groups) {
    console.log(`\nKeep: ${keep}`);
    for (const r of removes) console.log(` Dup: ${r}`);
  }

  if (!apply) {
    const total = groups.reduce((acc, [, arr]) => acc + arr.length, 0);
    console.log(`\nDry run complete. ${total} files would be removed. Use --apply to delete.`);
    return;
  }

  let removed = 0;
  for (const [, removes] of groups) {
    for (const r of removes) {
      try {
        await fsp.unlink(r);
        console.log(`Removed: ${r}`);
        removed++;
      } catch (e) {
        console.error(`Failed to remove ${r}:`, e?.message || e);
      }
    }
  }
  console.log(`\nDone. Removed ${removed} near-duplicate bytecode file(s).`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});


