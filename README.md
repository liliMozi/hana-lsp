# LSP

LSP 把本机的语言服务接入 Hana。Agent 编辑或写入代码后，Hana 会在工具结果末尾显示本次新增的错误和警告。Agent 也可以用只读的 `lsp` 工具查定义、引用、类型信息、文件或工作区符号、实现及调用关系。App 不会重命名符号或修改代码。

## 安装与使用

1. **确认 Hana 版本。** 需要 Hana `1.6.7` 或更高版本。
2. **安装并授权。** LSP 在 Hana 市场上架后，可从市场安装。权限可按需授予：不允许接收写入内容，就没有写入后的诊断；不允许读文件，`lsp` 工具就不能用。
3. **选择 Agent。** 可以在各 Agent 的设置中单独关闭 LSP；关闭后，该 Agent 的会话没有 `lsp` 工具，也没有编辑后的诊断。
4. **安装需要的语言服务。** 打开「设置 → LSP」查看状态。复制缺失项的安装命令，自己在终端运行，再回设置点「重新检测」。App 不会替你安装，也不会把安装命令发给 Agent。
5. **添加其他语言。** 在「设置 → LSP → 语言服务配置」粘贴 Claude Code `.lsp.json` 格式的 JSON。同名配置会替换内置配置。自定义后缀不在 App 的诊断声明中时，只能用 `lsp` 工具，不会触发编辑后的诊断。
6. **管理安装提醒。** 汇总提醒只出现一次，缺失语言的按需提醒每种语言只出现一次。可以点「不再提醒」，或在设置中关闭「提醒我安装语言服务」。

## 内置支持的语言

只需安装你使用的语言服务。Hana 必须能在本机 PATH 找到相应程序。

| 语言 | 语言服务 | 安装命令 |
| --- | --- | --- |
| TypeScript / JavaScript | `typescript-language-server` | `npm install -g typescript-language-server typescript` |
| Python | `pyright-langserver` | `npm install -g pyright` |
| Rust | `rust-analyzer` | `rustup component add rust-analyzer` |
| Go | `gopls` | `go install golang.org/x/tools/gopls@latest` |
| JSON / JSONC | `vscode-json-language-server` | `npm install -g vscode-langservers-extracted` |
| CSS / SCSS / Less | `vscode-css-language-server` | `npm install -g vscode-langservers-extracted` |

## 能力说明

| 能力 | 用途 |
| --- | --- |
| `app/diagnostics.provide` | 接收 Hana 交给 App 的写入内容，计算编辑后的诊断。 |
| `app/process.spawn` | 查找并启动本机语言服务。语言服务是你安装的本机程序，不受 App 的权限约束。 |
| `app/tools.expose-to-model` | 把只读 `lsp` 工具提供给 Agent。 |
| `app/resources.read` | 让 `lsp` 工具读取目标文件和结果位置的源码。 |
| `app/ui.clipboard-write` | 点击「复制」时将安装命令写入剪贴板。 |

App 不申请联网或写文件权限。

## 已知限制

- **Windows 未验证。** 在 macOS 和 Linux 上，App 经 `/usr/bin/env` 启动语言服务，让用 Node 编写的语言服务（如 `typescript-language-server`、`pyright-langserver`）和原生程序一样以你的权限运行。Windows 上没有这一步，Node 编写的语言服务可能无法启动。
- **自定义后缀不触发编辑后诊断。** 不在 App 诊断声明里的后缀，只能用 `lsp` 工具查询。

## 从源码构建

将 Hana 应用中随 `hana-app-creator` 提供的 SDK 归档放到 `vendor/hana-app-sdk.tgz` 后执行：

```bash
npm install && npm run pack
```
