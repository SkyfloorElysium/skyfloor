# End-to-end test of the app (site/live.html) against a local chain, twice. With the mock venue: connect a
# wallet, allow Skyfloor, fund, open a plan, see a keeper trim it after a drop, restart it, then stop and
# sell everything. With the real Elysium venue (mock lane and mock HyperCore behind it): connect, link the
# account, approve Skyfloor on Hyperliquid (a stand-in for its API that checks each signed approval), fix the
# market settings it flags, open, watch the order fill with Skyfloor's fee, a keeper trim after a drop, rebind
# a lapsed link, renew an expired approval, approve the fee again after it was withdrawn, then stop and sell.
# Needs anvil and forge build artifacts (contracts/out), Node with the root devDependencies,
# Python Playwright and Chrome. Usage: python3 e2e/live.py [screenshot dir]
import asyncio, json, os, re, shutil, subprocess, sys, tempfile, time, urllib.request
from urllib.parse import urlparse
from playwright.async_api import async_playwright, expect

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHOTS = sys.argv[1] if len(sys.argv) > 1 else None
PORT, WEB = 18645, 18646
RPC = f"http://127.0.0.1:{PORT}"

def node(*args):
    out = subprocess.run(["node", os.path.join(ROOT, "e2e", "chain.mjs"), *args], capture_output=True, text=True, timeout=120)
    if out.returncode != 0:
        raise RuntimeError(out.stderr)
    return out.stdout.strip()

SHIM = """
(() => {
  const RPC = "%s", USER = "%s";
  window.ethereum = {
    on() {}, removeListener() {},
    async request({ method, params }) {
      if (method === "eth_requestAccounts" || method === "eth_accounts") return [USER];
      if (method === "wallet_switchEthereumChain" || method === "wallet_addEthereumChain") return null;
      const res = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params: params || [] }) });
      const j = await res.json();
      if (j.error) { const e = new Error(j.error.message); e.code = j.error.code; e.data = j.error.data; throw e; }
      return j.result;
    },
  };
})();
"""

CORS = {"access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*"}

class FakeHyperliquid:
    """Hyperliquid's API as the app uses it. Takes an approval only if it is signed by the user, for
    Skyfloor's agent or its fee, on the testnet, the way Hyperliquid's SDK defines it."""
    def __init__(self, user, registrar, builder="0x0", cfg=None):
        self.user, self.registrar, self.builder, self.cfg = user.lower(), registrar.lower(), builder.lower(), cfg
        self.agents, self.approvals, self.fees, self.errors = [], [], [], []
        self.max_fee = 0  # what the user approved for Skyfloor's builder, in tenths of a basis point
        self.setting = {"type": "isolated", "value": 20}
        self.registrar_owner = None  # whose agent the registrar already is on Hyperliquid, if anyone's

    def expire(self):
        for a in self.agents: a["validUntil"] = int(time.time() * 1000) - 60_000

    def approve_fee(self, body):
        a = body.get("action") or {}
        problems = [k for k, ok in [
            ("chain", a.get("hyperliquidChain") == "Testnet"), ("signing chain", a.get("signatureChainId") == "0x7a69"),
            ("builder", a.get("builder") == self.builder), ("rate", a.get("maxFeeRate") in ("0.025%", "0%")),
            ("nonce", body.get("nonce") == a.get("nonce")), ("vault", body.get("vaultAddress", "missing") is None),
            ("keys", sorted(body) == ["action", "nonce", "signature", "vaultAddress"]),
        ] if not ok]
        if not problems and node("recover-approval", json.dumps(body)).lower() != self.user: problems.append("signer")
        if problems:
            self.errors.append(f"bad fee approval ({', '.join(problems)}): {body}")
            return {"status": "err", "response": "bad fee approval"}
        self.fees.append(body)
        self.max_fee = 25 if a["maxFeeRate"] == "0.025%" else 0  # "0%" withdraws it
        node("approve-builder-fee", self.cfg, self.user, self.builder, str(self.max_fee))  # HyperCore follows
        return {"status": "ok", "response": {"type": "default"}}

    def approve(self, body):
        a = body.get("action") or {}
        if a.get("type") == "approveBuilderFee": return self.approve_fee(body)
        m = re.fullmatch(r"Skyfloor valid_until (\d+)", a.get("agentName", ""))
        want = int(time.time() * 1000) + 170 * 86_400_000
        problems = [k for k, ok in [
            ("type", a.get("type") == "approveAgent"), ("chain", a.get("hyperliquidChain") == "Testnet"),
            ("signing chain", a.get("signatureChainId") == "0x7a69"), ("agent", a.get("agentAddress") == self.registrar),
            ("name", bool(m) and abs(int(m.group(1)) - want) < 600_000), ("nonce", body.get("nonce") == a.get("nonce")),
            ("vault", body.get("vaultAddress", "missing") is None), ("keys", sorted(body) == ["action", "nonce", "signature", "vaultAddress"]),
        ] if not ok]
        if not problems and node("recover-approval", json.dumps(body)).lower() != self.user: problems.append("signer")
        if problems:
            self.errors.append(f"bad approval ({', '.join(problems)}): {body}")
            return {"status": "err", "response": "bad approval"}
        self.approvals.append(body)
        self.agents = [x for x in self.agents if x["name"] != "Skyfloor"] + [{"name": "Skyfloor", "address": self.registrar, "validUntil": int(m.group(1))}]
        return {"status": "ok", "response": {"type": "default"}}

    def info(self, body):
        kind = body.get("type")
        if kind not in ("meta", "userRole") and body.get("user", "").lower() != self.user: self.errors.append(f"asked about someone else: {body}")
        if kind == "extraAgents": return self.agents
        if kind == "maxBuilderFee":
            if body.get("builder") != self.builder: self.errors.append(f"asked about another builder: {body}")
            return self.max_fee
        if kind == "activeAssetData": return {"user": body["user"], "coin": body["coin"], "leverage": self.setting, "maxTradeSzs": ["0.0", "0.0"], "availableToTrade": ["0.0", "0.0"], "markPx": "40.0"}
        if kind == "clearinghouseState": return {"marginSummary": {"accountValue": "1000.0"}, "assetPositions": []}
        if kind == "meta": return {"universe": [{"name": "BTC", "szDecimals": 5, "maxLeverage": 40}, {"name": "HYPE", "szDecimals": 2, "maxLeverage": 10}]}
        if kind == "userRole":
            if body.get("user") != self.registrar: self.errors.append(f"unexpected userRole: {body}")
            owner = self.registrar_owner or (self.user if self.agents else None)
            return {"role": "agent", "data": {"user": owner}} if owner else {"role": "missing"}
        self.errors.append(f"unexpected info request: {body}")
        return None

    async def handle(self, route):
        req = route.request
        if req.method == "OPTIONS":
            return await route.fulfill(status=204, headers=CORS)
        path, body = urlparse(req.url).path, req.post_data_json
        out = self.info(body) if path == "/info" else self.approve(body) if path == "/exchange" else None
        await route.fulfill(status=200, headers=CORS, content_type="application/json", body=json.dumps(out))

