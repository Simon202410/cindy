# 伙伴开出的任务

> **读取时机**：修改 `send_to_session` create 分支、伙伴任务归属（`bot_session_links`）、伙伴任务的运行时装配，或伙伴开任务相关提示词之前
> **适用路径**：`apps/desktop/src/main/maker-ipc/{botTaskCreation,sessionHandoffCore,botWorkspaceRuntime,botProfileRuntime,teammateGuide}*`、`apps/desktop/src/shared/teammateTaskLink.ts`、`packages/lizi-mcps/src/xdt-helper/{send_to_session,teammate_skills}.ts`

一条规则：**伙伴开出的任务以伙伴身份运行，但它仍然是任务。**（2026-12-08 用户裁决，取代此前「每条 V2 伙伴 lane 都按普通项目任务跑」的推论。）

## 跟着任务走的

- **归属**：伙伴会话经 `send_to_session` create 时，宿主在 `bot_session_links` 写一条 `delegation` link，`bot_id` 是伙伴，`route_key` 是 `created-by-session:<来源会话>`。这是归属真源；`sessions.created_by_session` 只负责侧栏来源展示与跳转。
- **身份**：`hydrateBotProfileRuntime` 经这条 link 装配 SOUL、伙伴记忆与伙伴自有技能，和它自己的聊天专线同一套。聊天专线之外的普通桌面任务（含伙伴自己开的任务继续开任务）同样适用。
- **项目上下文**：在伙伴 workspace 里跑时与专线一致；在别的项目里跑时按该项目的原生规则加载，同时带上伙伴身份。
- **结果与责任**：任务按需把结果回传给来源会话；伙伴负责核对并向用户交付。

## 不跟着走的

- **目录**：任务保持创建时的目录，不因归属被挪回伙伴 Home（`prepareBotWorkspaceRuntime` 对这类 link 直接跳过）。
- **权限档**：任务自己的权限档决定审批；伙伴聊天专线的权限不会传染给任务，反之亦然。
- **专线能力**：消息其他伙伴、创建伙伴等只属于伙伴对话的能力不进入任务；`buildTeammateGuide` 这类为聊天编排写的核心说明也不挂载。
- **会话形状**：任务不走伙伴聊天的运行期重建（`role === 'delegation'` 在刷新路径里按任务处理）；来源自己在任务里显示，但不再以伙伴头像冒充伙伴聊天行。
- **名册**：任务在跑不等于伙伴在忙；伙伴的「近况」看它自己的专线。

## 跨电脑

远端电脑上由伙伴会话新建的任务，回来只带来源会话 id（`bindCreatedTask`），身份永远由本机 link 解析；wire 上不传伙伴身份，也不改旧端的 create 语义。旧端不认识新字段时按现有「忽略未知字段」降级，任务仍能建立与投递，只是不带身份。

## 兼容性

- 旧版 V1 后台任务、Orca Worker、协同 Lead 都使用 `delegation` role。是否「伙伴开出的任务」看 `route_key` 前缀（`shared/teammateTaskLink.ts`），不只看 role，避免改变旧行的名册与历史语义。
- 已存在非 `collab` link 的任务绝不被另一个伙伴抢占；`collab` 占位按协同 Lead 上任的既有做法替换。
