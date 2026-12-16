// Syntax-check every JavaScript file (no dependencies needed). Run: npm run lint
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const files = ['src', 'public', 'scripts', 'test'].flatMap((d) => fs.readdirSync(path.join(root, d))
  .filter((f) => f.endsWith('.js')).map((f) => path.join(d, f)));
let failed = 0;
for (const f of files) {
  try { execFileSync(process.execPath, ['--check', path.join(root, f)], { stdio: 'pipe' }); } catch (err) {
    failed += 1;
    console.error(`✗ ${f}\n${err.stderr}`);
  }
}
console.log(failed ? `${failed} of ${files.length} files have syntax errors` : `✓ ${files.length} files OK`);
process.exit(failed ? 1 : 0);
