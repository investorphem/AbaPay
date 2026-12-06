// Every request the SDK sends names it, so AbaPay can tell a payment came through abapay-sdk (and,
// with `client`, through which agent): `User-Agent: my-agent/1.0 abapay-sdk/0.5.2`. AbaPay records
// the User-Agent of every agent payment. Node.js sends it; browsers don't allow setting it.

export const SDK_VERSION = "0.5.2";

/** The User-Agent for one request: the caller's own `client` name first, then the SDK's. */
export function userAgent(client?: string): string {
  const own = typeof client === "string" ? client.trim().replace(/[\r\n]/g, "").slice(0, 80) : "";
  return [own, `abapay-sdk/${SDK_VERSION}`].filter(Boolean).join(" ");
}
