// Bundles the parts of viem the app uses into site/vendor/viem.js, so the page loads no code from
// other hosts. Usage: npm install && npm run vendor
import { build } from "esbuild";

await build({
  stdin: {
    contents: `export { createPublicClient, createWalletClient, custom, http, defineChain, parseAbi, getAddress, parseUnits, formatUnits, BaseError, ContractFunctionRevertedError } from "viem";`,
    resolveDir: process.cwd(),
    loader: "js",
  },
  bundle: true,
  format: "esm",
  minify: true,
  target: "es2022",
  legalComments: "eof",
  outfile: "site/vendor/viem.js",
  banner: { js: "// viem 2.57.19 (MIT, https://github.com/wevm/viem), bundled by tools/vendor-viem.mjs" },
});
console.log("wrote site/vendor/viem.js");
