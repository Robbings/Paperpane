// Allow long answers while the agent is making progress. A broken stream must still terminate.
export function turnDeadline(parent: AbortSignal, seconds: number) {
  const timeout = new AbortController();
  const expire = () => timeout.abort(new DOMException('本机 Agent 响应超时', 'TimeoutError'));
  let timer = setTimeout(expire, Math.max(30, seconds) * 1000);
  const maximum = setTimeout(expire, 60 * 60_000);
  return {
    signal: AbortSignal.any([parent, timeout.signal]),
    progress() {
      clearTimeout(timer);
      timer = setTimeout(expire, Math.max(10, seconds) * 1000);
    },
    dispose() {
      clearTimeout(timer);
      clearTimeout(maximum);
    },
  };
}
