#!/usr/bin/env node
// 命令行：
//   replay  <fixture文件或http地址> [--out report.json] [--config edgeBps=150,...]
//   query   <fixture> <quote|fill|contract|pnl> [id]
//   desk    <fixture> <enable|disable|pin|latest> <参数...>
// 所有输出均区分 valuation（估值）与 fills（真实成交）。
import { readFile, writeFile } from 'node:fs/promises';
import { replay, bigintSafe } from '../src/replay.mjs';
import { fetchSession } from '../src/feed-client.mjs';
import { QuotingService } from '../src/service.mjs';
import { ms } from '../src/time.mjs';

function parseConfigArgs(args) {
  const out = {};
  for (const a of args) {
    const m = a.match(/^--config\.(.+?)=(.*)$/);
    if (!m) continue;
    const [, key, raw] = m;
    out[key] = raw.includes('.') || raw.includes('e') ? Number(raw) : Number.isNaN(Number(raw)) ? raw : Number(raw);
  }
  return out;
}

async function load(target) {
  if (/^https?:\/\//.test(target)) return fetchSession(target);
  return JSON.parse(await readFile(target, 'utf8'));
}

const [, , cmd, target, ...rest] = process.argv;
const outIdx = rest.indexOf('--out');
const outFile = outIdx >= 0 ? rest[outIdx + 1] : null;
const config = parseConfigArgs(rest);

function print(obj) {
  const text = JSON.stringify(obj, bigintSafe(), 2);
  if (outFile) return writeFile(outFile, text + '\n');
  process.stdout.write(text + '\n');
}

if (!cmd || !target) {
  process.stderr.write('用法: desk-cli.mjs <replay|query|desk> <fixture|url> [参数]\n');
  process.exit(1);
}

const session = await load(target);

if (cmd === 'replay') {
  const { report } = replay(session, config);
  await print(report);
} else if (cmd === 'query') {
  const [kind, id] = rest.filter((a) => !a.startsWith('--') && !a.includes('='));
  const { service } = replay(session, config);
  if (kind === 'quote') await print(service.queryQuote(id));
  else if (kind === 'fill') await print(service.queryFill(id));
  else if (kind === 'contract') await print(service.queryContract(id));
  else if (kind === 'pnl') await print(service.pnlSnapshot());
  else if (kind === 'book') await print(service.exchange.liveQuotes(service.lastCycle?.at ?? 0, service.config.quoteTtlMs));
  else throw new Error('未知查询: ' + kind);
} else if (cmd === 'desk') {
  const [action, ...args] = rest.filter((a) => !a.startsWith('--') && !a.includes('='));
  const svc = new QuotingService(session.entities, config);
  for (const e of session.events) if (e.type === 'spot' || e.type === 'vol_surface') svc.ingest(e);
  let result;
  if (action === 'enable') result = { enabled: svc.enableContract(args[0]) };
  else if (action === 'disable') result = { enabled: svc.disableContract(args[0]) };
  else if (action === 'pin') result = svc.switchVersion(Number(args[0]));
  else if (action === 'latest') result = svc.setLatestPolicy();
  else throw new Error('未知做市操作: ' + action);
  await print(result);
} else {
  throw new Error('未知命令: ' + cmd);
}
