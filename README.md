# AgentHub

自托管的个人 AI Agent 上下文、产物归档与多工具统一管理底座。  
保留你原有的 Codex、Grok Build（原 Cursor）、Claude Code、OMP、Antigravity 等原生工具习惯，通过轻量化自托管服务实现**跨工具接力、不可变产物归档、只读 Git 代码状态核对、本机 Agent 自动发现按需接入，以及独立原生桌面管理端**。

> **许可协议**：AgentHub 原创代码采用 **MIT + NO CLAUDE License（MITNC-1.0 / `LicenseRef-MITNC-1.0`）**，对非排除主体授予标准 MIT 权利，明确排除 Anthropic 及其相关产品与爬取/训练管线（详见 [LICENSE](./LICENSE)）。所协同调用的第三方开源组件（`ai-memory`、`teamai-cli`）及所有 npm/Cargo 依赖均保持其各自上游开源许可不变，详见 [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md)。

---

## 核心架构

AgentHub 不重复造轮子，采用 **「`ai-memory`（跨工具记忆与交接） + `TeamAI CLI`（规则与 Skills 分发） + `AgentHub 核心`（产物归档、代码状态、安全治理与原生桌面控制台）」** 的三层解耦架构：

```mermaid
flowchart TD
    subgraph PC[本机开发电脑]
      Tools[Codex / Grok Build / OMP / Antigravity / Claude Code 等]
      AimCli[ai-memory 本机程序 & Hooks]
      TeamAi[TeamAI CLI 规则与 Skills 分发]
      AhCli[agenthub CLI + 3 工具 stdio MCP + TeamAI 治理]
      Desktop[AgentHub Desktop 原生应用 Tauri v2]
    end
    subgraph Server[自托管 NAS / Linux 服务器 Docker]
      AimSrv[ai-memory 容器：交接、项目记忆、会话记录]
      AhSrv[AgentHub 归档容器：SQLite WAL + 不可变产物 + 审计]
    end
    GitCfg[团队 / 个人 Git 配置仓库]
    Cloud[任意网盘本地目录 docs_roots]
    Web[ChatGPT / Gemini / Grok 网页版 S2 手动导入导出]

    Tools -->|自动记录 / 交接 MCP| AimCli --> AimSrv
    Tools -->|归档 / 读取 / 代码核对 MCP| AhCli --> AhSrv
    GitCfg -->|rules / skills / agents| TeamAi -->|受控分发（不碰 ai-memory）| Tools
    AhCli -->|安全基线加固 / 协议同步 / 分发编排| TeamAi
    Desktop -->|macOS 钥匙串 + REST / 只读 MCP / TeamAI 管理| AhSrv
    Desktop --> AimSrv
    Desktop --> TeamAi
    AhCli -.便携引用 main:Projects/....-> Cloud
    AhCli -.脱敏简报导出 / inbox 回流.-> Web
```

---

## 核心特性

1. **轻量单容器归档服务（`apps/server`）**
   - Node.js 22 + 内置 `node:sqlite`（WAL 模式，零原生 C++ 编译依赖，实测兼容旧内核如 Synology Linux 4.4+，无独立数据库容器，内存占用 ~65 MB）。
   - **不可变版本归档**：流式上传 + SHA-256 校验、同内容自动去重、只追加版本（`COPYFILE_EXCL` + `0400` 禁止覆盖旧版本）。
   - **安全与权限**：单所有者 + 按「工具-设备」独立签发与即时撤销的 API 密钥；Agent 密钥无法访问管理接口（`403`）；无浏览器管理台（`GET /` 返回 `404`）；所有产物响应自带不可信资料防注入信封。
   - **在线一致性热备**：SQLite `VACUUM INTO` 在线热备 + 全部产物原件复制与逐文件 SHA-256 恢复核验。

