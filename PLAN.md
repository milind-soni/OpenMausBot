# OpenMausBot 上游维护计划

目标是交付 50 个经确认仍存在、无人认领的上游 issue 修复。每项以实际代码、验证日志、上游 PR 和按报告者语言发表的原 issue 回复为验收依据。既有交付与单纯处置不计入 50 项。

- 上游为 `milind-soni/OpenMausBot`，提交用 fork `skygunner/OpenMausBot`。
- 计划位于独立检出，证据写到同级 `../evidence/`。两者均不进入修复 PR。
- 起点为上游 `main` 的 `e1cc6a290d024203be40f41928f5cf1ee3ba83b6`。每个修复分支独立从其着手时的上游 `main` 建立，提交和发布前再检查是否已修或被认领。
- 本机用 `/usr/bin/node`、pnpm 及 `$HOME/.omo/agent/bin/omo-job`。每轮遵守仓库 `AGENTS.md` 与 `/mnt/ssassd/omb-campaign/AGENTS.md` 的测试资源限制。现有 `debian-dev` 可承担兼容性验证。服务器或对话行为用 `docs/verification/README.md` 的隔离 fixture 或覆盖该流程的仓库集成测试。UI 变更按贡献指南留取前后截图。

## M0 — 建立基线与索引（已完成）

- **目标**　确认仓库和工具链，建立独立、可追踪的维护环境。
- **修改范围**　独立检出、此计划、代码图索引，以及上游 issue/PR 与现有队列的只读快照。
- **验收标准**　记录上游 SHA、共享工作区状态、活跃 fork 身份、Node/pnpm 版本、索引成功和覆盖信息。保存上游 open issue、open PR 和近期 closed PR 的可重查快照。
- **验证命令**　`git status --short --branch`、`git ls-remote origin refs/heads/main`、`gh api user --jq .login`、`/usr/bin/node --version`、`pnpm --version`、MCP `index_repository(status=true)` 与 `index_status`，以及 `gh api --paginate` 获取上游 issue 和 PR。

## M1 — 审阅与排序（首项通过）

- **目标**　建立候选池并完成第一项深度审阅。50 项名单随每批刷新，以免把旧快照当作当前认领状态。
- **修改范围**　阅读 issue 正文、评论和交叉引用，查分配状态、打开与合并的相关 PR，搜索近期提交和其他本机维护队列，再沿图谱检查实现及测试。
- **验收标准**　保存排序后的候选池及至少一项可实施目标。每个选中的 issue 在动手前须记录 issue 链接、报告者语言、认领核查、当前 main 上仍存在的依据、相关 PR 检索、拟修改路径和可执行验证。问题已修、已认领、缺少复现证据或需维护者决定时，留处置依据并换入替补。

## M2–M11 — 逐批修复与交付（每批 5 项，M2 需替换仅有诊断的 #6270）

- **目标**　M2 完成第 1–5 项、M3 完成第 6–10 项，依此递进，M11 完成第 46–50 项。每批全部验收后登记进度并开启下一批。
- **修改范围**　每项使用独立分支或工作树，修复当前根因，加入覆盖原有失效行为的回归或运行已有覆盖。相关文档、兼容性和截图随对应 PR 走。没有真实性能问题的修复用行为测试，性能修复记录前后基准。
- **验收标准**　验证相关测试、类型、lint 及适用的构建或 smoke。检查差异与源码守卫。推送 fork 的独立分支、创建上游 PR，确认 head、base 与实际 diff，并用报告者语言在原 issue 发表带 PR 和测试证据的回复。上游若中途修复或认领则重新选项。未通过的验证先调查、修复、重跑。
- **验证命令**　`$HOME/.omo/agent/bin/omo-job test -- pnpm exec vitest run <paths>`、`pnpm typecheck`、`pnpm lint`、适用时 `pnpm build` / `pnpm i18n:check` / `pnpm control:omb` 验证配方、`git diff --check origin/main...HEAD`、`gh pr view <pr> --json state,baseRefName,headRefOid,mergeable,files,url`、`gh api repos/milind-soni/OpenMausBot/issues/<issue>/comments`。

## M12 — 完整回归与最终验收（待开始）

