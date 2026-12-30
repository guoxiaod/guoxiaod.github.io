---
title: "第 4 课：Sandbox 生命周期、Boat、租约与文件持久化"
layout: default
permalink: /rakazo/04-sandbox.html
---

# 第 4 课：Sandbox 生命周期、Boat、租约与文件持久化

[上一篇：第 3 课](/rakazo/03-pi-agent.html) | [课程目录](/rakazo/) | [下一篇：第 5 课](/rakazo/05-context-memory.html)

> 源码版本：[`74b5350a`](https://github.com/elie222/rakazo/tree/74b5350a1f6db16e5d8b495fa7d510e21c377929)。建议学习：90–120 分钟。流程图和代码摘录省略部分异常/权限分支；实验用于独立测试环境。

**学习目标**：理解 Computer 与 Provider Sandbox 的区别；掌握按需唤醒、休眠、并发租约与工作环境恢复。

## 1. 控制面与计算面

Computer 是数据库中的长期逻辑资源；providerRef 引用实际远程机器。后者可能停止、恢复、失效或被替换，前者的身份和持久化 home 不应该随之丢失。

关键源码：

| 文件 | 职责 |
|---|---|
| [`packages/adapters/src/runs/assembly/run-computer.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/assembly/run-computer.ts) | lazyRunComputer |
| [`packages/adapters/src/runs/assembly/run-assembly-capabilities.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/runs/assembly/run-assembly-capabilities.ts) | prepareRunComputer |
| [`packages/adapters/src/computers/computer-lifecycle.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/computers/computer-lifecycle.ts) | provisionComputer、replaceComputer |
| [`packages/adapters/src/computers/computer-execution-lease.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/computers/computer-execution-lease.ts) | 获取、续期、释放执行租约 |
| [`packages/adapters/src/computers/computer-idle.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/computers/computer-idle.ts) | sleepComputerIfIdle |
| [`packages/core/src/computers/computer-state.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/core/src/computers/computer-state.ts) | Computer 状态规则 |
| [`packages/adapters/src/providers/computer/boat/boat-sandbox.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/providers/computer/boat/boat-sandbox.ts) | BoatSandboxProvider |
| [`packages/adapters/src/providers/computer/boat/boat-lifecycle.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/providers/computer/boat/boat-lifecycle.ts) | BoatLifecycle |
| [`packages/adapters/src/storage/home-object-store.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/storage/home-object-store.ts) | ObjectAgentHomeStore |

## 2. Computer 状态与持久化

| 字段 | 含义 |
|---|---|
| state | 逻辑状态，默认 stopped |
| kind、providerRef | Provider 类型与远程机器引用 |
| homeKey、homeRevision、homeRevisionAt | 持久化 home 的身份和版本 |
| homeBackupPendingAt | 需要处理的备份状态 |
| homeStorageId、homeStorageRevision、homeInventory | 对象存储相关元数据 |
| homeDiskId、homeDiskProvider | 可选远程持久盘 |
| runningSince、awakeUntil | 运行和保活期限 |
| controlLeaseId、controlLeaseExpiresAt | 人工接管的相关控制权 |
| executionLeases | Run 执行租约关联 |

典型状态流（省略恢复、替换和故障细分分支）：

```mermaid
stateDiagram-v2
    [*] --> stopped
    stopped --> booting: 首次启动
    suspended --> booting: 恢复
    booting --> running: Provider就绪和必要恢复
    running --> suspending: 满足空闲及保存条件
    suspending --> suspended: 休眠成功
    suspending --> running: 保存或休眠未完成
```

注意：Computer.state 与 Boat 服务端的原生 machine/sandbox status 不应混淆。Provider 的停止、删除、快照状态和逻辑 Computer 状态之间需要适配。

## 3. 按需启动及执行租约

`prepareRunComputer()` 创建 lazyRunComputer。首次需要 Computer 的工具执行时：

1. waitForRunComputerLease 取得执行租约，校验 Run 的 fence 与 Computer 的并发状态。
2. provisionComputer 根据数据库当前状态与 providerRef 创建或恢复机器。
3. 必要时从持久化存储恢复工作环境、关联文件。
4. 执行工具并保持租约；任务结束后释放对应资源。
5. 按空闲策略安排 computer.sleep。

源码的 EXECUTION_LEASE_MS 为 5 分钟，持有者继续续约。拥有过期的旧租约不代表仍然有权修改 Computer。人工接管也需要控制权，不能与后台执行完全无约束地争用同一桌面。

## 4. Boat 的创建和恢复

BoatSandboxProvider.provision() 通过 provisionOnce 等路径决定复用/恢复现有 machine 或新建。BoatLifecycle.ensureRunnable() 读取 Provider 状态、等待 readiness、必要时 resume；对故障或远程数据丢失有恢复策略，不能将所有异常当成一次正常唤醒。

Boat 远程快照与 Rakazo home 持久化不是一回事。即使 Provider 能保存停止后的工作环境，也需要考虑机器丢失、生命周期、迁移或凭证变化。

```mermaid
sequenceDiagram
    participant R as Run Engine
    participant D as PostgreSQL
    participant B as Boat
    participant H as Home Store
    R->>D: claim Computer lease & lifecycle
    R->>B: provision / resume
    B-->>R: machine ready
    opt 必须恢复home
        R->>H: read saved revision
        H-->>R: home data
        R->>B: import workspace
    end
    R->>B: execute tool
    B-->>R: result
    R->>D: release lease
    R->>H: checkpoint if needed
    R->>B: stop when idle
    R->>D: update lifecycle state
```

## 5. Home 与文件持久化

相关实现：[`packages/adapters/src/storage/create-home-store.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/storage/create-home-store.ts)、[`packages/adapters/src/storage/home-object-store.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/storage/home-object-store.ts)、[`packages/adapters/src/storage/home-incremental.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/storage/home-incremental.ts)、[`packages/adapters/src/computers/computer-workspace.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/packages/adapters/src/computers/computer-workspace.ts)。

Home Store 可以根据部署使用本地目录、对象存储或远程持久盘等。保存不是只修改数据库状态，而要上传并确认工作环境版本；失败时需要保留未保存数据的线索，避免错误覆盖旧的有效 home。用户可下载的 Artifact 与整个 Computer home 也不是同一概念。

后台 Routine 新启动的 Computer 默认使用较短空闲期限（ROUTINE_SANDBOX_IDLE_MS 默认 60 秒）；休眠逻辑仍要检查活动租约和保存条件。

## 6. 动手实验

在测试 Computer 内创建一个无敏感内容的文件：

```bash
mkdir -p ~/rakazo-study
printf 'lesson 04\n' > ~/rakazo-study/check.txt
cat ~/rakazo-study/check.txt
```

等待符合条件的休眠后，重新让 Agent 读取文件。查询：

```sql
SELECT id, state, kind, "providerRef", "homeRevision",
       "homeRevisionAt", "homeBackupPendingAt", "awakeUntil"
FROM computers;
```

验证状态和版本变化；不要手动删除生产 machine 来测试。

```bash
pnpm exec vitest run \
  packages/adapters/src/providers/computer/boat/boat-sandbox.test.ts \
  packages/adapters/src/computers/computer-idle.test.ts \
  packages/adapters/src/storage/home-object-store.test.ts
```

结论：按需计算的核心不是把用户整个 Agent 放在沙箱里，而是控制面持久化并协调一个可恢复的计算资源。

---

[上一篇：第 3 课](/rakazo/03-pi-agent.html) | [课程目录](/rakazo/) | [下一篇：第 5 课](/rakazo/05-context-memory.html)
