// 只连接合成行情资料服务（只读 HTTP）与本地模拟交易所；不连接真实交易账号。
export async function fetchSession(url) {
  const u = new URL(url);
  const res = await fetch(u, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`资料服务返回 ${res.status}: ${u.href}`);
  return res.json();
}

// 工具：把研究员参数发布为合成事件（本地，不发往外部）
export function makeSurfaceEvent({ version, nodes, ratesBps, published, observedAt, seq = 0 }) {
  return {
    id: `local-surface-${version}-${Date.parse(published)}`,
    sequence: seq,
    observedAt,
    type: 'vol_surface',
    payload: { version, nodes, ratesBps, published },
  };
}
