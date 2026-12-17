import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PACKAGE_NAME, PACKAGE_VERSION } from "../src/version.js";

const root = new URL("../", import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as Record<string, unknown>;
const tsc = new URL("node_modules/typescript/bin/tsc", root).pathname;

describe("package", () => {
  it("version.ts matches package.json", () => {
    expect(PACKAGE_NAME).toBe(pkg.name);
    expect(PACKAGE_VERSION).toBe(pkg.version);
  });

  it("is ready for npm without secrets or wallet dependencies", () => {
    expect(pkg).toMatchObject({ license: "MIT", type: "module", publishConfig: { access: "public" }, engines: { node: ">=18" } });
    expect(pkg.files).toEqual(["dist", "README.md", "LICENSE"]);
    expect(pkg.dependencies ?? {}).toEqual({});
    const readme = readFileSync(new URL("README.md", root), "utf8");
    expect(readme).toMatch(/https:\/\/custosprotocol\.com\/terms/);
    expect(existsSync(new URL("LICENSE", root))).toBe(true);
  });

  it.each(["tsconfig.consumer.json"])("built types compile against the framework types (%s)", (config) => {
    expect(existsSync(new URL("dist/index.d.ts", root))).toBe(true);
    let output = "";
    try {
      execFileSync(process.execPath, [tsc, "-p", config], { cwd: root.pathname, stdio: "pipe" });
    } catch (err) {
      output = String((err as { stdout?: Buffer }).stdout ?? err);
    }
    expect(output).toBe("");
  });

  it("the built module loads", async () => {
    const mod = (await import(new URL("dist/index.js", root).href)) as { custosActionProvider: () => { name: string } };
    expect(mod.custosActionProvider().name).toBe("custos");
  });
});
