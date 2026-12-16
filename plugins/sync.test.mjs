import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// Each integration folder ships its own copy of the helper so it can be installed on its own.
// The canonical copy is the Binance one; the others must match it byte for byte.
const CANONICAL = "binance-agentic-wallet/custos-transaction-guard/scripts";
const COPIES = ["bnbchain-mcp/scripts", "paybox/custos-paybox-guard/scripts"];
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

for (const file of ["custos-guard.mjs", "custos-guard.test.mjs"]) {
  for (const dir of COPIES) {
    test(`${dir}/${file} matches ${CANONICAL}/${file}`, () => {
      assert.equal(read(`${dir}/${file}`), read(`${CANONICAL}/${file}`));
    });
  }
}

test("every integration README links to the Custos terms", () => {
  for (const path of ["README.md", "binance-agentic-wallet/README.md", "bnbchain-mcp/README.md", "paybox/README.md"]) {
    assert.match(read(path), /https:\/\/custosprotocol\.com\/terms/, path);
  }
});
