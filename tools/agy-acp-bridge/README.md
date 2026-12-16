# Paperpane ↔ Antigravity (ACP) 桥接

零依赖 Node.js 桥接，通过 Google Antigravity 官方 `agy acp --stdio --sandbox` 协议，将本机已登录的 Antigravity 接入 Paperpane。

## 推荐方式：浏览器原生直连（Native Messaging，免开终端、免常驻、免填 Token）

只需要运行一次注册脚本：

```bash
node tools/agy-acp-bridge/install-native-host.mjs
# 或
pnpm bridge:install-native
```

注册后：
- Chrome / Edge 会在你提问、翻译或生成概览时**自动按需拉起**本地 `agy acp` 进程；
- 闲置或关闭浏览器后**自动退出**，无需开机自启守护进程、无需开放本地端口、无需填写 Token；
- Paperpane 设置中「Antigravity (ACP · 本机)」默认地址即为 `native://com.paperpane.agy_acp`（如果你之前填的是 `http://127.0.0.1:4318`，点击设置页地址栏旁的 **「切换为原生直连」** 并保存即可）。

如需卸载注册：

```bash
pnpm bridge:uninstall-native
```

---

## 备用方式：本机 HTTP 桥接（适合 `localhost` 网页预览）

```bash
node tools/agy-acp-bridge/server.mjs
# 或
pnpm bridge:acp
```

首次启动会自动生成本地 Token 并保存到 `~/.config/paperpane-agy-bridge/token`（权限 `0600`），配合 `http://127.0.0.1:4318` 使用。

---

## 安全与隔离说明

- **官方协议**：直接调用未修改的官方 `agy acp` 子进程，走标准 ACP JSON-RPC 2.0。
- **只读沙箱**：`agy acp` 以 `--sandbox` 运行在临时空目录中，收到任何 `session/request_permission`（文件写入、终端命令等）均自动拒绝。
- **全功能支持**：支持侧边栏「提问」「解释」「概览」「图像识别」以及「翻译」（翻译与批量任务自动使用无状态短会话并优先低思考档位）。