- **目标**　以联合回归和公开交付记录确认全量结果。
- **修改范围**　隔离集成检出包含 50 项修复或对应已合并提交。检查所有 PR head 和 CI、回复语言与链接、合并或冲突状态，复核 diff、死代码、测试和文档，清理本任务启动的临时进程与多余检出。
- **验收标准**　有 50 个唯一 issue 与对应可查验的 PR 和原 issue 回复；全套回归、build、typecheck、lint 通过；检查产物和已知限制均记录，所有阶段证据可查。未满足时保留进行中状态。
- **验证命令**　`$HOME/.omo/agent/bin/omo-job test -- pnpm test`（如单次套件超时，按 `docs/ci.md` 完整跑所有 Linux 分片及 `pnpm broker:test`、`pnpm test:electron`、`pnpm test:packaged-server`）、`pnpm typecheck`、`pnpm lint`、`pnpm i18n:check`、`pnpm build`、`git diff --check`、`git status --short`、`gh pr checks <pr>` 及逐项查验 API。

## 进度与证据

- M1 首筛剩 846 项，已对相关 PR 的正文、分支和标题、既有队列及本机分支建交叉索引。`typecheck` / `lint` 基线均通过。
- ✅ #3216 → PR #7874（基于 upstream `e1cc6a290d`，12 文件，659 测试 + 类型、lint、i18n、build、pre-push 绿，MERGEABLE，英文 issue 回复已验证）。证据 `../evidence/pr-3216.md`、`../evidence/3216-regression.log`、`../evidence/3216-build.log`、截图 `../evidence/3216-shots/` 及 issue comment。
- ⚠️ #6270 → PR #7875：信号退出诊断改善已交付并通过测试，但报告者反复遭遇退出的原因尚不明；该 PR 仅改善错误信息，不计为修复原问题。证据 `../evidence/6270-final-tests.log`。
- ✅ #6913 → PR #7876（opt-in GPT-Live standby，19 文件；fake-GPT-Live e2e 验证请求 payload、设置持久化、pause/resume、委派答复、会话复用、idle hang-up；相关测试、类型、i18n、pre-push 绿，MERGEABLE，英文 issue 回复已发）。证据 `../evidence/pr-6913.md`、issue comment、待 CI 绿。
- ✅ #7867 → PR #7877：修复已推送并确认 MERGEABLE，28 测试、typecheck、lint、pre-push 通过；前后双主题截图已加入 PR，issue 回复已修正。证据 `../evidence/7867-regression.log`、`../evidence/7867-shots/`。
- ✅ #6463 → PR #7878：修复交接路径后已推送并恢复 ready，MERGEABLE；隔离回归 67 项通过，普通房间图片与 ACP 图片各 1 项通过，typecheck/lint/pre-push 通过。未用真实 Antigravity 账号做端到端测试，已在 issue 说明。日志 `../evidence/6463-regression.log`、`../evidence/6463-room-mention.log`、`../evidence/6463-acp.log`。
- ✅ #4436 → PR #7879：已更正无效代理建议和地址表，PR 恢复 ready 且 MERGEABLE；94 项 gate/policy/notice 测试、typecheck/lint/pre-push 通过，issue 回复已更新。仅改善诊断，未实测 Clash。证据 `../evidence/4436-regression.log`。
- ✅ #5961 → PR #7880：原无关修改已由独立基线上的真实 goal slot 和历史面板替换；单提交、80 项测试、typecheck/lint/i18n/pre-push 通过，含 2400 条消息后的历史及私有会话授权；双主题截图已加入，MERGEABLE，英文回复已更正。证据 `../evidence/5961-clean-regression.log`、`../evidence/5961-shots/`。

- ✅ #1000 → PR #7882：sidebar 会话预览；105 项测试、typecheck、lint、i18n、pre-push 通过，双主题截图已加入，MERGEABLE，英文 issue 回复已发。证据 `../evidence/1000-regression.log`、`../evidence/1000-shots/`。

- ✅ #6659 → PR #7883：本地 skill 文件夹导入；179 项定向测试、6 项 Electron 读取和 IPC 测试、typecheck/lint/i18n/build:server/pre-push 通过，双主题截图已加入，MERGEABLE，英文 issue 回复已更新。模拟了原生对话框，未实测操作系统对话框。

