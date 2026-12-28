# 推理摘要维护说明

用户操作见 [README](README.md)。工作区通用的开发挂载、依赖与发布规则见 [插件发布指南](../PLUGIN_RELEASE_GUIDE.md)。这里仅记录本插件的接口约定、故障定位和复验方法。

## 构建与复验

在插件目录执行。`DSH_INSTALL_DIR` 应指向要验证的 Node 版 `@deepseek-ai/dsh` CLI 包目录，不是 profile 里碰巧能解析到的同名包。

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run typecheck
pnpm test
pnpm run check:host
npm pack --dry-run
```

- `src/index.ts` 是宿主入口，`src/client.ts` 是 Web ModuleLoader 脚本，分别使用 `tsconfig.json` 和 `tsconfig.client.json`。两个入口和声明文件都从 `lib/` 发布，修改源码后一起构建和提交。
- `pnpm test` 先构建，再直接执行编译产物。`test/core.test.mjs` 检查解析、配置和版本联动；`test/runtime.test.mjs` 检查步骤、流和持久事件，还接入官方重复工具提醒；`test/client.test.mjs` 检查客户端工厂、注册与表单行为，不作视觉验收。
- `pnpm run check:host` 用临时 `DSH_HOME`、本机 CLI 和插件发布入口运行隔离的 Agent Loop。脚本检查准入、图标和本地化元数据，执行真实工具，对比勾选与未勾选模型收到的消息，并强制重发成功和失败的尝试。模型响应由脚本提供，默认不启动 Web，也不读取日常会话。测试工具不随包发布。
- 线上排查需同时查看 `list_bundles` 的版本、来源和组件 `entryId`，再看 `list_plugins` 的 `fiberPhase`。`enabled` 只是用户的开关选择。遇到已启用却没有组件的情况，先查准入和加载错误。修好后以插件管理器的 `application` 和后续指示为准；不要自动重启承载工作区的宿主。
- Web 设置页另行确认：从已安装插件的「包含的组件」进入，检查中英文、浅色和深色主题、同名模型区分、键盘焦点和目录失败反馈。只在测试环境保存；用另一个窗口写入，确认旧草稿不能覆盖新值。宿主运行中不等于浏览器已载入新的客户端。

## 组件、配置与模型目录

`cordis.patch.yml` 插入的行 id、`SETTINGS_NAMESPACE` 和客户端 `NS` 都是 `reasoning-summary`。客户端的 `PLUGIN_ID` 必须与包名相同；`plugins.row.config` 按 `@zhourenke/dsh-reasoning-summary#reasoning-summary` 分派。要覆盖 profile 配置，用现有行的 `id`，不要再次 `insert`。

- `models` 是配置对象上的 `.default([]).volatile()` 字段。不要在外层变换中丢掉字段的 volatile 标记。空列表关闭新摘要；勾选项只包含 `provider` 和 `model`。两端都用 `\u0000` 分隔路由键，界面显示的斜杠不是解析分隔符。
- 清单的 `dsh.client.inject` 声明客户端包；工厂的 `inject` 声明实际服务 `slots`、`configForms`、`locale`、`modelDirectories`。只有 `configForms.whileServed` 期间才注册行页面。用 `ctx.effect` 归还注册的清理函数，样式随页面卸载。
- 插槽将 `modelDirectories.catalogState` 作为 `hooks.catalog` 交给渲染器，组件通过 `useCatalog` 订阅。`pickerGroups` 负责顺序和本地化，`refreshCatalog` 负责重试。不要另建 RPC、缓存或重连监听，也不要从第三方客户端加载宿主内部 UI 包。
- 目录只是可选项，不是保存值。加载中或服务商读取失败时保留未核实的选择；只有对应目录读取成功后才将缺失项列为不可用。保存只调用 `form.mutate` 写入 `models`，用首次编辑时的 revision。失败保留草稿；有外部更新时先载入最新值再重选。

## 宿主事件顺序

每个插件实例用一个按 Session 对象索引的 `WeakMap` 保存运行状态。预热只在内存中，协议和已投递的消息则属于会话历史。不要把步骤状态挂在 Agent 上，也不要新增预热日志事件。

