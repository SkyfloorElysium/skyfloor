// What the keeper and the alerts ask Hyperliquid: until when an account's approval of the registrar runs,
// and how much of Skyfloor's fee it approved. Both throw when Hyperliquid can't be asked; callers decide
// what a missing answer means.
async function info(api, body, f) {
  const res = await f(api.replace(/\/$/, "") + "/info", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Hyperliquid answered ${res.status}`);
  return res.json();
}

// Until when the registrar may trade for the account; 0 when it may not.
export async function approvalUntil(api, user, registrar, f = fetch) {
  const list = await info(api, { type: "extraAgents", user }, f);
  const a = Array.isArray(list) ? list.find((x) => String(x?.address).toLowerCase() === String(registrar).toLowerCase()) : null;
  return a ? Number(a.validUntil) || 0 : 0;
}

// The most `builder` may charge the account, in tenths of a basis point of each fill; 0 when nothing is
// approved. Hyperliquid refuses orders that carry a higher builder fee.
export async function builderFeeOf(api, user, builder, f = fetch) {
  const n = Number(await info(api, { type: "maxBuilderFee", user: String(user).toLowerCase(), builder: String(builder).toLowerCase() }, f));
  return Number.isFinite(n) ? n : 0;
}
