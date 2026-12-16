# Official MCP Registry

Entry: [`server.json`](server.json), name `io.github.Teazel-lab/custos`, version `0.4.1`.

> **Status (16 Dec 2026):** Custos is already published to the Official MCP Registry as `io.github.Teazel-lab/custos` **0.4.0**, listing only the remote endpoint `https://api.custosprotocol.com/mcp` (no npm package). After `custosprotocol-mcp` 0.4.1 is on npm, the full `server.json` here (npm package + remote) gets published as **0.4.1**.

The registry verifies an npm package by reading `mcpName` from the **published** package.json. 0.4.0 on npm does not have `mcpName`, so a 0.4.1 publish is required first. `mcp/package.json` is already at 0.4.1 with `mcpName` set, and `mcp/test/package.test.ts` asserts 0.4.1.

## Steps

1. **Publish `custosprotocol-mcp` 0.4.1** with `"mcpName": "io.github.Teazel-lab/custos"`.

   ```bash
   cd mcp
   npm ci
   npm publish          # prepublishOnly runs the build and the tests
   npm view custosprotocol-mcp@0.4.1 mcpName   # should print io.github.Teazel-lab/custos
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
- `remotes` lists the hosted connector `https://api.custosprotocol.com/mcp` as `streamable-http`. `api/src/mcp.ts` serves MCP JSON-RPC over `POST` with a JSON or `text/event-stream` reply, accepts the `MCP-Protocol-Version` header, and answers `GET` with 405. That is stateless Streamable HTTP. The hosted server reports its own version (`custos-hosted` 1.0.0), separate from the npm version in `server.json`.
- The icon URL is `web/public/icon-512.png` as served by the website.
