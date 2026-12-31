# Official MCP Registry

Entry: [`server.json`](server.json), name `io.github.Teazel-lab/custos`, version `0.7.1`.

> **Status (16 Dec 2026):** Custos is already published to the Official MCP Registry as `io.github.Teazel-lab/custos` **0.4.0**, listing only the remote endpoint `https://api.custosprotocol.com/mcp` (no npm package).
>
> **Update (26 Dec 2026):** `custosprotocol-mcp` 0.4.1, 0.5.0, 0.6.0 and 0.7.0 have since been published to npm (with `mcpName`) and to the registry, which lists 0.4.0, 0.4.1, 0.5.0, 0.6.0 and 0.7.0, with 0.7.0 the latest (checked 26 Dec 2026). 0.7.0 adds Starknet, Sui, Tron, TON, NEAR and Stellar mainnet, signature checks, billing tools that are listed only when `CUSTOS_API_KEY` is set, and spending policies and revoke on every supported chain.
>
> The 0.7.0 registry entry was published before `server.json` declared `CUSTOS_API_KEY` and the remote `Authorization` header, so registry clients do not ask for the key yet. The registry does not accept the same version twice: the two declarations go out with the next release, 0.7.1.

The registry verifies an npm package by reading `mcpName` from the **published** package.json. 0.4.0 on npm does not have `mcpName`; every later release does. `mcp/package.json` is at 0.7.1 with `mcpName` set, and `mcp/test/package.test.ts` asserts 0.7.1.

## Steps

1. **Publish the next `custosprotocol-mcp` release** with `"mcpName": "io.github.Teazel-lab/custos"`. First set the new version in `mcp/package.json`, in `mcp/test/package.test.ts`, and in both `version` fields of `server.json`.

   ```bash
   cd mcp
   npm ci
   npm publish          # prepublishOnly runs the build and the tests
   npm view custosprotocol-mcp mcpName   # should print io.github.Teazel-lab/custos
   ```

2. **Install `mcp-publisher`.**

   ```bash
   brew install mcp-publisher
   # or download a release binary:
   curl -L "https://github.com/modelcontextprotocol/registry/releases/latest/download/mcp-publisher_$(uname -s | tr '[:upper:]' '[:lower:]')_$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/').tar.gz" | tar xz mcp-publisher
   ```

3. **Log in with GitHub** (device code). Sign in as the GitHub user `Teazel-lab` (a personal account, not an organization). GitHub login grants the `io.github.Teazel-lab/*` namespace; mixed-case namespaces are accepted by the registry.

   ```bash
   mcp-publisher login github
   ```

   Open the URL it prints, enter the code, and approve.

4. **Validate**, from the folder that holds `server.json`:

   ```bash
   cd docs/listings
   mcp-publisher validate
   ```

   If your `mcp-publisher` version has no `validate` command, `publish` runs the same checks.

5. **Publish.**

   ```bash
   mcp-publisher publish
   ```

6. **Confirm.**

   ```bash
   curl "https://registry.modelcontextprotocol.io/v0/servers?search=io.github.Teazel-lab/custos"
   ```

## Notes

- `version` in `server.json` must match the npm version. Bump both for each later release, and publish a new registry version after each npm release that should be listed.
- `remotes` lists the hosted connector `https://api.custosprotocol.com/mcp` as `streamable-http`. `api/src/mcp.ts` serves MCP JSON-RPC over `POST` with a JSON or `text/event-stream` reply, accepts the `MCP-Protocol-Version` header, and answers `GET` with 405. That is stateless Streamable HTTP. Its check tools, `custos_check` and `custos_check_signature`, need a Custos API key in the `Authorization` header and return an error without one. The npm package reads the key from `CUSTOS_API_KEY`. The hosted server reports its own version (`custos-hosted` 1.0.0), separate from the npm version in `server.json`.
- The icon URL is `web/public/icon-512.png` as served by the website.