- ✅ #5628 → PR #7885：Page 文字高亮、100 points、计数和清除；45 项定向测试、6 项词汇检查、Chromium 选区回归、typecheck/lint/i18n/pre-push 通过，附双主题截图，MERGEABLE，英文 issue 回复已发。日志 `../evidence/5628-regression.log`、`../evidence/5628-browser.log`。

- ✅ #6519 → PR #7887：侧栏当前会话强调恢复为 Advanced 设置中的可选蓝色样式，默认保持灰色；持久化偏好、类型、lint、i18n、sidebar/inbox/settings 测试通过，MERGEABLE，英文 issue 回复已发。

- 当前已提交 12 个 PR；其中 #6270 仅改善诊断，暂计 11/50。M2 已完成。M3 候选 #6253、#7793、#7456 仍待 implementation。
- M2 替补 **#6519**（英文）：issue 仍开放、无人分配、无认领评论与活跃同题 PR。#6111 引入蓝色强调，#6425 已恢复灰色为默认，当前 main 无启用开关。范围是 Settings → Appearance 的 Advanced 布局区、本地偏好、侧栏当前会话的视觉样式。验收覆盖默认灰色、切换与刷新持久化、当前会话强调以及键盘焦点；跑 sidebar/settings 定向 Vitest、typecheck、lint、i18n、前后双主题浏览器截图及 GitHub 检查。

- ✅ #5181 → PR #7892：定时运行的显式 Local VM 在引擎启动前认领并等待 Cua 就绪；覆盖 shared/per-bot/pool、停止 VM 唤醒、工作目录写入、缺失挂载和启动失败；201 项 VM 测试、5 项定时回归、2 项就绪检查、typecheck/lint/build/source guards 通过，MERGEABLE，英文 issue 回复已发。证据 `../evidence/5181-isolated-full.log`、`../evidence/5181-source-guards.log`。
- ✅ #6519 → PR #7887：侧栏当前会话强调恢复为 Advanced 设置中的可选蓝色样式，默认保持灰色；持久化偏好、类型、lint、i18n、sidebar/inbox/settings 测试通过，MERGEABLE，英文 issue 回复已发。证据 `../evidence/6519-verified-head.log`。
- 当前已提交 12 个 PR；其中 #6270 仅改善诊断，暂计 11/50。M2 已完成。M3 候选 #6253、#7793、#7456、#5412、#5615、#5999、#2479、#4657、#7855、#7854、#7806、#7372、#7803、#7889、#7643、#7186、#7315、#7153、#7623 仍待 implementation；其中 #7662/#7190/#7543 已有 open/merged PR，不重复认领。所有 12 个 PR 均为 MERGEABLE，Vercel 预览因权限限制仍失败。"oldString">
- 当前已提交 12 个 PR；其中 #6270 仅改善诊断，暂计 11/50。M2 已完成。M3 候选 #6253、#7793、#7456、#5412、#5615、#5999、#2479、#4657、#7855、#7854、#7806、#7372、#7803、#7889、#7643、#7186、#7315、#7153、#7623 仍待 implementation；其中 #7662/#7190/#7543 已有 open/merged PR，不重复认领。"oldString">
- ✅ #5181 → PR #7892：定时运行的显式 Local VM 在引擎启动前认领并等待 Cua 就绪；覆盖 shared/per-bot/pool、停止 VM 唤醒、工作目录写入、缺失挂载和启动失败；200 项 VM 测试、5 项定时回归、2 项就绪检查、typecheck/lint/build/source guards 通过，MERGEABLE，英文 issue 回复已发。证据 `../evidence/5181-final-regression.log`、`../evidence/5181-source-guards.log`。"path">
/mnt/ssassd/omb-campaign/opencode-50-20261128/repo/PLAN.md

## M3 — 第 6–10 项（已有交付；随 M2 替补一并复核）

下一批候选（来自 triage 报告，已验证 open、unassigned、无活跃 PR）：

- **#6659** 已提交 PR #7883，见上方证据；日志 `../evidence/6659-regression.log`、`../evidence/6659-picker-ipc.log`。
- **#5628** 已提交 PR #7885，见上方证据；日志 `../evidence/5628-regression.log`、`../evidence/5628-browser.log`。
- **#1000** 已提交 PR #7882，见上方证据。