# FVTT AI Bridge

[简体中文](README.zh-CN.md)

Inspect a local Foundry VTT v13 client, read logs and test interactions from the command line or an MCP client. The local service starts on demand.

1. With Node.js 22+ installed, extract [bridge-host.zip](https://github.com/Touyizhi/fvtt-ai-bridge/releases/latest/download/bridge-host.zip). In that folder run `npm ci`, then `node cli.mjs clients`.
2. In Foundry → Add-on Modules → Install Module, paste this manifest URL:
   ```text
   https://github.com/Touyizhi/fvtt-ai-bridge/releases/latest/download/module.json
   ```
3. Open your world at `http://localhost:30000`, enable **FVTT AI 开发桥接** and open its settings. Copy the private `token` from `.bridge/config.json` into **连接密钥**, check **启用本客户端开发连接** and save. Run `node cli.mjs clients` again to verify your world and user.
4. For MCP, set the stdio command to `node` and its only argument to the absolute path of `mcp.mjs`. Enable **允许开发操作** only for trusted tools that need to click, type or run scripts with your account permissions.
