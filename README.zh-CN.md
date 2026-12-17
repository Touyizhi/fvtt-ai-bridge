# FVTT AI 开发桥接

[English](README.md)

通过命令行或 MCP 客户端查看本机 Foundry VTT v13 的状态、读取日志和测试交互。本地服务按需自动启动。

1. 安装 Node.js 22 或更高版本，解压 [bridge-host.zip](https://github.com/Touyizhi/fvtt-ai-bridge/releases/latest/download/bridge-host.zip)。在解压目录依次执行 `npm ci` 和 `node cli.mjs clients`。
2. 在 Foundry「附加模组 → 安装模组」中粘贴以下清单地址并安装：
   ```text
   https://github.com/Touyizhi/fvtt-ai-bridge/releases/latest/download/module.json
   ```
3. 通过 `http://localhost:30000` 进入世界，启用「FVTT AI 开发桥接」。在模组设置中将 `.bridge/config.json` 的私密 `token` 填入「连接密钥」，勾选「启用本客户端开发连接」并保存。再次执行 `node cli.mjs clients` 核对世界和账号。
4. 使用 MCP 时，将 stdio 命令设为 `node`，唯一参数为 `mcp.mjs` 的绝对路径。仅在可信工具需要以当前账号权限点击、输入或执行脚本时，才勾选「允许开发操作」。