async def mock_flow(page, cfg, hl):
    await expect(page.locator("#net")).to_have_text("Demo on Local test chain")
    await page.click("#connect")
    await expect(page.locator("#openCard")).to_be_visible()
    await expect(page.locator("#open")).to_be_disabled()
    await page.click("#approve")
    await expect(page.locator("#stepAgent")).to_have_class("done")
    await page.click("#addFunds")
    await expect(page.locator("#fundNote")).to_contain_text("$1,000")
    await expect(page.locator("#open")).to_be_enabled()
    if SHOTS: await page.screenshot(path=os.path.join(SHOTS, "live-open.png"), full_page=True)

    await page.click("#open")
    await expect(page.locator("#planCard")).to_be_visible(timeout=10000)
    await expect(page.locator("#title")).to_have_text("HYPE long, never below $750")
    await expect(page.locator("#feed")).to_contain_text("Plan opened")
    await expect(page.locator("#pos")).to_contain_text("50.00 at $40.00")

    node("mark", cfg, "38")
    assert node("keeper", cfg) == "rebalances 1"
    await expect(page.locator("#feed")).to_contain_text("Trimming", timeout=10000)
    await expect(page.locator("#pos")).to_contain_text("31.58 at $38.00", timeout=10000)
    await expect(page.locator("#down")).to_contain_text("$")
    if SHOTS: await page.screenshot(path=os.path.join(SHOTS, "live-plan.png"), full_page=True)

    node("mark", cfg, "38")  # a reading from after the trim
    await page.click("#changeBtn")
    await page.click("label:has(#preset-bold)")
    await expect(page.locator("#planNote")).to_contain_text("Restarting sets the floor 35% below")
    await page.click("#open")
    await expect(page.locator("#title")).to_have_text("HYPE long, never below $585", timeout=10000)
    await expect(page.locator("#feed")).to_contain_text("Plan restarted")
    await expect(page.locator("#pos")).to_contain_text("71.05 at $38.00", timeout=10000)

    await page.click("#flatten")
    await expect(page.locator("#openCard")).to_be_visible(timeout=10000)
    await expect(page.locator("#title")).to_have_text("Open a Skyfloor plan")
    await expect(page.locator("#feed")).to_contain_text("Position sold", timeout=10000)  # how the stop's sell went

