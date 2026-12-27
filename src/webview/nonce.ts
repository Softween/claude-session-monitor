/** The nonce that lets a webview page run its own inline script and no other. */
export function nonceStr(): string {
  return (Math.random().toString(36) + Math.random().toString(36)).replace(/[^a-z0-9]/g, "").slice(0, 24);
}
