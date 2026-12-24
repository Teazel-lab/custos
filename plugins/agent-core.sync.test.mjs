import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// The three agent-framework packages each ship their own copy of the Custos core (and its tests) so that each
// package can be published on its own. The canonical copy is the ElizaOS one; the others must match it byte for byte.
const CANONICAL = "elizaos";
const COPIES = ["goat", "agentkit"];
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

for (const file of ["src/custos.ts", "test/custos.test.ts", "LICENSE"]) {
  for (const dir of COPIES) {
    test(`${dir}/${file} matches ${CANONICAL}/${file}`, () => {
      assert.equal(read(`${dir}/${file}`), read(`${CANONICAL}/${file}`));
    });
  }
}

test("every agent package README links to the Custos terms and states the supported chains", () => {
  for (const dir of [CANONICAL, ...COPIES]) {
    const readme = read(`${dir}/README.md`);
    assert.match(readme, /https:\/\/custosprotocol\.com\/terms/, dir);
    assert.match(readme, /\(56\).*\(97\).*\(8453\)/, dir);
  }
});

test("the plugins refuse the same field names as the API", () => {
  const api = read("../api/src/signature/parse.ts");
  const core = read(`${CANONICAL}/src/custos.ts`);
  for (const name of ["KEY_NAME", "SECRET_NAME", "ABOUT", "SHORT_KEY_NAME"]) {
    const pattern = (source) => source.match(new RegExp(`^const ${name} = (/.+/);?$`, "m"))?.[1];
    assert.ok(pattern(api), name);
    assert.equal(pattern(core), pattern(api), name);
  }
});
