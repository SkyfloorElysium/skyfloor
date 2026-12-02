# End-to-end test of the app (site/live.html) against a local chain, twice. With the mock venue: connect a
# wallet, allow Skyfloor, fund, open a plan, see a keeper trim it after a drop, restart it, then stop and
# sell everything. With the real Elysium venue (mock lane and mock HyperCore behind it): connect, link the
# account, open, watch the order fill, a keeper trim after a drop, then stop and sell.
# Needs anvil and forge build artifacts (contracts/out), Node with the root devDependencies,
# Python Playwright and Chrome. Usage: python3 e2e/live.py [screenshot dir]
import asyncio, json, os, shutil, subprocess, sys, tempfile, time, urllib.request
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

async def mock_flow(page, cfg):
    await expect(page.locator("#net")).to_have_text("Local test chain")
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

async def elysium_flow(page, cfg):
    await expect(page.locator("#net")).to_have_text("Local Elysium test chain")
    await page.click("#connect")
    await expect(page.locator("#openCard")).to_be_visible()
    await expect(page.locator("#open")).to_be_disabled()
    await expect(page.locator("#agentNote")).to_contain_text("a small contract of your own on Elysium")
    await expect(page.locator("#agentNote")).to_contain_text("0.01 HYPE")
    await expect(page.locator("#fundNote")).to_contain_text("$1,000")
    await page.click("#linkBtn")
    await expect(page.locator("#stepAgent")).to_have_class("done", timeout=10000)
    await expect(page.locator("#open")).to_be_enabled()
    if SHOTS: await page.screenshot(path=os.path.join(SHOTS, "live-elysium-open.png"), full_page=True)

    await page.click("#open")
    await expect(page.locator("#planCard")).to_be_visible(timeout=10000)
    await expect(page.locator("#title")).to_have_text("HYPE long, never below $750")
    assert node("settle", cfg) == "settled 1"  # the opening order reaches HyperCore and its result comes back
    await expect(page.locator("#pos")).to_contain_text("50.00 at $40.00", timeout=10000)

    node("mark", cfg, "38")
    assert node("keeper", cfg) == "rebalances 1"
    assert node("settle", cfg) == "settled 2"
    await expect(page.locator("#feed")).to_contain_text("Trimming", timeout=10000)
    await expect(page.locator("#pos")).to_contain_text("31.58 at $38.00", timeout=10000)
    if SHOTS: await page.screenshot(path=os.path.join(SHOTS, "live-elysium-plan.png"), full_page=True)

    node("mark", cfg, "38")
    await page.click("#flatten")
    await expect(page.locator("#openCard")).to_be_visible(timeout=10000)
    assert node("settle", cfg) == "settled 3"  # the sell reaches HyperCore

async def scenario(kind):
    www = tempfile.mkdtemp()
    for name in ["live.html", "sim.js", "vendor"]:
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
            await page.add_init_script(SHIM % (RPC, info["user"]))
            await page.goto(f"http://localhost:{WEB}/live.html", wait_until="networkidle")
            await (mock_flow if kind == "mock" else elysium_flow)(page, cfg)
            assert not errors, errors
            await b.close()
    finally:
        web.terminate()
        anvil.terminate()
        anvil.wait()
        web.wait()
        shutil.rmtree(www, ignore_errors=True)

async def main():
    await scenario("mock")
    print("e2e, mock venue: connect, allow, fund, open, trim, restart, stop: all passed")
    await scenario("elysium")
    print("e2e, Elysium venue: connect, link, open, fill, trim, stop and sell: all passed")

asyncio.run(main())
