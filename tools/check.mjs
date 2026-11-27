import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

function collect(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = `${dir}/${e.name}`;
    if (e.isDirectory()) return collect(path);
    return e.name.endsWith('.mjs') ? [path] : [];
  });
}

const files = [
  ...collect('src'),
  ...collect('bin'),
  ...collect('tools'),
  ...collect('test'),
];
let failed = 0;
for (const file of files) {
  const r = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (r.status !== 0) { failed += 1; console.error(`语法检查失败: ${file}`); }
}
if (failed) process.exit(1);
console.log(`语法检查通过（${files.length} 个文件）`);
