---
title: "Rakazo 源码学习课程"
layout: default
permalink: /rakazo/
---

# Rakazo 源码学习课程（11 课）

面向希望理解并实现通用多租户 AI Agent 平台的开发者。通过源码追踪、状态建模、时序图、数据库查询和实验，从用户发消息开始，逐步掌握 Run Engine、Pi Agent、Sandbox、Memory、Routine、实时同步、工具及权限，最后学习模块设计和部署运维。

**固定源码版本：[`74b5350a1f6db16e5d8b495fa7d510e21c377929`](https://github.com/elie222/rakazo/tree/74b5350a1f6db16e5d8b495fa7d510e21c377929)**

本文是对连续 11 课内容的重新整理，不是 Rakazo 官方课程，也不是聊天记录的逐字转存。以固定 commit 的源代码为依据；图示和简化代码用于教学，业务分支以源码为准。测试命令和 SQL 为学习实验，未在此文档生成过程中实际启动服务或运行完整测试。所有实验应在独立测试环境完成。

## 学习路线

| 课程 | 时间建议 | 核心问题 |
|---|---|---|
| [第 1 课：整体架构与源码地图](/rakazo/01-architecture.html) | 60–90 分钟 | 控制面如何与计算面解耦？ |
| [第 2 课：用户消息到 Run Engine 的完整流程](/rakazo/02-message-to-run.html) | 90–120 分钟 | 一条用户消息怎样成为一次可恢复的 Run？ |
| [第 3 课：Pi Agent Loop、模型调用与 Tool Calling](/rakazo/03-pi-agent.html) | 90–120 分钟 | 模型如何驱动实际工具？ |
| [第 4 课：Sandbox 生命周期、Boat、租约与文件持久化](/rakazo/04-sandbox.html) | 90–120 分钟 | 何时创建、恢复、停止沙箱，如何保留文件？ |
| [第 5 课：上下文工程、记忆、检索与 Compaction](/rakazo/05-context-memory.html) | 90–120 分钟 | 如何选择上下文、检索记忆、压缩历史？ |
| [第 6 课：Routine 定时任务、Cron、后台 Run 与失败恢复](/rakazo/06-routine.html) | 120 分钟 | 用户离线如何主动执行，失败如何恢复？ |
| [第 7 课：事件驱动架构与实时消息同步](/rakazo/07-realtime.html) | 90 分钟 | 客户端怎样无损恢复可见事件？ |
| [第 8 课：MCP、Skills、Code Mode、工具扩展与审批](/rakazo/08-tools-mcp-skills.html) | 120 分钟 | 如何授权、发现、调用外部能力？ |
| [第 9 课：多租户、权限、RLS 与数据安全](/rakazo/09-multi-tenant-security.html) | 90–120 分钟 | 如何隔离不同用户、组织和 Bot？ |
| [第 10 课：Monorepo、oRPC 与业务模块设计](/rakazo/10-modular-monorepo.html) | 90 分钟 | 如何组织模块与共享 API 契约？ |
| [第 11 课：生产部署、可观测性、成本与综合实践](/rakazo/11-production.html) | 120 分钟 | 如何部署、观察、控制成本和恢复？ |

## 建议学习环境

```bash
git clone https://github.com/elie222/rakazo.git
cd rakazo
git checkout 74b5350a1f6db16e5d8b495fa7d510e21c377929
```

按照固定版本 README 及自托管文档安装依赖，准备独立 PostgreSQL 及可用模型。若测试 Computer，再配置一个独立、无敏感数据的沙箱。带 .postgres.test.ts 的测试依赖仓库规定的 PostgreSQL 测试配置。所列 SQL 默认是只读诊断；不要在生产环境修改状态、租约或队列内部表。

## 如何阅读

- 先阅读流程图和对象职责，定位表结构，再沿文件与函数追踪。
- 点击章节中的固定 SHA 源码链接，避免因 main 分支后续修改导致定位不一致。
- GitHub 源码页面支持 Mermaid 图；本站原有的 Jekyll 主题可能只显示 Mermaid 代码块，正文也保留了流程说明。
- 每课完成实验后再进入下一课，最终完成第十一课毕业实战清单。

[开始第 1 课](/rakazo/01-architecture.html)
