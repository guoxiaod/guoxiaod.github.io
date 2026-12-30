---
title: "第 3 课：Pi Agent Loop、模型调用与 Tool Calling"
layout: default
permalink: /rakazo/03-pi-agent.html
---

# 第 3 课：Pi Agent Loop、模型调用与 Tool Calling

[上一篇：第 2 课](/rakazo/02-message-to-run.html) | [课程目录](/rakazo/) | [下一篇：第 4 课](/rakazo/04-sandbox.html)

> 源码版本：[`74b5350a`](https://github.com/elie222/rakazo/tree/74b5350a1f6db16e5d8b495fa7d510e21c377929)。建议学习：90–120 分钟。流程图和代码摘录省略部分异常/权限分支；实验用于独立测试环境。

**学习目标**：理解模型并不会直接执行命令，真正的执行由 Agent Runtime、Tool Host 和 Provider 负责。

## 1. 从 Run Engine 到 Pi Runtime

| 文件 | 重点 |
|---|---|
| [`packages/adapters/src/runs/assembly/run-assembly.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/assembly/run-assembly.ts) | `assembleRunTurn` |
| [`packages/adapters/src/runs/assembly/run-assembly-context.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/assembly/run-assembly-context.ts) | `buildTurnPrompt`、`createRunContext` |
| [`packages/adapters/src/runs/assembly/run-assembly-capabilities.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/assembly/run-assembly-capabilities.ts) | 模型、Computer 与能力配置 |
| [`packages/adapters/src/runs/turn/run-model-turn.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/turn/run-model-turn.ts) | `runModelTurn` |
| [`packages/adapters/src/runtime/pi/pi-runtime.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/pi/pi-runtime.ts) | `PiAgentRuntime implements AgentRuntime` |
| [`packages/adapters/src/runtime/pi/pi-runtime-turn.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/pi/pi-runtime-turn.ts) | `preparePiTurn` |
| [`packages/adapters/src/runtime/pi/stream/pi-runtime-stream.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/pi/stream/pi-runtime-stream.ts) | 模型流事件 |
| [`packages/adapters/src/runtime/pi/tools/pi-runtime-tools.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/pi/tools/pi-runtime-tools.ts) | 工具定义与执行桥接 |
| [`packages/adapters/src/runtime/pi/models/pi-models.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/pi/models/pi-models.ts) | 模型描述及 Pi 适配 |

Rakazo 使用 Pi 的 Agent 库和模型适配层。Runtime 创建 Agent，提供本地上下文、模型能力、工具、回调和取消信号。Pi Agent 负责多轮对话推进；Rakazo 负责租户、Run 生命周期、权限、工具实现、记录及恢复。

## 2. Agent Loop 原理

```mermaid
flowchart TD
    A[组装System Prompt / History / User Task / Tools] --> B[LLM Stream]
    B --> C{模型输出Tool Call?}
    C -->|是| D[校验工具及参数]
    D --> E[执行Tool Host / Provider]
    E --> F[Tool Result进入上下文]
    F --> B
    C -->|否| G[终止或等待用户]
    G --> H[持久化结果]
```

模型输出的是结构化调用请求（工具名、参数、调用标识），而不是执行命令的权限本身。Runtime 调用工具后，将结果作为与调用对应的 tool result 返回模型，模型继续推理。

例如用户要求统计一个文件的行数。模型看到 terminal 相关工具后请求执行，Tool Host 根据租户、工具权限与 Computer 租约执行，只将必要结果返回。一次用户任务可以包含多次模型请求和工具执行，不能把单次 LLM Call 等同于 Run。

## 3. 关键过程

- 模型选择：run-assembly-capabilities 解析 Bot / Run 级别模型选择、凭证及 Thinking 设置；固定模型记录与运行时选择需区分。
- 上下文组装：buildTurnPrompt 将任务、必要的历史、记忆、环境提示和授权工具组合起来。
- 工具调用：内置工具、MCP 和 Computer 走不同实现，但模型面对的是统一工具定义。
- 流事件：模型文字、工具活动和阶段进度由 Run 层转成可见状态和 Thread 事件，不保证每个原始 token 对应一条持久 Message。
- 副作用：外部写入可以记录 ExternalEffect，使用幂等键、认领和完成状态；参见第 8 课。
- 终止：成功结算、暂时失败、等待输入、审批或接管是不同的 Run 路径。

```mermaid
sequenceDiagram
    participant R as Run Engine
    participant P as Pi Agent
    participant L as Model
    participant T as Tool Host
    participant S as Computer
    R->>P: prepare turn
    P->>L: Context + Tool Schema
    L-->>P: Tool call
    P->>T: validate and execute
    opt Computer tool
        T->>S: acquire and provision on demand
        S-->>T: command result
    end
    T-->>P: Tool result
    P->>L: append result and continue
    L-->>P: Final response
    P-->>R: Output / events
```

## 4. 沙箱是在哪里启动的？

[`packages/adapters/src/runs/assembly/run-computer.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/assembly/run-computer.ts) 的 lazyRunComputer 缓存首次启动 Promise。准备 Computer 能力并不等价于启动远程机器。需要 Computer 的工具第一次调用 get() 时，才通过 [`packages/adapters/src/runs/assembly/run-assembly-capabilities.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/assembly/run-assembly-capabilities.ts) 中的逻辑认领计算租约并 provisionComputer。

不使用 Computer 的对话、MCP 请求、文字提醒往往可以完全不启动沙箱。

## 5. 动手实验

执行两条任务：“解释什么是 Cron，不调用工具”和“在测试 Computer 内运行 date 并告诉我结果”。

在测试 DB 中查询两条 Run 的事件：

```sql
SELECT seq, type, "runId", "createdAt"
FROM events WHERE "runId" = 'YOUR_RUN_ID'
ORDER BY seq;
```

观察 agent.tool.called 等记录，比较沙箱启动情况、最终回复和模型轮次。不要使用真实外部写操作进行重试实验。

```bash
pnpm exec vitest run packages/testkit/src/runtime/pi-offline.test.ts
```

进一步阅读 [`docs/code-mode.md`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/docs/code-mode.md)，第 8 课将讨论用脚本组织工具调用。

---

[上一篇：第 2 课](/rakazo/02-message-to-run.html) | [课程目录](/rakazo/) | [下一篇：第 4 课](/rakazo/04-sandbox.html)
