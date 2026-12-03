// The one thing the keeper and the alerts ask Hyperliquid: until when an account's approval of the
// registrar runs. 0 when there is none. Throws when Hyperliquid can't be asked; callers decide what a
// missing answer means.
export async function approvalUntil(api, user, registrar, f = fetch) {
  const res = await f(api.replace(/\/$/, "") + "/info", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "extraAgents", user }),
  });
  if (!res.ok) throw new Error(`Hyperliquid answered ${res.status}`);
  const list = await res.json();
  const a = Array.isArray(list) ? list.find((x) => String(x?.address).toLowerCase() === String(registrar).toLowerCase()) : null;
  return a ? Number(a.validUntil) || 0 : 0;
}