async def elysium_flow(page, cfg, hl):
    await expect(page.locator("#net")).to_have_text("Local Elysium test chain")
    await page.click("#connect")
    await expect(page.locator("#openCard")).to_be_visible()
    await expect(page.locator("#open")).to_be_disabled()
    await expect(page.locator("#agentNote")).to_contain_text("a small contract of your own on Elysium")
    await expect(page.locator("#agentNote")).to_contain_text("an approval you sign on Hyperliquid")
    await expect(page.locator("#agentNote")).to_contain_text("0.01 HYPE")
    await expect(page.locator("#fundNote")).to_contain_text("$1,000")
    await expect(page.locator("#stepFund")).to_have_class("done")
    await expect(page.locator("#planNote")).to_contain_text("a first position of $2,000 (2×), up to 3× after gains. During the beta, Skyfloor keeps any position at or under $5,000.")
    await expect(page.locator("#marketMsg")).to_contain_text("HYPE is on isolated margin", timeout=10000)
    await expect(page.locator("#marketActions a")).to_have_attribute("href", "https://app.hyperliquid.test/trade/HYPE")

    await page.click("#linkBtn")
    await expect(page.locator("#agentNote")).to_contain_text("Now approve Skyfloor on Hyperliquid", timeout=10000)
    await expect(page.locator("#stepAgent")).not_to_have_class("done")
    if SHOTS: await page.screenshot(path=os.path.join(SHOTS, "live-elysium-approve.png"), full_page=True)
    hl.registrar_owner = "0x9999999999999999999999999999999999999999"  # the agent already trades for someone else
    await page.click("#approveHL")
    await expect(page.locator("#openMsg")).to_contain_text("already trades for another Hyperliquid account", timeout=10000)
    assert not hl.approvals and not hl.fees, "nothing was signed"
    hl.registrar_owner = None
    await page.click("#approveHL")  # two signatures: the agent, then the fee
    await expect(page.locator("#agentNote")).to_contain_text("Ready. Skyfloor can place and cancel orders on your Hyperliquid account until", timeout=10000)
    await expect(page.locator("#agentNote")).to_contain_text("Skyfloor's fee is 0.025% of each trade it makes")
    await expect(page.locator("#stepAgent")).to_have_class("done")
    assert len(hl.approvals) == 1 and len(hl.fees) == 1, hl.errors
    # The fee approval withdrawn from the app (Hyperliquid has no page for it), then given again
    await page.click("#withdrawFee")
    await expect(page.locator("#openMsg")).to_contain_text("Fee approval withdrawn", timeout=10000)
    await expect(page.locator("#agentNote")).to_contain_text("Now approve Skyfloor's fee on Hyperliquid", timeout=10000)
    assert hl.max_fee == 0 and hl.fees[-1]["action"]["maxFeeRate"] == "0%", hl.errors
    await page.click("#approveHL")
    await expect(page.locator("#agentNote")).to_contain_text("Ready. Skyfloor can place", timeout=10000)
    assert len(hl.approvals) == 1 and len(hl.fees) == 3, "only the fee was signed again"
    await expect(page.locator("#open")).to_be_disabled()  # still on isolated margin

    hl.setting = {"type": "cross", "value": 3}
    await expect(page.locator("#marketMsg")).to_contain_text("Set HYPE leverage to 4× or more on Hyperliquid (it's at 3×)", timeout=10000)
    await expect(page.locator("#open")).to_be_disabled()
    await page.click("label:has(#preset-careful)")  # tops out at 2×: 3× is enough
    await expect(page.locator("#marketMsg")).to_be_hidden()
    await expect(page.locator("#open")).to_be_enabled()
    await page.click("label:has(#preset-balanced)")
    await expect(page.locator("#open")).to_be_disabled()
    hl.setting = {"type": "cross", "value": 10}
    await expect(page.locator("#marketMsg")).to_be_hidden(timeout=10000)
    await expect(page.locator("#open")).to_be_enabled()
    if SHOTS: await page.screenshot(path=os.path.join(SHOTS, "live-elysium-open.png"), full_page=True)

    await page.click("#open")
    await expect(page.locator("#planCard")).to_be_visible(timeout=10000)
    await expect(page.locator("#title")).to_have_text("HYPE long, never below $750")
    assert node("settle", cfg) == "settled 1"  # the opening order reaches HyperCore and its result comes back
    href = await page.get_attribute("#alertsLink", "href")
    assert href.lower() == "https://t.me/skyflooralertsbot?start=" + hl.user, href
    await expect(page.locator("#pos")).to_contain_text("50.00 at $40.00", timeout=10000)

    node("mark", cfg, "38")
    assert node("keeper", cfg) == "rebalances 1"
    assert node("settle", cfg) == "settled 2"
    await expect(page.locator("#feed")).to_contain_text("Trimming", timeout=10000)
    await expect(page.locator("#pos")).to_contain_text("31.48 at $38.00", timeout=10000)  # 8 x the cushion, less the $0.50 fee
    if SHOTS: await page.screenshot(path=os.path.join(SHOTS, "live-elysium-plan.png"), full_page=True)

    # What would stop Skyfloor trading, flagged on the plan: a lapsed binding, then an expired approval
    await expect(page.locator("#permMsg")).to_be_hidden()
    node("unbind", cfg)
    await expect(page.locator("#permMsg")).to_contain_text("isn't bound to your Hyperliquid account", timeout=10000)
    await page.click("#planRebind")
    await expect(page.locator("#permMsg")).to_be_hidden(timeout=10000)
    hl.expire()
    await expect(page.locator("#permMsg")).to_contain_text("Skyfloor's approval on Hyperliquid ended on", timeout=20000)
    if SHOTS: await page.screenshot(path=os.path.join(SHOTS, "live-elysium-renew.png"), full_page=True)
    await page.click("#planApprove")
    await expect(page.locator("#permMsg")).to_be_hidden(timeout=10000)
    assert len(hl.approvals) == 2 and len(hl.fees) == 3, hl.errors
    hl.max_fee = 0  # the fee approval withdrawn on Hyperliquid
    await expect(page.locator("#permMsg")).to_contain_text("Skyfloor's fee isn't approved on your Hyperliquid account anymore", timeout=20000)
    await page.click("#planApprove")
    await expect(page.locator("#permMsg")).to_be_hidden(timeout=10000)
    assert len(hl.approvals) == 2 and len(hl.fees) == 4, "only the fee is signed again"

    node("mark", cfg, "38")
    await page.click("#flatten")
    await expect(page.locator("#openCard")).to_be_visible(timeout=10000)
    await expect(page.locator("#feed")).to_contain_text("a sell for the whole position is on its way", timeout=10000)
    assert node("settle", cfg) == "settled 3"  # the sell reaches HyperCore
    await expect(page.locator("#feed")).to_contain_text("Position sold", timeout=10000)

