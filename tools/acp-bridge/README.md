# Paperpane ↔ Antigravity (ACP) 桥接

零依赖 Node.js 桥接，通过 Google Antigravity 官方 `agy acp --stdio --sandbox` 协议，将本机已登录的 Antigravity 接入 Paperpane。

## 推荐方式：浏览器原生直连（Native Messaging，免开终端、免常驻、免填 Token）

只需要运行一次注册脚本：

```bash
node tools/acp-bridge/install-native-host.mjs
# 或
pnpm bridge:install-native
```

注册后：
- Chrome / Edge 会在你提问、翻译或生成概览时**自动按需拉起**本地 `agy acp` 进程；
- 闲置或关闭浏览器后**自动退出**，无需开机自启守护进程、无需开放本地端口、无需填写 Token；
- 在「本机 Agent → Antigravity」中选择「浏览器原生直连」，点击「检测连接」，再从模型列表中选择模型。

如需卸载注册：

```bash
pnpm bridge:uninstall-native
```

---

## 备用方式：本机 HTTP 桥接（适合 `localhost` 网页预览）

```bash
node tools/acp-bridge/server.mjs
# 或
pnpm bridge:acp
```

首次启动会自动生成本地 Token 并保存到 `~/.config/paperpane-agy-bridge/token`（权限 `0600`），配合 `http://127.0.0.1:4318` 使用。

---

## 安全与隔离说明

- **官方协议**：直接调用未修改的官方 `agy acp` 子进程，走标准 ACP JSON-RPC 2.0。
- **工具权限**　桥接在临时目录启动 `agy acp --sandbox` 并拒绝收到的权限申请。CLI 已经允许的操作可能不会申请权限，请检查本机权限规则。注册脚本按构建路径和扩展名称自动发现扩展，安装后请核对授权的扩展 ID。
- **模型能力**　可用于提问、解释、概览和翻译。图片输入取决于所选模型和 CLI。翻译按批使用独立会话。指定模型无法确认时，桥接会在提交问题前停止。只有选择「跟随 Antigravity 默认模型」才会使用 CLI 的默认模型。
