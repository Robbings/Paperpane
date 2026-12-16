export const antigravity = {
  protocol: 'antigravity-acp',
  name: 'Antigravity',
  host: 'com.paperpane.agy_acp',
  http: 'http://127.0.0.1:4318',
} as const;

export const agents = [antigravity] as const;
export const agentFor = (protocol?: string) => agents.find((agent) => agent.protocol === protocol);
export const nativeUrl = 'native://' + antigravity.host;
export const isNativeAcpUrl = (raw: string) => raw.trim().toLowerCase().startsWith('native://');

export function parseNativeAcpHost(raw: string) {
  const url = raw.trim().toLowerCase().replace(/\/$/, '');
  const agent = agents.find((item) => url === 'native://' + item.host);
  if (!agent) throw new Error('未注册的本机 Agent 地址。');
  return agent.host;
}

export const ACP_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
export function assertLocalAcpUrl(rawBaseUrl: string): string {
  if (isNativeAcpUrl(rawBaseUrl)) {
    return `native://${parseNativeAcpHost(rawBaseUrl)}`;
  }
  const url = new URL(rawBaseUrl.trim());
  if (url.username || url.password || url.search || url.hash || !['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Antigravity (ACP) 桥接地址应为 native:// 或本机 HTTP 地址。');
  }
  if (!ACP_LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error('Antigravity (ACP) 仅支持原生直连（native://）或本机回环地址（127.0.0.1 / localhost）。');
  }
  return url.href.replace(/\/$/, '').replace(/\/acp(?:\/(?:turn|models|cancel|health))?$/, '');
}
