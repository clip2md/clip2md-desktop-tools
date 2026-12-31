# Clip2MD Desktop Tools (Discontinued / 已停止维护并下线)

[English](#english) | [中文](#中文)

---

## English

> **Status: Permanently Discontinued & Archived**
>
> `clipmd-desktop-tools` and the separate desktop local-clipping / website-integrated distribution have been **permanently discontinued and retired**. This repository is archived in read-only mode for historical transparency, and all downloadable release binaries have been removed.

### What Changed

Clip2MD now distributes a **single, pure-cloud Obsidian sync plugin (`clipmd`)**:

- **Official Repository**: [https://github.com/clip2md/clip2md-plugin](https://github.com/clip2md/clip2md-plugin)
- **Zero Client-Side Telemetry**: No automatic client-info or environment reporting.
- **No Self-Updater**: Installation and updates are handled solely through standard Obsidian plugin distribution.
- **No Companion Plugin Bridges**: No companion desktop plugin, local tool downloader, or cross-plugin IPC bridge is required or supported.

### Action Required for Legacy Users

If you previously installed `clipmd-desktop-tools` in your Obsidian vault, please remove it:

1. Open Obsidian **Settings → Community plugins**, and disable **Clip2MD Desktop Tools** (`clipmd-desktop-tools`).
2. Uninstall it from Obsidian, or delete the plugin directory at `.obsidian/plugins/clipmd-desktop-tools` (or `<your-config-dir>/plugins/clipmd-desktop-tools` if you use a custom Obsidian config folder).
3. Continue using only the official pure-cloud Clip2MD plugin (`clipmd`) from [clip2md/clip2md-plugin](https://github.com/clip2md/clip2md-plugin).

### Links

- Official Obsidian Plugin: [https://github.com/clip2md/clip2md-plugin](https://github.com/clip2md/clip2md-plugin)
- Clip2MD Website: [https://clip2.md](https://clip2.md)
- Privacy Policy: [https://clip2.md/privacy](https://clip2.md/privacy)
- License: [MIT](LICENSE)

---

## 中文

> **状态：已永久停止维护、下线并归档**
>
> `clipmd-desktop-tools` 以及独立的桌面端本地剪藏扩展 / 网站整合版分发渠道均已**永久停止维护并下线**。本仓库现已归档为只读状态以保留历史记录透明度，所有历史 Release 的可下载安装文件均已移除。

### 架构与分发变更

Clip2MD 现仅维护并分发**单一的纯云端 Obsidian 同步插件（`clipmd`）**：

- **官方仓库**：[https://github.com/clip2md/clip2md-plugin](https://github.com/clip2md/clip2md-plugin)
- **零客户端遥测**：不包含任何自动客户端信息或环境状态上报。
- **无自更新器**：不内置任何自更新或外部工具下载逻辑。
- **无伴随插件桥接**：不再需要也不再支持独立桌面扩展或跨插件本地桥接。

### 历史用户清理指引

如果您此前在 Obsidian 知识库中安装过 `clipmd-desktop-tools`，请按以下步骤停用并卸载：

1. 打开 Obsidian **设置 → 第三方插件**，停用 **Clip2MD Desktop Tools**（`clipmd-desktop-tools`）。
2. 在插件列表中将其卸载，或手动删除知识库内的 `.obsidian/plugins/clipmd-desktop-tools` 目录（如自定义了配置目录，则删除 `<configDir>/plugins/clipmd-desktop-tools`）。
3. 后续仅需使用官方纯云端主插件（`clipmd`）：[clip2md/clip2md-plugin](https://github.com/clip2md/clip2md-plugin)。

### 相关链接

- 官方 Obsidian 插件仓库：[https://github.com/clip2md/clip2md-plugin](https://github.com/clip2md/clip2md-plugin)
- Clip2MD 官网：[https://clip2.md](https://clip2.md)
- 隐私政策：[https://clip2.md/privacy](https://clip2.md/privacy)
- 许可证：[MIT](LICENSE)