async def scenario(kind):
    www = tempfile.mkdtemp()
    for name in ["index.html", "data", "live.html", "live.js", "sim.js", "hyperliquid.js", "vendor"]:
        os.symlink(os.path.join(ROOT, "site", name), os.path.join(www, name))
    anvil = subprocess.Popen(["anvil", "--port", str(PORT), "--silent"])
    web = subprocess.Popen([sys.executable, "-m", "http.server", str(WEB)], cwd=www, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        time.sleep(1)
        cfg = os.path.join(www, "deployments.json")
        info = json.loads(node("setup" if kind == "mock" else "setup-elysium", RPC, cfg))
        async with async_playwright() as p:
            b = await p.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-sandbox"])
            page = await b.new_page(viewport={"width": 1280, "height": 900})
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
            await page.route("https://fonts.googleapis.com/**", lambda r: r.fulfill(status=200, content_type="text/css", body=""))
            hl = FakeHyperliquid(info["user"], info.get("registrar", "0x0"), info.get("builder", "0x0"), cfg)
            await page.route("https://api.hyperliquid.test/**", hl.handle)
            await page.add_init_script(SHIM % (RPC, info["user"]))
            await page.goto(f"http://localhost:{WEB}/live.html", wait_until="networkidle")
            await (mock_flow if kind == "mock" else elysium_flow)(page, cfg, hl)
            assert not errors, errors
            assert not hl.errors, hl.errors
            # The page's Content Security Policy: a script injected into it doesn't run
            ran = await page.evaluate("""() => new Promise((done) => {
                window.injected = false;
                const s = document.createElement("script");
                s.textContent = "window.injected = true";
                document.body.appendChild(s);
                setTimeout(() => done(window.injected), 300);
            })""")
            assert ran is False, "an injected inline script ran"
            assert errors and all("Content Security Policy" in e for e in errors), errors
            if kind == "mock":
                # The home page points to the demo once deployments.json lists one
                home = await b.new_page()
                await home.route("https://fonts.googleapis.com/**", lambda r: r.fulfill(status=200, content_type="text/css", body=""))
                await home.goto(f"http://localhost:{WEB}/index.html")
                await expect(home.locator("#demoLink")).to_be_visible()
                assert await home.locator("#demoLink").get_attribute("href") == "live.html#local"
                await expect(home.locator(".soon")).to_contain_text("its demo is")
            await b.close()
    finally:
        web.terminate()
        anvil.terminate()
        anvil.wait()
        web.wait()
        shutil.rmtree(www, ignore_errors=True)

async def main():
    await scenario("mock")
    print("e2e, demo venue (test money): connect, allow, fund, open, trim, restart, stop: all passed")
    await scenario("elysium")
    print("e2e, Elysium venue: connect, link, approve on Hyperliquid, fix settings, open, fill, trim, rebind, renew, stop and sell: all passed")

asyncio.run(main())
