---
title: "第 11 课：生产部署、可观测性、成本与综合实践"
layout: default
permalink: /rakazo/11-production.html
---

# 第 11 课：生产部署、可观测性、成本与综合实践

[上一篇：第 10 课](/rakazo/10-modular-monorepo.html) | [课程目录](/rakazo/)

> 源码版本：[`74b5350a`](https://github.com/elie222/rakazo/tree/74b5350a1f6db16e5d8b495fa7d510e21c377929)。建议学习：120 分钟。流程图和代码摘录省略部分异常/权限分支；实验用于独立测试环境。

**学习目标**：串联前十课，把 Agent 架构变成一个可部署、可监控、可恢复的生产服务。

## 1. 生产拓扑

```mermaid
flowchart TD
    C[Browser / Desktop / Mobile] --> Edge[HTTPS / Ingress]
    Edge --> Web[Web / Reverse Proxy]
    Web --> API[API replicas]
    API --> D[(PostgreSQL)]
    Worker[Worker replicas] --> D
    D -. Notify / Leases .-> API
    D -. Notify / Leases .-> Worker
    API --> External[Models / MCP / Sandbox]
    Worker --> External
    API --> Store[Files and home storage]
    Worker --> Store
```

API 与 Worker 均可能执行 Agent Run，所以需要一致的模型、Provider、加密及存储配置。PostgreSQL 兼任业务存储、Graphile Job、租约和通知；核心系统不强制独立消息代理。对实际云端大规模部署，仍需按 DB 连接、I/O、故障域和负载设计容量。

部署参考：

- [`infra/compose/docker-compose.yml`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/infra/compose/docker-compose.yml)、[`infra/compose/docker-compose.prod.yml`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/infra/compose/docker-compose.prod.yml)
- [`docs/self-host.md`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/docs/self-host.md)、[`docs/self-host-split.md`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/docs/self-host-split.md)
- [`docs/self-host-kubernetes.md`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/docs/self-host-kubernetes.md)、[`docs/examples/kubernetes/kustomization.yaml`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/docs/examples/kubernetes/kustomization.yaml)
- [`docs/self-host-configuration.md`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/docs/self-host-configuration.md)
- [`apps/api/src/index.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/index.ts)、[`apps/worker/src/index.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/worker/src/index.ts)

Kubernetes 示例针对单节点专用 k3s 集群，不等于适用于任何现有集群的 HA Chart。不要直接应用到含已有数据的命名空间；多节点应重新设计共享存储、PostgreSQL、NetworkPolicy、故障转移和备份。

## 2. 配置及容量

| 变量 | 用途 |
|---|---|
| DATABASE_URL | 运行时登录 |
| DATABASE_MIGRATION_URL | 迁移所有者登录，仅迁移 Job |
| ENCRYPTION_KEY、ENCRYPTION_MASTER_KEYS | 加密相关密钥 |
| OBJECT_STORAGE_BUCKET、DATA_DIR | 对象存储与本地数据 |
| GRAPHILE_WORKER_CONCURRENCY | Graphile 交互工作池配置，不是 Agent 总并发数 |
| ROUTINE_SANDBOX_IDLE_MS | 后台沙箱空闲 |
| SIGNUPS_ENABLED | 公开注册控制 |
| LOG_LEVEL | 结构化日志级别 |

服务角色可以分别扩容：Web 依据入口流量、API 依据聊天和连接、Worker 依据后台 Job 与恢复、PostgreSQL 依据事务及 I/O、Sandbox 依据实际工具执行并发。模型请求配额和 Provider 的资源限制也要独立评估。

## 3. 健康检查

[`apps/api/src/http/health.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/api/src/http/health.ts) 实现 /health（liveness）、/ready（数据库 readiness 等）、受控 /internal/health（诊断）。Worker 的 [`apps/worker/src/health.ts`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/apps/worker/src/health.ts) 通过 heartbeat 文件反映 Reconciler 和 Job Host 健康。区分暂时数据库不可用与进程永久失效，避免所有 Pod 无限重启。

## 4. 可观测性

参考 [`docs/self-host-observability.md`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/docs/self-host-observability.md)。API/Worker 使用结构化日志。一次请求延迟至少可分解为：

```text
API / Auth → Run claim → Context preparation
→ first model stream → tool wait/provision/exec
→ next model stream → finalize → message delivery
```

重要日志/事件：run.first_response、run.computer、computer.requested、computer.provisioned、sandbox.start、sandbox.wait、computer.suspended、routine.coalesced、run.queue_recovered。

用 runId + attemptId 关联每次运行，区分 Run 延迟与 Provider 启动延迟；统计沙箱启动要区分 reuse/create/resume/recover，而统计 Run 应去重 runId。不要只看单一的 HTTP 最终响应时间。

## 5. 成本原则

假设 10,000 个用户，每天 2 次任务，其中 40% 使用 Computer，每次实际运行含空闲 3 分钟，30 天：

```text
按需时长 = 10000 × 2 × 0.4 × 3 × 30 / 60
         = 12,000 沙箱小时/月
全天独占 = 10000 × 24 × 30
         = 7,200,000 沙箱小时/月
```

只是理论计算时长差，不是任何 Provider 的实测费用，未计启动、最短计费、存储、共用资源、模型 Token 或控制面成本。真实定价和 SLA 要按供应商当前条款计算。架构重点是控制面和数据常驻，计算环境按需，并使用存储与 lease 实现可靠恢复。

## 6. 备份与迁移

参考 [`docs/self-host-backups.md`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/docs/self-host-backups.md)、[`docs/self-host-upgrading.md`](https://github.com/elie222/rakazo/blob/74b5350a1f6db16e5d8b495fa7d510e21c377929/docs/self-host-upgrading.md)。备份必须覆盖数据库、文件或远程对象、加密密钥；密钥独立保护。只恢复数据库不代表文件和 Secret 能正常读取。升级先备份、核对 release/migration、验证可恢复，再逐步部署。不要在生产库直接运行学习用的破坏性实验。

## 7. 毕业实验清单

- [ ] 基于固定 commit 搭建独立测试环境。
- [ ] 创建两个隔离 Space，验证 Bot、MCP 及数据库身份。
- [ ] 配置测试模型和 Sandbox Provider。
- [ ] 完成普通聊天、工具调用及文件持久化。
- [ ] 创建 Routine，确认用户离线仍能执行。
- [ ] 关闭/恢复测试 Worker，观察持久 Run、重试、租约。
- [ ] 模拟客户端断线，检查 cursor 恢复。
- [ ] 观测启动、模型、上下文、工具各段耗时。
- [ ] 使用无真实副作用工具验证失败与审批。
- [ ] 完成独立备份恢复演练。

## 8. 全课程执行链

```mermaid
flowchart TD
    U[User / Routine / External event] --> Auth[Identity + Resource scope]
    Auth --> Q[Persistent Run]
    Q --> R[RunStarter / Lease / Attempt]
    R --> P[Context + Memory + Tools]
    P --> L[Pi Agent Loop]
    L -->|Tool| T[Permission and Tool Host]
    T --> M[MCP / Internal]
    T --> S[Lazy Sandbox]
    M --> L
    S --> L
    L -->|Finish| F[Finalize]
    F --> D[(Messages / Events)]
    F --> B[Memory / Files / Delivery]
    D --> C[Realtime Client]
    Rec[Recovery / Reconciler] -.-> Q
    Rec -.-> B
```

架构复用顺序建议：多租户 Run Engine → Pi Runtime → Sandbox Provider → Routine 与恢复 → Event Stream；之后增加 Memory、MCP、Skill、团队及计费。对于任何参考实现，首先保证资源与租户权限、持久化进度及重试语义正确。

---

[上一篇：第 10 课](/rakazo/10-modular-monorepo.html) | [课程目录](/rakazo/)