| 边界 | 约定 |
| --- | --- |
| `agent/pre-step` | 使用本步骤的 `modelSelection`、`config.models.get()` 和预热快照。等待 `next()`，保留其他处理器的决定、附加字段和消息。拒绝、取消或尚未提交的协议不算已经写入。 |
| `step/start` | 实际进入不同路由即清除原预热，切回也不能恢复。普通对话不延长窗口。 |
| `llm/stream` | 只处理已启用步骤中 session 和 signal 匹配且没有 `purpose` 的主请求。不要用跨模块副本不共享的 `isAgentLoopRequest()` 标记判断。流阶段只暂存，不发布。 |
| `assistant/attempt` | 丢弃本次候选。宿主可重发成功响应，是否重发以及 `beforeResend` 都由宿主和其他监听器决定。 |
| `assistant/message` | 只采用提交且未中断的消息。记录结构化工具调用 id；无工具才判断空转或纯推理续答。截断、错误和中止不能触发额外请求。 |
| `tools/result` 与 `tool/result` | 前者只读取根工具是否结束本轮；后者按已提交消息中的调用 id 结算。收齐全部结果后才允许投递一次摘要，嵌套调用和重复结果不能提前放行。 |
| `step/end` | 只有实际进入、带工具且结果收齐的未取消步骤才更新预热；`agent/error` 撤销失败步骤的更新。未勾选的步骤也可预热，但不产生提示或摘要。 |

预热按 `WARMUP_WINDOW_MS` 判断，起点是最近已完成工具步骤的助手消息时间。首次使用、窗口到期、切换路由或插件重新激活后，首个完整工具步骤透明通过。协议仅在已启用时提供，依据 `deriveMessages()` 和提交的 `user/message` 去重；不能把提交前的决定当成历史。

### 流、摘要与投递

- 只从可见文本块中提取标签。`BlockAssembler` 处理跨分片文本，以 `block-end` 为准。按块取首个完整的最近邻配对，没有完整配对再考虑未闭合标签。推理块只用于判断是否有输出，不从中提取摘要。纯工具调用没有缺失提醒。
- 工具步通常隐藏全部可见文字，保留非文本帧顺序。只可提前放行缓冲开头连续完整的推理块。同步按块首次出现顺序过滤 `replayState.blocks`；位置无法对应时不能把错误的重放数据带到下一次请求。没有工具的最终答复保留原文，`max-tokens` 时不为未执行的调用写摘要。
- 反复写完整标签时先让原文可见，便于中断。只有已提交的消息最终没有工具，才发送空转提醒并清除预热。后到的工具应继续执行，不重复转发已显示的文字。纯推理续答用 `agent.steer()` 保留在同一轮，受 `MAX_REASONING_CONTINUATIONS` 限制。
- `session/event` 回调内不要重入 `Session.append()`。微任务和 `agent/turn-stopping` 共用 `publish` 消费待发动作。继续中的工具步用 `agent.inject()`；若工具结束本轮，则用 `surfaceOp: append` 写入普通历史，不能用 replacement 遮掉后续模型应看到的摘要。
- 排查时按 `source.kind = reasoning-summary` 区分插件消息与真人输入。无 `form` 是协议，`relay` 是行动摘要，`notice` 是提示。可运行 `node tools/inspect-session.mjs <导出的日志路径> --json` 辅助核查；界面折叠状态不能证明消息是否提交。

## 可选的暂停联测

先完成构建，确认 `DSH_PROFILE_DIR` 指向安装了兼容版 `dsh-pause` 的 profile，然后运行：

```sh
node tools/check-host.mjs --pause
```

联测先检查两个插件的准入，之后才在隔离 profile 通过随机回环端口加载 Web 和暂停插件。在进程内调用暂停插件注册的 `setEnabled`、`status` 和 `release`；等待期间既要看到工具结果已提交，也要确认下一次请求尚未发出。覆盖摘要启用与否、暂停开关、中途切换和主动插话。摘要不能伪装成真人输入，暂停放行时追加的插话不能丢失。

历史上 `dsh-pause 0.1.10` 与本插件 `0.3.0-rc.2.1` 在 DSH `0.3.0-rc.2` 下通过联测。这一版暂停插件的 DSH 要求不接受 `0.4.0-rc.1`，旧结果不能作为新版联测结论。不要绕过准入。

## DSH 0.4.0-rc.1 升级依据

从 `0.3.0-rc.2` 起核对已安装 CLI 的 `docs/upgrade-guide/README.md`，以实际包源码为准：

- `agent-request-finish-event`：移除旧的错误监听器，不参与重试决策，按提交事件区分采用与丢弃。参见 `dsh-agent-loop/src/agent.ts` 和 `dsh-llm/src/assembler.ts`。
- `llm-type-map-declarations`：消息来源扩展声明转到 `@deepseek-ai/dsh-llm/types`。`cordis-event-options`：用选项对象设置监听顺序。
- `cordis-associate-colon`：改用共享模型目录后，不再需要直接订阅关联的 remote 服务。参见 `dsh-client-ui-model-selection/src/client/service.ts` 与 `dsh-client-ui-renderer/src/client/scoped-slots.tsx`。
- 已核对 Agent 创建、预设启动、压缩保留键和辅助模型条目。运行插件不创建 Agent、不控制预设与压缩、不指定辅助模型；隔离脚本用当前的 `ctx.agents.create`。Chat 渲染、工作区、电脑操作、调度和存储后端不在插件接口范围内。服务商和模型增删由目录动态反映。
