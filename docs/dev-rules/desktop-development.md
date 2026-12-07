# Desktop 开发与验证

> **读取时机**：启动/重启/调试 Desktop 或修改 `ui:check` 工具之前
> **适用路径**：`scripts/restart-desktop-remote.mjs`、`scripts/desktop-dev-runner.mjs`、`scripts/dev-terminal.mjs`、`apps/desktop/scripts/ui-page/**`

- worktree 下改动不会热更到其他 checkout 启动的 dev 实例；需独立运行验证时用 `pnpm restart:desktop:remote -- --isolated=@worktree`（以 `DESKTOP_DEV_VERDICT=ready` 为准），Renderer UI 改动优先跑 `pnpm ui:check --changed --theme all`。
- macOS 上需要独立系统终端时，开发版和受监督个人版默认在已安装的 Ghostty 中复用窗口、新开命名标签页，不抢焦点。用 `CINDY_DEV_TERMINAL=auto|ghostty|terminal` 切换；自动模式只在标签页尚未创建时回退到 `Terminal.app`，避免重复启动。标签页由 `/bin/zsh` 执行启动脚本后退出，不依赖用户默认 shell，也不用会保留已退出标签页的 Ghostty surface `command` 模式。
- 清理旧实例的标签页时，只查询正在运行的 Ghostty 或 `Terminal.app`，按旧实例的精确 TTY 匹配；Ghostty 匹配并关闭后不再查询 `Terminal.app`。无法确认终端进程状态时跳过并记录原因，不启动未运行的终端。
- 交互式终端手动启动时，可给 `restart:desktop:remote` / `restart:desktop:local` / `dev:host` / `mobile:sim:start` 传 `--detach-terminal` 或设置 `CINDY_DEV_TERMINAL_DETACH=1`（环境开关仅对交互式 TTY 生效，防无头调用方退出误判；派生标签页写入 `CINDY_DEV_TERMINAL_SPAWNED=1` 防递归，`--reuse-terminal` 始终优先）；其他根 `package.json` 脚本可用 `pnpm dev:terminal <script> [args...]` 直接在 Ghostty 命名标签页中启动。
## 本机打 macOS 安装包

要一个能装的本机包时用固定命令，不要现场拼 `package-desktop` 参数再手挂 dmg：

```bash
pnpm package:mac                      # arm64 + global + 版本无关(0.0.0)
pnpm package:mac --arch x64
pnpm package:mac --version 0.1.140    # 有版本：Developer ID + 公证，需要 APPLE_APP_PASSWORD
pnpm package:mac --no-copy            # 只留在 artifacts，不拷到 ~/Downloads
```

`scripts/package-mac.mjs` 做四件事：调 `apps/desktop/scripts/package-desktop.mjs` 真正构建与
签名（含 packaged smoke test）；版本无关构建只出 zip，脚本在 `.app` 同级补做 dmg（app +
`/Applications` 软链）；`hdiutil verify` 并挂载自检 bundle id／版本／签名方式；按
`cindy-<版本|unversioned>-<arch>-<YYYYMMDD>.dmg` 拷到输出目录，最后打印产物路径、大小、
sha256、提交号与签名。

它刻意不做：push、发布、上传 CDN、改版本号、跑单测或 typecheck。工作区有未提交改动时照打，
但会先把「会被打进这个包」的改动清单打印出来，别把 HEAD 提交号当成包内容的准确描述。
