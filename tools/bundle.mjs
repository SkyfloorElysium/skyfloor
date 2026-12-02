// Builds the simulator as one self-contained HTML file: the page, sim.js and the price data inlined,
// so it opens straight from disk. Usage:
//   node tools/bundle.mjs <data dir> <out.html> [--preview]
// --preview marks every result as made-up (for builds on test data).
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [dir, out, flag] = process.argv.slice(2);
if (!dir || !out) throw new Error("usage: node tools/bundle.mjs <data dir> <out.html> [--preview]");
const site = new URL("../site/", import.meta.url);
const page = readFileSync(new URL("index.html", site), "utf8");
const sim = readFileSync(new URL("sim.js", site), "utf8");
const data = {};
for (const f of readdirSync(dir)) if (f.endsWith(".json")) data[f] = JSON.parse(readFileSync(join(dir, f), "utf8"));
if (!data["manifest.json"]) throw new Error(`no manifest.json in ${dir}`);
const safe = (s) => s.replace(/<\/(script)/gi, "<\\/$1"); // keep inlined text from closing its script tag
const inline = `<script>window.SKYFLOOR_DATA=${safe(JSON.stringify(data))};${flag === "--preview" ? "window.SKYFLOOR_PREVIEW=true;" : ""}</script>\n<script>${safe(sim)}</script>`;
if (!page.includes('<script src="sim.js"></script>')) throw new Error("index.html no longer loads sim.js the expected way");
writeFileSync(out, page.replace('<script src="sim.js"></script>', () => inline));
console.log(`wrote ${out}: ${(Buffer.byteLength(readFileSync(out)) / 1024).toFixed(0)} KB, ${Object.keys(data).length} data files`);
