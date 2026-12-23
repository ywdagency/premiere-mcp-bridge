# Premiere and After Effects in one server

`mcp/adobe-server.mjs` is an optional second entry point. It offers the tools of this bridge (`premiere_*`) and of a separate After Effects bridge (`ae_*`) in one MCP server, so an agent needs one connection for both applications. `mcp/server.mjs` stays Premiere-only.

The After Effects bridge is not part of this repository. It is a separate folder with its own panel and must implement the [adapter contract](adapter-contract.md), version 1. Its `mcp/adapter.mjs` runs as code inside this server, so point only to a folder you trust.

## Connect

```sh
node scripts/setup.mjs --client json --after-effects /absolute/path/to/after-effects-mcp-bridge
```

Use the same clients as in [client setup](clients.md). Setup loads the After Effects adapter first and stops if the folder is wrong. The generated entry starts `mcp/adobe-server.mjs` with `AFTER_EFFECTS_MCP_DIR`. Setup does not install or start either panel. Replace an existing Premiere entry instead of keeping both, otherwise the agent sees every Premiere tool twice.

`--read-only` leaves out the write tools of both applications.

## How it behaves

- Each call goes only to the application that owns the tool. If one application is closed, its tools return their own error and the other one keeps working.
- If the After Effects folder is missing or broken, the server starts with Premiere alone and says so in its instructions.
- IDs, time units, file folders, jobs, permissions and undo stay separate. The After Effects bridge keeps its own rules, such as working copies, authorization of an original composition and folders chosen in its panel.
- Work across both applications is not one operation. If the second part fails, the first part stays.
- The server shortens a few very long After Effects tool descriptions: a full listing takes about 74 KB instead of 525 KB. `ae_api_describe` returns the exact parameters, and the After Effects bridge still checks every argument.

## Verification

Tests use a stand-in for the After Effects bridge. On 2026-12-22 the combined server listed 156 tools with a local After Effects bridge 0.4.0-staged.1 and read the status of both applications on macOS: Premiere 27.0.1 and After Effects 27.0.1. No After Effects project was read or changed through it.
