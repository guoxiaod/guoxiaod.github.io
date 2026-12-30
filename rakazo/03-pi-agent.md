---
title: "第 3 课：Pi Agent Loop、模型调用与 Tool Calling"
layout: default
permalink: /rakazo/03-pi-agent.html
---

# 第三课：Pi Agent Loop 与工具执行原理

[上一篇：第 2 课](/rakazo/02-message-to-run.html) | [课程目录](/rakazo/) | [下一篇：第 4 课](/rakazo/04-sandbox.html)

本课继续使用上一课固定的版本：

- Rakazo：[74b5350a](https://github.com/elie222/rakazo/tree/74b5350a1f6db16e5d8b495fa7d510e21c377929)
- Pi Agent Core：[v1.7.0](https://github.com/earendil-works/pi/tree/v1.7.0/packages/agent)
- Pi AI：[v1.7.0](https://github.com/earendil-works/pi/tree/v1.7.0/packages/ai)

> 建议学习：90–120 分钟。本课以之前核对的 Rakazo 固定 commit 与对应 Pi 版本为依据。流程图和伪代码为教学简化，部分异常、权限和并发分支未展开；动手实验尚未实际运行验证。

Rakazo 的 [packages/adapters/package.json](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/package.json) 中，该版本依赖以下两个库：

```json
{
  "@earendil-works/pi-agent-core": "1.7.0",
  "@earendil-works/pi-ai": "1.7.0"
}
```

本课不仅会阅读 Rakazo 源码，还会进入对应版本的 Pi 源码，研究真正的 Agent Loop 是怎么实现的。

**学习目标**：

- 理解 Rakazo 与 Pi Agent Core、Pi AI 之间的边界。
- 追踪一次模型调用、Tool Call、Tool Result 和下一轮推理的完整流程。
- 理解逻辑消息历史与实际模型请求上下文之间的区别。
- 研究工具权限、审批、幂等和串并行执行机制。
- 搞清楚 Sandbox 在什么时机启动，以及如何执行命令。
- 理解 Checkpoint 与可恢复 Agent Loop 的关系。

## 一、首先理解 Rakazo、Pi Agent 和 Pi AI 的关系

这是理解本课最重要的前提。

```mermaid
flowchart TD
    R["Rakazo Run Engine<br/>业务层、生命周期、分布式调度"]
    P["Rakazo PiAgentRuntime<br/>工具注册、模型回退、Checkpoint、Steering"]
    A["Pi Agent Core<br/>消息状态、Agent Loop、工具调用及结果回填"]
    I["Pi AI<br/>Provider 协议适配、流式解析、Token 用量"]
    R --> P --> A --> I
    I --> O[OpenAI]
    I --> H[Anthropic]
    I --> G[Gemini]
```

| 组件 | 解决的问题 | 主要职责 |
|---|---|---|
| Rakazo Run Engine | 如何管理和可靠执行用户任务 | Run、Attempt、Lease；用户权限、工具审批；上下文准备、状态持久化、沙箱管理和客户端事件 |
| PiAgentRuntime | 如何把 Rakazo 的业务能力交给 Pi | Tool 注册及执行回调、模型选择与异常恢复、Checkpoint、Steering、上下文策略与事件转换 |
| Pi Agent Core | 如何驱动模型进行多轮工具调用 | 管理 Agent 状态与消息、调用模型、识别并执行 Tool Call、将 Tool Result 加入上下文、决定继续还是结束循环 |
| Pi AI | 如何与不同大模型供应商通信 | Provider 协议适配、流式响应解析、Tool Call 数据格式转换、Token 使用量 |

**Rakazo 并没有从零实现 Agent Loop，而是在 Pi Agent Core 外面构建了一套完整的、可持久化的 Agent 执行系统。**

这也是为什么你未来可以保留 Rakazo 的任务管理、沙箱、记忆等基础设施，并考虑替换 Agent Runtime。

---

# 第一部分：真正的 Agent Loop 如何实现

## 二、Rakazo 如何启动一个 Pi Agent？

上一课我们已经追踪到：

```text
createRunExecutor()
  └── continueRun()
        ├── claimRunAttempt()
        ├── assembleRunTurn()
        └── runModelTurn()
```

在 [run-model-turn.ts:141–154](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/turn/run-model-turn.ts#L141-L154) 中，Rakazo 构建 `AgentRunRequest`，再调用：

```typescript
deps.runtime.run(request, context)
```

这里的 `request` 包含模型、历史消息、系统指令、工具定义、工具执行回调、Steering 回调等信息。

接下来进入 [PiAgentRuntime.run()](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/pi/pi-runtime.ts#L143-L171)。

它返回的是一个 **AsyncIterableIterator（异步迭代器）**，而不是一次性返回最终文本的 Promise。

这有两个好处：

- Pi Agent 可以不断产生模型与工具执行事件。
- Rakazo Run Executor 可以一边消费事件、一边保存进度并向客户端推送结果。

### 2.1 创建 Agent 对象

源码：[pi-runtime.ts:653–774](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/pi/pi-runtime.ts#L653-L774)。

Rakazo 创建 Pi Agent 时，最值得关注的是以下几个配置项：

| 配置项 | 作用 |
|---|---|
| `sessionId` | 根据 Thread、Bot 建立会话标识 |
| `streamFn` | 自定义模型调用入口 |
| `getApiKey` | 获取当前模型凭据 |
| `finishTurn` | 工具批次结束后的处理 |
| `prepareNextTurnWithContext` | 下一轮模型调用前调整上下文 |
| `steeringMode` | 设置引导消息的处理方式 |
| `initialState` | 初始模型、System Prompt、Tools、History |

为了便于理解，可以将初始化过程简化为：

```typescript
// 教学伪代码，省略实际参数

const agent = new Agent({
    initialState: {
        systemPrompt,
        model,
        tools,
        messages: history
    },

    streamFn: customModelStream,

    finishTurn: saveCheckpointAndCheckStop,

    prepareNextTurnWithContext: loadNewSteering
});

await agent.prompt(userPrompt);
```

这说明，Rakazo 通过 Pi 提供的扩展接口，深入控制 Agent 每一轮的行为，而不是简单地使用一个黑盒 Agent SDK。

## 三、进入 Pi Agent Core 源码

真正的 Agent Loop 位于 Pi 自己的仓库：

[packages/agent/src/agent-loop.ts](https://github.com/earendil-works/pi/blob/v1.7.0/packages/agent/src/agent-loop.ts)

该文件是第三课最重要的源码。

### 3.1 从 `agent.prompt()` 到 `runLoop()`

```mermaid
flowchart TD
    A["agent.prompt()：接收用户输入"]
    B["runPromptMessages()：将输入转换成 AgentMessage"]
    C["runAgentLoop()：将新消息加入当前上下文"]
    D["runLoop()：正式进入模型与工具调用循环"]
    A --> B --> C --> D
```

源码位置：

- [agent.ts:380–420](https://github.com/earendil-works/pi/blob/v1.7.0/packages/agent/src/agent.ts#L380-L420)：`prompt()` 和 `continue()`。
- [agent-loop.ts:111–159](https://github.com/earendil-works/pi/blob/v1.7.0/packages/agent/src/agent-loop.ts#L111-L159)：初始化 Loop。
- [agent-loop.ts:172–330](https://github.com/earendil-works/pi/blob/v1.7.0/packages/agent/src/agent-loop.ts#L172-L330)：核心循环。

### 3.2 Pi Agent 为什么有两层循环？

阅读源码后可以发现，Pi 的 Agent Loop 并非只有一个简单的 `while`，而是存在内外两层循环。

- **内层循环**：执行模型请求、Tool Calls、Tool Results，以及在任务期间到达的 Steering 消息。
- **外层循环**：在 Agent 原本准备退出时，检查是否还有 Follow-up 或明确的继续执行指令。

```mermaid
flowchart TD
    A[开始 Agent Run] --> B[准备上下文及引导消息]
    B --> C[请求大模型]
    C --> D{模型是否正常返回}
    D -->|否| X[结束或进入错误处理]
    D -->|是| E{存在 Tool Calls}
    E -->|是| F[执行工具批次]
    F --> G[将 Tool Results 加入上下文]
    E -->|否| H[finishTurn 回调]
    G --> H
    H --> I{要求立即结束}
    I -->|是| Z[agent_end]
    I -->|否| J{还有工具延续或 Steering}
    J -->|是| B
    J -->|否| K{Follow-up 或继续指令}
    K -->|是| B
    K -->|否| Z
```

核心代码可以抽象成以下逻辑：

```typescript
// 教学伪代码：实际源码使用两层循环及事件回调。

while (stillHasWork) {

    const response = await callLLM(context);

    context.messages.push(response);

    const calls = getToolCalls(response);

    if (calls.length > 0) {
        const results = await executeTools(calls);
        context.messages.push(...results);
    }

    // 处理结束条件、Steering、Follow-up
    stillHasWork = shouldContinue(...);
}
```

这就是 Agent 的核心机制，实际上并不神秘。

**Agent Loop 本质是一个由大模型输出驱动的循环执行器。**

大模型决定下一步需要做什么，Agent Runtime 负责执行、回填结果和维护循环。

---

# 第二部分：大模型调用与上下文变化

## 四、大模型究竟是如何被调用的？

在 Pi 的 [streamAssistantResponse()](https://github.com/earendil-works/pi/blob/v1.7.0/packages/agent/src/agent-loop.ts#L390-L463) 中，主要执行：

1. 获取当前上下文。
2. 应用可选的上下文转换。
3. 将 AgentMessage 转换成适合 LLM 的 Message。
4. 获取 API Key。
5. 调用 `streamFunction()`。
6. 消费返回的流式事件。
7. 将 AssistantMessage 放入当前上下文。

但是，Rakazo 创建 Pi Agent 时覆盖了默认的 `streamFn`，所以模型请求会重新进入 Rakazo 的模型适配层。

完整调用链如下：

```mermaid
flowchart TD
    A["Pi：streamAssistantResponse()<br/>准备本轮模型输入"]
    B["Rakazo：streamFn()<br/>进入自定义模型请求"]
    C["fallbackAwareModelStream()<br/>候选模型与失败恢复"]
    D["reliableModelStream()<br/>超时、连接、流式可靠性"]
    E["prepareContext()<br/>计算上下文预算并处理历史"]
    F["observedPiStream()<br/>计量及模型请求观测"]
    G["Pi AI：models.streamSimple()<br/>选择具体 Provider 协议"]
    H["LLM API<br/>真正发送网络请求"]
    A --> B --> C --> D --> E --> F --> G --> H
```

对应源码：

| 文件 | 关注点 |
|---|---|
| [pi-runtime.ts:428–522](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/pi/pi-runtime.ts#L428-L522) | 流式调用及上下文准备 |
| [pi-runtime-fallback.ts:268](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/pi/pi-runtime-fallback.ts#L268) | 模型失败及回退策略 |
| [pi-runtime-stream.ts:331–383](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/pi/stream/pi-runtime-stream.ts#L331-L383) | 请求超时与流式监控 |
| [pi-usage.ts:608–641](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/pi/usage/pi-usage.ts#L608-L641) | 调用 Pi AI 并记录用量 |
| [Pi AI models.ts:958–977](https://github.com/earendil-works/pi/blob/v1.7.0/packages/ai/src/models.ts#L958-L977) | 分发给具体 API 实现 |

例如使用 OpenAI Chat Completions 兼容接口时，最终进入 Pi AI 的 [openai-completions.ts](https://github.com/earendil-works/pi/blob/v1.7.0/packages/ai/src/api/openai-completions.ts#L297)，调用 `client.chat.completions.create()`。

如果你想接入国产 OpenAI 兼容大模型，主要研究的是模型配置及 Provider 这一层，而不是直接修改 `runLoop()`。

## 五、一次 Tool Call 如何改变上下文？

假设你向 Rakazo 提出一个明确需要执行计算的任务：

> 使用 Python 实际计算 1 到 100 的和，并告诉我执行结果。

下面模拟一次典型的 `shell` 工具执行路径。实际模型也可能选择其他可用工具。

### 步骤 1：首次模型请求

| Role | Content |
|---|---|
| system | Bot 指令、可用能力与工具声明 |
| user | 使用 Python 实际计算 1 到 100 的和 |

模型此时只有任务要求及可用工具，还没有真实计算结果。

### 步骤 2：模型返回 Tool Call

| Role | Content |
|---|---|
| system | Bot 指令与工具声明 |
| user | 使用 Python 实际计算 1 到 100 的和 |
| assistant | Tool Call：shell，ID 为 call_001 |

工具参数示例：

```json
{
  "name": "shell",
  "id": "call_001",
  "arguments": {
    "command": "python3 -c 'print(sum(range(1, 101)))'"
  }
}
```

大模型生成结构化工具调用。它自己并不执行 Python。

### 步骤 3：工具结果回填

| Role | Content |
|---|---|
| system | Bot 指令与工具声明 |
| user | 使用 Python 实际计算 1 到 100 的和 |
| assistant | Tool Call：shell（call_001） |
| toolResult | Tool Call ID：call_001；stdout：5050；stderr：空；退出码：0 |

工具结果的逻辑结构示例：

```json
{
  "toolCallId": "call_001",
  "stdout": "5050",
  "stderr": "",
  "code": 0
}
```

Rakazo 真实执行命令，Pi 将 ToolResultMessage 加入上下文，准备下一次模型请求。

### 步骤 4：第二次模型返回

| Role | Content |
|---|---|
| system | Bot 指令与工具声明 |
| user | 使用 Python 实际计算 1 到 100 的和 |
| assistant | Tool Call：shell（call_001） |
| toolResult | stdout：5050，code：0 |
| assistant | Python 执行成功，1 到 100 的和为 5050。 |

模型根据真实工具结果生成答案。本轮没有新工具调用，若没有额外任务则结束。

```mermaid
flowchart TD
    A["首次模型请求：System + User"]
    B["模型返回 Assistant Tool Call"]
    C["执行 shell 并获取结果：5050"]
    D["加入 ToolResultMessage"]
    E["第二次模型请求：历史 + 调用 + 结果"]
    F["生成最终回答"]
    A --> B --> C --> D --> E --> F
```

以上为教学简化的逻辑消息序列，不等同于具体 Provider 发出的完整 JSON。在 Pi 中，System Prompt 与工具定义也可能作为单独的上下文字段，而非普通消息。

最关键的设计是 **Tool Call ID 与 Tool Result ID 必须正确关联**。

在 Pi 内部，工具结果采用 `role: "toolResult"`；通过 Pi AI 的协议适配层发送给 OpenAI Chat Completions 时，则转换为 `role: "tool"` 并携带 `tool_call_id`。

因此，大模型能够知道某一条工具结果对应的是之前哪一次工具请求。

## 六、每次都要把全部上下文发送给模型吗？

这是之前研究 Hermes 时非常关心的上下文增长问题。

在一个 Run 内，Pi 的逻辑消息历史确实随着工具调用不断增长。但 Rakazo 在每次模型调用之前还有一层上下文策略。

```mermaid
flowchart TD
    A["Agent 内部逻辑历史<br/>系统指令、用户消息、历轮模型输出、工具结果"]
    B["createRuntimeContextPolicy()<br/>按模型容量、策略、缓存、工具结果大小准备上下文"]
    C["真正发给 Provider 的上下文<br/>经过选择、缩减与保护的上下文"]
    A --> B --> C
```

例如，上下文策略可能选择相关历史、缩减长工具结果，并保护当前请求；实际保留量取决于策略。

Rakazo 定义了四种上下文策略，基础默认值为 `retrieval`。

| 策略 | 基本思路 |
|---|---|
| `current` | 较少干预当前上下文，作为诊断基线 |
| `retrieval` | 使用检索能力补充必要历史 |
| `snapshots` | 对历史采用快照式处理 |
| `cache-aware` | 兼顾上下文容量及 Prompt Cache 复用 |

实际策略还可能根据模型缓存能力、显式设置及恢复场景调整，而不是所有模型都固定使用 `retrieval`。

源码：

- [agent-runtime.ts:177–178](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapter-kit/src/agent-runtime.ts#L177-L178)
- [runtime-context.ts](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/context/runtime-context.ts)

因此要区分三个不同概念：

- 数据库中保存的会话历史。
- 当前 Pi Agent 的内部消息状态。
- 某一次真正提交给大模型的上下文。

**三个东西并不完全相同。** 后面的上下文管理课程再详细分析这一层。

---

# 第三部分：Tool Calling 与工具执行

## 七、Rakazo 的工具是如何注册到 Pi 中的？

Rakazo 自己定义的工具不能直接交给 Pi，需要先进行适配。

源码：[pi-runtime-tools.ts:114–182](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/pi/tools/pi-runtime-tools.ts#L114-L182)。

主要流程：

```mermaid
flowchart TD
    A["ConnectorTool[]"]
    B["prepareAgentTools()"]
    C["bindAgentTools()"]
    D["toAgentTool()"]
    E["AgentTool[]"]
    F["new Agent：initialState.tools"]
    A --> B --> C --> D --> E --> F
```

`toAgentTool()` 将 Rakazo 的工具定义转换成 Pi Agent 能识别的结构。

每个 AgentTool 主要具有以下属性：

| 属性 | 作用 |
|---|---|
| `name` | 模型调用的工具名称 |
| `description` | 告诉模型工具的用途 |
| `parameters` | 参数 JSON Schema |
| `prepareArguments` | 参数预处理 |
| `executionMode` | 工具执行顺序约束 |
| `execute` | 实际工具执行函数 |

这意味着模型只能看到工具名、说明和参数结构等信息，而真正的 JavaScript 执行函数仍然在 Rakazo 服务端。

### 7.1 工具很多时怎么办？

假设用户连接了 20 个 MCP Server，每个提供 30 个工具，那么可能有 600 个工具。

如果每次都把 600 个工具完整的 JSON Schema 发送给模型，Token 消耗会变得非常大。

Rakazo 为此采用了工具分组与延迟发现机制。

```mermaid
flowchart TD
    A[全部可用工具]
    A --> B["Listed Tools<br/>直接暴露给模型"]
    A --> C["Deferred Tools<br/>按需发现"]
    B --> D[模型直接调用]
    C --> E[find_tool 发现]
    E --> F[use_tool 等机制执行]
```

- **Listed Tools**：直接暴露给模型，模型可以直接调用。
- **Deferred Tools**：延迟发现的工具，根据任务通过 `find_tool` 发现，再通过 `use_tool` 等机制执行。

这个机制类似一个工具检索层，可以控制模型每轮请求中工具定义的体积。

相关实现也在 `prepareAgentTools()` 和 `bindAgentTools()` 中。

## 八、模型发出 Tool Call 后，如何真正执行？

这一部分是 Rakazo Agent 执行框架最核心的源码。

首先在 Pi Agent Core 内部：

[agent-loop.ts:708–766](https://github.com/earendil-works/pi/blob/v1.7.0/packages/agent/src/agent-loop.ts#L708-L766)

`prepareToolCall()` 完成：

1. 查找模型请求的工具。
2. 检查是否已经取消。
3. 预处理工具参数。
4. 验证参数是否符合 Schema。
5. 执行可选的 `beforeToolCall` Hook。

之后，[executePreparedToolCall()](https://github.com/earendil-works/pi/blob/v1.7.0/packages/agent/src/agent-loop.ts#L824-L860) 调用已注册的：

```typescript
tool.execute(toolCallId, args, signal, onUpdate)
```

而这个 `execute()` 方法，实际上正是 Rakazo 在 `toAgentTool()` 中构建的适配函数。

### 完整调用链

```mermaid
flowchart TD
    A["Pi：executeToolCalls()<br/>识别工具调用批次"]
    B["Pi：prepareToolCall()<br/>查找工具、验证参数"]
    C["Pi：executePreparedToolCall()<br/>调用工具 execute 方法"]
    D["Rakazo：AgentTool.execute()<br/>记录调用、预算、Checkpoint"]
    E["request.executeTool()<br/>回调进入 Run 执行框架"]
    F["applyTool()<br/>工具请求预处理"]
    G["dispatchTimedTool()<br/>权限与能力检查"]
    H["gateToolCall()<br/>审批、幂等与执行状态"]
    I["toolHandler()<br/>具体工具业务实现"]
    A --> B --> C --> D --> E --> F --> G --> H --> I
```

核心源码：

- [pi-runtime-tools.ts:384–627](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/pi/tools/pi-runtime-tools.ts#L384-L627)
- [run-model-turn.ts:510–518](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/turn/run-model-turn.ts#L510-L518)
- [run-tools.ts:149–193](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/tools/run-tools.ts#L149-L193)
- [run-tools.ts:408–480](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/tools/run-tools.ts#L408-L480)

请特别关注 `run-model-turn.ts` 中注入的 `executeTool` 回调。

**它是 Pi Agent Core 与 Rakazo 业务执行框架之间最重要的连接点。**

像 `ask_user`、`find_tool` 等特殊工具，可以在 Pi 适配层直接处理，并不一定经过完整的 `applyTool()` 链路。

## 九、`gateToolCall()`：为什么不能直接执行工具？

如果直接相信大模型的工具调用，可能产生严重的问题，例如重复发送邮件、执行未经授权的操作，或者因为进程重启重复提交同一笔业务请求。

所以 Rakazo 在工具执行之前加入了 Gate。

源码：[run-tool-gate.ts](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/tools/run-tool-gate.ts)。

```mermaid
flowchart TD
    A["gateToolCall()"]
    B["工具权限与参数检查<br/>判断是否需要审批<br/>生成 Effect 幂等键<br/>查询是否已执行<br/>必要时进行自动审查"]
    A --> B
    B --> C["允许执行：调用真实 Handler"]
    B --> D["等待审批：暂停 Run"]
    B --> E["拒绝执行：返回拒绝信息"]
    B --> F["已执行过：返回已保存的结果"]
```

其中一个重要的数据库表是 `external_effects`。

如果需要持久化工具的外部影响，Rakazo 可以通过该表记录工具请求、审批状态、执行结果及幂等键。

相关函数：

| 函数 | 作用 |
|---|---|
| `recordEffect()` | 记录工具操作 |
| `claimEffect()` | 争抢具体操作的执行权 |
| `completeEffect()` | 保存操作结果 |
| `resolveDuplicateEffectGate()` | 判断重复调用如何处理 |

源码：[run-effects.ts](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/lifecycle/run-effects.ts)。

并不是所有只读工具都需要创建 Effect 记录。

而对于结果不确定的外部操作，Rakazo 会尝试恢复或者将其标记为不确定，而不是无条件再次执行。

## 十、多个 Tool Call 是串行还是并行？

实际源码中的答案是：**两种都支持。**

Pi Agent Core 默认并行执行同一批工具调用。但如果批次中的任意一个工具被设置为 `executionMode: "sequential"`，该批次会按照顺序执行。

假设同一个工具批次中，Tool A 耗时 4 秒，Tool B 耗时 6 秒，Tool C 耗时 2 秒：

| 执行模式 | Tool A | Tool B | Tool C | 总耗时 |
|---|---|---|---|---|
| 并行 | 0–4 秒 | 0–6 秒 | 0–2 秒 | 6 秒 |
| 串行 | 0–4 秒 | 4–10 秒 | 10–12 秒 | 12 秒 |

```text
并行
时间（秒） 0         4     6
Tool A    ████████
Tool B    ████████████
Tool C    ████

串行
时间（秒） 0         4           10  12
Tool A    ████████
Tool B            ████████████
Tool C                        ████
```

示意耗时，不包含模型请求及其他处理时间。

- **并行执行**适合彼此独立的任务，例如同时读取多个数据源。
- **串行执行**适合有先后依赖、审批要求或可能相互干扰的工具。

Rakazo 中决定工具是否需要顺序执行的是：

[pi-runtime-tool-order.ts:26–37](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/pi/tools/pi-runtime-tool-order.ts#L26-L37)。

例如：

- 定时任务创建及修改工具。
- `remember`。
- `request_secret`。
- 部分浏览器及桌面操作。
- 需要审批的工具。
- 非发现类的 Connector 工具。

为什么要这样做？

假设模型在同一次响应中提出两个操作：先修改一个定时任务，再查询定时任务列表。如果同时执行，查询可能在修改完成之前返回旧数据。

Pi 的具体调度实现可以查看 [executeToolCalls()](https://github.com/earendil-works/pi/blob/v1.7.0/packages/agent/src/agent-loop.ts#L518-L659)。

---

# 第四部分：Sandbox 是何时启动的？

## 十一、深入分析 `shell` 工具

这一节对之前考虑使用 Boat、无影等沙箱供应商尤其重要。

仍然以这个工具调用为例：

```json
{
  "name": "shell",
  "arguments": {
    "command": "python3 -c 'print(sum(range(1, 101)))'"
  }
}
```

通过前面介绍的全部 Tool 执行链路后，最终进入：

[packages/adapters/src/runs/tools/run-tools-computer.ts:602](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/tools/run-tools-computer.ts#L602)。

`computerTools.shell()` 的核心步骤是：

1. 解析命令及工作目录。
2. 加载命令所需的环境变量。
3. 标记工作空间可能发生变化。
4. 创建命令开始执行的事件。
5. 获取 Computer。
6. 调用 Sandbox Provider 执行命令。
7. 消费 stdout、stderr、退出码等信息。
8. 保存结果，返回给 Pi Agent。

最关键的两次调用是：

```typescript
const computer = await ctx.computer.get("tool", name);
```

以及：

```typescript
deps.sandbox.execute(computer, request, context)
```

### 11.1 沙箱懒启动机制

`ctx.computer.get()` 背后对应：

[run-assembly-capabilities.ts:294–355](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/assembly/run-assembly-capabilities.ts#L294-L355)。

这里通过 [lazyRunComputer()](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/assembly/run-computer.ts#L75-L106) 创建按需启动逻辑。

```mermaid
flowchart TD
    A[模型请求 shell 工具]
    B[权限及审批校验通过]
    C["ctx.computer.get()"]
    D{本次 Run 已取得 Computer}
    A --> B --> C --> D
    D -->|是| E[复用 Computer，无需重复启动]
    D -->|否| F[取得 Computer Lease]
    F --> G["provisionComputer()：启动或恢复"]
    E --> H["SandboxProvider.execute()"]
    G --> H
```

这里需要注意，Computer 最终可能是已在运行的环境、暂停后恢复的环境，也可能是一个新创建的沙箱。

这些情况都由：

[computer-lifecycle.ts:140](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/computers/computer-lifecycle.ts#L140)

中的 `provisionComputer()` 负责处理。

如果需要创建新环境或者恢复工作空间，它还会调用持久化存储相关组件进行文件恢复。

## 十二、Boat 和 Docker 实际调用有什么区别？

Rakazo 的统一接口屏蔽了不同沙箱供应商的具体实现。

```mermaid
flowchart TD
    P["Rakazo SandboxProvider<br/>provision / prepare / execute"]
    P --> D[Docker]
    P --> B[Boat]
    D --> DH[Docker Supervisor HTTP]
    DH --> DC[Docker Container]
    B --> BA[Boat Command API]
    BA --> BS[Boat Sandbox]
```

### Docker 实现

源码：[docker-sandbox.ts:305–358](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/providers/computer/docker/docker-sandbox.ts#L305-L358)。

实际调用 Docker Supervisor 的 HTTP 接口：

```text
POST /computers/{computerId}/exec
```

并通过 NDJSON 流或普通 JSON 消费命令执行结果。

### Boat 实现

源码：

- [boat-sandbox.ts:244–338](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/providers/computer/boat/boat-sandbox.ts#L244-L338)：启动或恢复沙箱。
- [boat-sandbox.ts:486–543](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/providers/computer/boat/boat-sandbox.ts#L486-L543)：执行命令。

主要通过 `ensureRunnable()` 恢复现有环境；必要时通过 `client.create()` 创建新的沙箱。

命令执行则调用 `commands.runCommand()`，将供应商返回的信息转换为 Rakazo 统一的 `ProcessEvent`。

**可以看出，Pi Agent 根本不需要知道底层是 Docker，还是 Boat。**

也就是说，如果未来你想替换为自己的微虚拟机集群，主要修改的是 Sandbox Provider 与生命周期适配，而不是模型调用或 Agent Loop。

---

# 第五部分：Agent 如何保持可恢复性？

## 十三、工具执行前后如何保存 Checkpoint？

核心源码：[pi-runtime.ts:776–811](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/pi/pi-runtime.ts#L776-L811)。

Rakazo 在工具执行前捕获当前的执行状态，并在适当的时机持久化。

特别是在一个完整的工具批次执行完毕、准备下一次模型请求之前，`finishTurn` 会根据状态产生 Checkpoint 事件，并等待 Executor 处理之后再继续。

```mermaid
flowchart TD
    A["第一次模型请求：生成 Tool Call"]
    B["captureCheckpoint()：捕获执行前状态"]
    C["执行 Tool：必要时持久化 ExternalEffect"]
    D["完整工具批次完成：结果已加入上下文"]
    E["finishTurn()：发出 checkpoint 事件"]
    F["Executor 保存 Checkpoint：可恢复位置"]
    G["下一次模型请求"]
    A --> B --> C --> D --> E --> F --> G
```

具体过程：

1. 第一次模型请求，模型生成 Tool Call。
2. 通过 `captureCheckpoint()` 捕获可保存的执行前状态。
3. 执行 Tool，必要时持久化 ExternalEffect。
4. 完整工具批次完成，工具结果已进入 Agent 上下文。
5. `finishTurn()` 产生 checkpoint 事件，Executor 保存可恢复状态。
6. 发起下一次模型请求；如果进程崩溃，可尽量从保存的位置重新继续。

这里有两种不同的恢复机制：

| 恢复机制 | 职责 |
|---|---|
| Runtime Checkpoint | 恢复 Agent 消息、模型状态以及工具执行位置 |
| ExternalEffect | 判断业务副作用是否已经发生、是否需要重新执行 |

这也是第二课 Lease + Fence 机制为什么还不够的原因。

Lease + Fence 可以解决哪个进程有权执行 Run 的问题，而 Checkpoint 与 Effect 才负责解决从哪里继续、已经执行过哪些操作的问题。

## 十四、Agent Loop 何时会结束？

以下情况可能导致 Agent Loop 结束或暂停：

| 场景 | 处理方式 |
|---|---|
| 模型正常回答且无待处理工具 | 正常结束 |
| `ask_user` | 暂停并等待用户回答 |
| 请求审批 | 保存状态，等待审批 |
| `request_takeover` | 等待用户接管 Computer |
| 用户主动停止 | 中止请求或工具执行 |
| 模型调用失败 | 回退、重试或失败结束 |
| 工具调用超出预算 | 拒绝继续调用或引导模型收尾 |

值得注意的是，当前源码中 `MAX_TOOL_CALLS_PER_TURN` 未设置或被设置为 `0` 时，表示不限制该可配置的工具调用次数上限。

源码：[pi-runtime-tools.ts:80–88](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runtime/pi/tools/pi-runtime-tools.ts#L80-L88)。

如果以后将 Rakazo 商业化，建议关注这个限制，以及任务级 Token、费用、执行时长和沙箱使用量的控制，不能仅仅依靠模型自行结束任务。

---

# 六、完整工具执行时序图

```mermaid
sequenceDiagram
    participant R as RunExecutor
    participant A as Pi Agent
    participant M as LLM
    participant T as Tool Dispatcher
    participant D as Database
    participant S as Sandbox

    R->>A: runtime.run(request)
    A->>M: Prompt + History + Tools
    M-->>A: AssistantMessage with ToolCall
    A->>A: Validate arguments
    A->>T: executeTool(name, args, id)
    T->>D: Check permissions and effects
    alt Tool needs computer
        T->>D: Acquire Computer Lease
        T->>S: Provision or resume
        T->>S: Execute command
        S-->>T: stdout / stderr / exit code
    else Other available tool
        T->>T: Execute selected handler
    end
    T->>D: Save result where required
    T-->>A: AgentToolResult
    A->>A: Append ToolResultMessage
    A->>R: Checkpoint event
    R->>D: Save runtime checkpoint
    R-->>A: Resume next step
    A->>M: Updated context with result
    M-->>A: Final text
    A-->>R: Text and done events
    R->>D: Finalize Run
```

这就是第三课的完整主要流程。

这里的异步事件通道和 `executeTool()` 回调是两条不同的交互链路：前者负责向 Run Executor 报告执行进度，后者负责实际发起工具执行并返回结果。

---

# 七、动手实验：不消耗真实大模型 Token 学习 Agent Loop

Rakazo 仓库本身已经提供了非常适合源码学习的离线测试。

本课推荐的测试：

[packages/testkit/src/runtime/pi-offline.test.ts:405–490](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/testkit/src/runtime/pi-offline.test.ts#L405-L490)。

它使用真实 PiAgentRuntime 和模拟模型服务器，而不是调用付费 LLM API。

实验应在独立的开发环境进行，先确认源码仍然处于第二课固定的版本：

```bash
git rev-parse HEAD
# 预期：74b5350a1f6db16e5d8b495fa7d510e21c377929
```

## 实验一：观察一次完整的 Tool Calling

该测试模拟以下过程：

```mermaid
flowchart TD
    A["用户请求：Save hello to notes.txt."]
    B["第一次模拟 LLM 响应：write_file"]
    C["测试工具实际写入临时文件：notes.txt"]
    D["Tool Result：path=notes.txt, bytes=6"]
    E["第二次模拟 LLM 响应：Saved notes.txt."]
    A --> B --> C --> D --> E
```

第一次模拟模型请求的工具调用为：

```text
write_file(path="notes.txt", content="hello\n")
```

工具写入的文件包含 `hello` 和换行符（共 6 字节），结果为：

```json
{
  "path": "notes.txt",
  "bytes": 6
}
```

在安装好 Rakazo 对应版本的开发依赖后，可以运行：

```bash
pnpm exec vitest run \
  packages/testkit/src/runtime/pi-offline.test.ts \
  -t "assembles fragmented tool arguments"
```

这个测试能够验证：

- Tool Call 参数被分片返回时，能正确组合。
- 工具被执行一次。
- 工具结果被加入第二次模型请求。
- Tool Call ID 保持正确对应。
- Agent 返回最终答案。

注意，这个实验注入了测试用 `executeTool` 回调，因此测试的是 Pi Runtime 与工具执行接口，并非完整的生产沙箱路径。

## 实验二：观察工具失败后模型如何继续

```bash
pnpm exec vitest run \
  packages/testkit/src/runtime/pi-offline.test.ts \
  -t "returns tool failure"
```

这个测试故意让文件写入工具抛出错误，然后检查模型是否获得真实失败信息。

你会发现，Tool Call 失败并不一定意味着 Run 失败：Agent 可以改用其他合理方法，或者向用户说明操作失败。

也可以运行整个离线测试文件，查看所有用例：

```bash
pnpm exec vitest run packages/testkit/src/runtime/pi-offline.test.ts
```

## 实验三：给源码添加断点

如果你使用 VS Code 或其他 TypeScript 调试工具，建议依次添加以下断点：

| 顺序 | 断点位置 |
|---|---|
| 1 | `PiAgentRuntime.runEvents()` |
| 2 | Pi `runLoop()` |
| 3 | Pi `streamAssistantResponse()` |
| 4 | Pi `executePreparedToolCall()` |
| 5 | Rakazo `toAgentTool()` 内的 `execute` |
| 6 | `applyTool()` |
| 7 | `gateToolCall()` |
| 8 | `computerTools.shell()` |
| 9 | `SandboxProvider.execute()` |
| 10 | `consumeRunEvents()` |

前五个断点适合离线测试。后五个则建议在实际 Rakazo 服务中使用。

重点观察以下变量：

```text
request.prompt
request.history
request.tools
agent.state.messages
toolCall
executionId
toolResults
ctx.runId
ctx.computer
```

尤其要对比 `agent.state.messages` 在每次工具执行前后的变化。

## 补充实验：观察真实 Computer 调用与事件

这一项保留原有博客第三课中的实践内容，用于补充离线测试不能验证的生产工具链路。在独立测试环境中执行两条任务：

- “解释什么是 Cron，不调用工具。”
- “在测试 Computer 内运行 date 并告诉我结果。”

获取各自 Run ID，在测试数据库中执行只读 SQL：

```sql
SELECT seq, type, "runId", "createdAt"
FROM events
WHERE "runId" = 'YOUR_RUN_ID'
ORDER BY seq;
```

对比工具调用事件（例如 `agent.tool.called`）、沙箱启动情况、最终回复和模型轮次。不要使用真实的外部写操作进行重试实验。

---

# 八、本课学习测试

先独立思考，再展开答案。

### 1. 真正实现模型和工具循环的是哪个组件？

- A. Rakazo RunExecutor
- B. Pi Agent Core
- C. Sandbox Provider

<details markdown="1">
<summary>查看答案与解析</summary>

**答案：B. Pi Agent Core。**

Rakazo 负责可靠调度和执行环境，Pi Agent Core 实现 Agent Loop。

</details>

### 2. 模型返回 shell Tool Call 后，Python 在哪里执行？

- A. LLM Provider
- B. Pi AI 客户端
- C. Rakazo 管理的 Computer 环境

<details markdown="1">
<summary>查看答案与解析</summary>

**答案：C. Rakazo 管理的 Computer 环境。**

shell 经过 Rakazo 工具分发后，由 Sandbox Provider 执行。

</details>

### 3. 在同一批 Tool Calls 中，若存在一个要求 sequential 的工具，Pi 如何执行？

- A. 整个批次串行
- B. 仍然全部并行
- C. 忽略该工具

<details markdown="1">
<summary>查看答案与解析</summary>

**答案：A. 整个批次串行。**

Pi v1.7.0 会让整个工具批次顺序执行。

</details>

### 4. 为什么需要 Tool Call ID？

- A. 确定模型价格
- B. 将工具结果关联到对应的调用
- C. 确定沙箱大小

<details markdown="1">
<summary>查看答案与解析</summary>

**答案：B. 将工具结果关联到对应的调用。**

模型需要知道每条 Tool Result 是哪个 Tool Call 的执行结果。

</details>

### 5. 如果修改 Boat 为自研沙箱，主要重写哪一层？

- A. Pi Agent Loop
- B. 模型的 Prompt
- C. Sandbox Provider 适配层

<details markdown="1">
<summary>查看答案与解析</summary>

**答案：C. Sandbox Provider 适配层。**

Agent Loop 和 Sandbox Provider 存在明确的抽象边界。

</details>

---

# 九、本课总结

如果把整个 Rakazo Agent 系统进行简化，可以归纳为五个核心部件：

| 部件 | 职责 | 实现 |
|---|---|---|
| Scheduler | 什么时候执行 | Rakazo |
| Executor | 谁来执行、如何恢复 | Rakazo |
| Agent Loop | 下一步做什么 | Pi Agent + LLM |
| Tool Dispatcher | 如何安全执行工具 | Rakazo |
| Computer | 在哪里执行计算任务 | Sandbox Provider |

对以后自行改造 Rakazo 而言，建议优先掌握 `PiAgentRuntime`、`applyTool()`、`gateToolCall()` 和 `SandboxProvider` 之间的接口边界。

理解这些边界之后，你就能判断一个功能应该修改 Agent Runtime、工具系统、模型供应商，还是沙箱运行环境。

本课依据之前核对的 Rakazo `74b5350a` 和对应 Pi `v1.7.0` 整理；上下文示例、流程图和时序图为教学简化版本，所列实验尚未在运行环境中实际执行。

## 第四课预告：Sandbox 生命周期与文件持久化

下一课将继续详细研究：

- Computer 数据库模型与状态机。
- 沙箱创建、恢复、空闲停止。
- Boat 与其他 Provider 的生命周期差异。
- 并发租约、文件同步、对象存储及工作空间持久化。

---

[上一篇：第 2 课](/rakazo/02-message-to-run.html) | [课程目录](/rakazo/) | [下一篇：第 4 课](/rakazo/04-sandbox.html)
