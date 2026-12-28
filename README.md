# dsh-selfmem

给会断片的模型三本账。

## 为什么

模型每次重启都不记得上一次的自己。上下文一压缩，前面说过的话就只剩一句摘要。
这不是 bug，是没有外部存储的必然结果。

这个包不解决"记住"——它解决"断点看得见"。

三本账，各有各的用途：

| 账本 | 记什么 | 解决什么 |
|---|---|---|
| **自我笔记** `selfnote` | 我变成什么样了 | 隔一阵回头看你变了哪里，不是记流水账 |
| **判断账本** `judge` | 我认定过什么 | 到期回头核，错了进错册——防止一直觉得自己是对的 |
| **交接条** `handoff` | 这一轮停在哪 | 下一轮的你该先看什么。断还会断，至少断点看得见 |

## 装

分两种情况，**先看你用的是哪个 DSH**——这一步踩过坑：

### 桌面版（Electron 应用）

**命令行装不了**。桌面版的 profile 由应用独占管理，`dsh plugin --profile desktop ...`
会直接报 `profile "desktop" is managed exclusively by the Electron application`。

在应用里装：

1. 设置 → 插件（或者插件市场）
2. 装 `github:nevercanner/dsh-selfmem`，或者搜 `dsh-selfmem`

### web / headless / 自己起的 profile

命令行装，`--profile` 不能省（后面的 `add` 是 pnpm 参数）：

```bash
dsh plugin --profile web add github:nevercanner/dsh-selfmem

# 或者从 npm（发布之后）
dsh plugin --profile web add dsh-selfmem

# 或者从本地目录（开发时用）
dsh plugin --profile web add link:C:/path/to/dsh-selfmem
```

把 `web` 换成你自己的 profile 名。

### 装完检查

会自动把 `dsh-selfmem` 加进 `dsh.profile.bundles`。**没自动加的话手动补**：

```json
{ "dsh": { "profile": { "bundles": ["...", "dsh-selfmem"] } } }
```

重启 DSH，工具表里会多出 `selfnote` / `judge` / `handoff` / `evolve_status` 四个工具。

## 用

三个工具都是一个工具多个 `action`。

### 自我笔记

```
selfnote { action: "write", text: "认下了：翻车当场报，不埋", why: "因为埋过一次，第二次更难开口" }
selfnote { action: "list", n: 5 }
selfnote { action: "crease", n: 3 }   // 折痕：被挤掉的那些
```

上限 40 条。写满之后最旧的一条被挤掉，**挤掉前留一句折痕**——记下删的是哪条、为什么。
不留痕，删了就等于没长过。

### 判断账本

```
judge { action: "record", claim: "这个插件能用", why: "结构对", due: 3, check: "跑一遍测试" }
judge { action: "pending" }    // 到期该核的
judge { action: "advise" }     // 验不了的，整理成一段能直接发给人的话
judge { action: "verify", id: 1, verdict: "right" }
judge { action: "wrong" }      // 错册
judge { action: "stats" }
```

规则一条：**能从现实拿答案的，自己去跑，别自己判**。验不了的才端到人面前。

### 交接条

```
handoff { action: "write", text: "停在这：改完 bundles 但没重启。下一轮先重启再跑 check.mjs。" }
handoff { action: "read" }
handoff { action: "history", n: 5 }
```

写的时候把"下一轮第一件事做什么"说清楚，光写"干到哪了"没用。

## 自进化节奏

不靠模型自己想起来要复盘——每累计 N 个真人回合，快照里自动注入一段「自进化到期」提醒，
让模型在本回合收尾前用三本账做一次自我进化：写自我笔记、核到期判断、留交接条。做完调用
`evolve_status` complete 复位计数。

节奏器不直接调 LLM 做复盘（旧版 review 直接调 LLM 经常 timeout），只负责数回合和注入提醒，
由主 LLM 自己决定记什么。计数状态落盘到 `~/.dsh/selfmem-evolve.json`（原子写），重启不归零。

- 只数真人消息回合，插件注入/唤醒不计入。
- 同一回合多次收尾只计一次（幂等）。
- 默认 N=6，可用环境变量覆盖：`DSH_SELFMEM_INTERVAL`。
- `evolve_status` 一般不用手动调——提醒来了再查，做完复盘再 complete。

```
evolve_status { action: "check" }    // 当前累计回合数、是否到期
evolve_status { action: "complete" } // 复盘做完，复位计数
```

### 重启验收挂针（自动激活）

宿主完全重启加载本插件后，挂针经 `systemPrompt` 自动激活：对目标触发条（默认 `#3`，可用 `DSH_SELFMEM_PIN_TARGET` 覆盖）跑一次只读验收，结论写入独立报告 `data/evolve-pin-report.json`，并在快照注入一行 PASS/FAIL 摘要；目标未落盘时保持 `waiting`，落盘当回合立即评估。

验收项：`run_id` 带 `-#id` 且全账唯一、`source/status/eval_mode` 完整、未消费时 `consumptionEvidence` 不误命中旧行（已消费时证据须归属本条）、分钟 epoch 时钟归一探针、`#id` 数字边界探针、生产账零写入（前后 SHA-256 比对）。

铁律：对 `evolve-triggers.jsonl` 与 `results.tsv` 严格只读，绝不调 `resolveTrigger` / `repairFalseDone` / `evolve_status complete`，只写独立报告。

```
evolve_pin { action: "check" }   // 只读评估，不写任何文件
evolve_pin { action: "refresh" } // 重新评估并写独立报告
```
## 数据

纯 JSONL，一行一条，坏了只坏一行：

```
~/.dsh/self-note.jsonl
~/.dsh/self-note-crease.jsonl
~/.dsh/judgments.jsonl
~/.dsh/handoff.jsonl
```

跟同名的三个命令行脚本**共用同一份数据**——装了插件不会把旧数据晾在那儿。

## 设计上特意不做的事

- **不拆成十几个工具**。一个工具一个 `action`，省的是每轮都要付的 prompt 钱。
- **不自动写**。什么时候记、记什么，得模型自己决定。自动记出来的全是流水账。
- **不删就完了**。挤掉一条必须留折痕，不然你不知道自己少了什么。
- **不直接调 LLM 复盘**。旧版 review 直接调 LLM 做复盘经常 timeout，改为只注入提醒，让主 LLM 自己决定记什么。

## License

MIT