2. **本机 CLI 与 3 工具标准 stdio MCP（`apps/cli`）**
   - 仅暴露 3 个精简标准 MCP 工具，任何支持 MCP 的 Agent 即插即用：
     - `archive_artifact`：按文件路径向上推导 Git 远端（`upstream` → `origin`）或 `.ai-memory.toml` 归属项目；支持网盘便携引用（`main:Projects/...`）；离线明确报错不做本地队列。
     - `read_artifact`：支持中文两字词/分类/项目/SHA-256 检索、版本查询、下载到本机并复核 SHA-256（大文件与二进制绝不塞入聊天正文）。
     - `check_code_state`：白名单只读 Git 核对，直接探测 `origin` 确认可取回 commit、未提交改动与未推送提交，输出可直接粘贴进交接的 Markdown。
   - **TeamAI 规则分发与安全治理（`agenthub teamai`）**：
     - 统一纳管 [TeamAI CLI](https://github.com/Tencent/teamai-cli)（MIT），负责跨工具同步全局工作协议、共享规则与 Skills，与 `ai-memory` 保持职责零重叠（会话记录只归 `ai-memory`，TeamAI 不接管 `ai-memory` 的 MCP/Hook）。
     - 一键加固安全基线（`agenthub teamai harden`）：自动备份后强制设定 `updatePolicy: skip`、禁用遥测回写 `usageReport: false`、关闭 `sessions.publish`（attended/unattended 均为 `off`）及 `injectShellProfile: false`。
     - 支持目标分发工具管理（`teamai agents`）、全局协议入库（`teamai sync-protocol`）、差异预览（`teamai pull --dry-run`）、带 `ai-memory` 完整性核验的同步分发（`teamai pull`）以及 `teamai doctor` 联动自检。
   - **本机 Agent 自动扫描与按需接入（`agenthub tools`）**：自动检测本机已安装的 15+ 种 AI 工具（Codex、Grok Build、OMP、Antigravity、Claude Code、Claude Desktop、Pi、Kiro、Devin、ZCode、VS Code Copilot 等），绝不未经确认自动安装；接入前先预览变更与隐私提示、自动备份原配置、独立发密钥，已初始化 TeamAI 时自动同步纳入 `enabledAgents`，并支持一键停用卸载。
   - **全局诊断（`agenthub doctor`）**：核查协议版本、Hooks/MCP 接线、`0600` 凭据权限、网盘内是否误放 `.git`、TeamAI 安全基线与同步状态、归档服务与 `ai-memory` 健康状态。
   - **S2 云端网页版桥接（`export-brief` / `inbox`）**：为 ChatGPT / Gemini / Grok 网页版导出自动脱敏的项目 Markdown 简报（含能力边界声明与红线拦截），并将网页版产出从 `inbox/` 归档回流。

3. **原生桌面管理端（`apps/desktop`，Tauri v2 + React + TypeScript）**
   - macOS 钥匙串（Keychain）安全托管桌面管理密钥，WebView 零明文令牌；退出桌面端后服务端继续独立运行。
   - 8 个清晰视图：**项目**、**本机工具（自动发现/勾选接入）**、**TeamAI 分发（安全基线加固/协议同步/目标工具管理/预览与拉取）**、**交接（只读查看）**、**产物（支持访达原生拖拽上传与 SHA-256 校验下载）**、**云端简报（S2）**、**诊断**、**设备与密钥（含审计日志）**。

---

## 目录结构

```text
agenthub/
├── packages/contracts/   # 共享 Zod Schema、Git 远端归一化、docs_roots 便携引用、密钥/防注入守卫
├── apps/
│   ├── server/           # SQLite 归档服务 + 容器内 admin-cli
│   ├── cli/              # 本机 CLI + 3 工具 stdio MCP + TeamAI 治理 + tools 自动发现 + S2 简报 + doctor
│   └── desktop/          # Tauri v2 + React 原生桌面管理端
├── deploy/
│   ├── agenthub/         # 归档服务 Dockerfile、compose.yaml、.env.example、每日热备脚本
│   ├── ai-memory/        # ai-memory 参考 compose.yaml 与每日热备脚本
│   └── local.example.yaml# 本机 ~/.config/agenthub/local.yaml 配置模板
├── scripts/              # esbuild 打包脚本与 macOS .app 封装脚本
├── tests/                # 单元测试与全量 E2E 验收（7 组 18 项测试）
├── LICENSE               # MIT + NO CLAUDE License (MITNC-1.0)
└── THIRD_PARTY_LICENSES.md # 第三方组件（ai-memory / teamai-cli / npm / Cargo）许可声明
```

---

## 快速开始

### 1. 安装依赖、测试与构建

要求：Node.js >= 22（内置 `node:sqlite`）；构建桌面端另需 Rust 工具链。

```bash
npm install
npm run typecheck
npm test
npm run build
```

### 2. 部署服务端（Docker Compose）

```bash
# 1) 构建服务端镜像
cp dist/server.mjs dist/server.mjs.map dist/admin-cli.mjs dist/admin-cli.mjs.map deploy/agenthub/
docker build -t agenthub-archive:1.5.0 deploy/agenthub

# 2) 生成随机管理员凭据（权限 0600，切勿提交到 Git）
cp deploy/agenthub/.env.example deploy/agenthub/.env
chmod 600 deploy/agenthub/.env
# 编辑 deploy/agenthub/.env 填入由下述命令生成的随机令牌与 pepper：
docker run --rm agenthub-archive:1.5.0 node /app/admin-cli.mjs generate-secret --prefix ahadm

# 3) 启动归档容器
cd deploy/agenthub && docker compose up -d

# 4) 为每个工具与设备签发独立密钥
docker exec agenthub node /app/admin-cli.mjs key add --label cli-macbook --tool cli --device macbook --role agent
docker exec agenthub node /app/admin-cli.mjs key add --label desktop-macbook --tool desktop --device macbook --role admin
```

### 3. 配置本机 CLI 与原生桌面端（macOS）

```bash
# 复制并编辑本机配置（填入你的服务端地址与网盘目录）
mkdir -p ~/.config/agenthub
cp deploy/local.example.yaml ~/.config/agenthub/local.yaml
chmod 600 ~/.config/agenthub/local.yaml

# 扫描本机已安装的 AI Agent 并查看接入状态
node dist/cli.mjs tools scan

# 检查并加固本机 TeamAI 安全基线，同步全局协议并预览分发差异
node dist/cli.mjs teamai status
node dist/cli.mjs teamai harden
node dist/cli.mjs teamai sync-protocol --dry-run

# 构建并安装原生 macOS 应用至 ~/Applications/AgentHub Desktop.app
bash scripts/package-macos-app.sh
```

---

## 安全说明

- 服务端根令牌（`AGENTHUB_ADMIN_TOKEN` / `AGENTHUB_TOKEN_PEPPER`）仅保存在服务器 `.env`（`0600`）与你的密码管理器中，不写入日常电脑配置文件。
- 每个 AI 工具使用独立可撤销 API 密钥（`0600` 文件或 macOS 钥匙串），MCP 配置文件中不写入明文密钥。
- 请勿将 Git 仓库放入网盘同步目录；仅将文档与素材放进 `docs_roots`，并通过 `main:Projects/...` 便携引用隔离具体网盘厂商路径。

---

## 许可协议

Copyright (c) 2027 AgentHub Contributors.  
本项目原创代码采用 **MIT + NO CLAUDE License (MITNC-1.0)**（`SPDX-License-Identifier: LicenseRef-MITNC-1.0`），详见 [LICENSE](./LICENSE)。  
协同使用的第三方开源工具（`ai-memory`、`teamai-cli`）及所有上游依赖库均遵循其原始开源协议，详见 [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md)。
