# 梦蝶 · dsh-mengdie-memory

> DeepSeek Harness 的轻量级多层记忆插件：让 AI 记得你跨会话说过什么。
> 零依赖 · 本地 JSON · 字面匹配 · 可解释

## 特性

- **四层记忆**：一级为常驻注入；二、三级按关键词命中临时提升；四级为候选池。
- **字面匹配，可解释**：双字片段（bigram）+ IDF + 人工 `keys`；能说清是凭哪个词命中的。无 embedding。
- **遗忘衰减**：长期没有提到的记忆就降级、归档（艾宾浩斯式衰减）。
- **按会话隔离**：`scope` 隔开不同窗口 / 会话的记忆。
- **设置页**：增删改、星级、置顶、导出 / 导入。
- **本地数据**：`memories.json` 等几个 JSON 文件；不联网、不调模型、不花钱。
- **内置测试**：`node --test test/`，全程用临时目录，不碰真实记忆库。

## 使用前的前置条件

- 已安装 DeepSeek Harness（DSH）
- Windows（安装脚本是 `.cmd` / `.ps1`）

## 安装

1. 在 GitHub 页面点 `Code → Download ZIP`，解压整个压缩包（不要只解压一层）
2. 双击 `安装.cmd` —— 可先选 `2` 演练，再选 `1` 真正安装
3. 完全退出并重启 DSH
4. 打开 `设置 → 记忆`：看到「N 条记忆」就装好了（空库是正常的）

卸载：`卸载.cmd`（不会碰你的记忆数据）。

> 手动安装、排错：见 [README-TEST.md](README-TEST.md)

## 它怎么工作

1. 接受用户消息，用 bigram / 关键词 + IDF 进行匹配
2. 匹配后对命中条目打分（`matchScore`）
3. 决定是否临时提升 / 分层注入
4. 整理后拼成 system-reminder
5. 注入上下文

- **匹配**：bigram + IDF + 人工 `keys` → `matchScore`
- **分层**：L1 常驻；L2 / L3 命中才进；L4 候选池
- **衰减**：长期没被提到 → 降级 / 归档
- **注入**：常驻层默认最多 9 条（含 pinned）；命中后最多再临时提升 5 条；注入正文总字数上限 1500 字

## 评测

早期外部使用记录（只有计数，不含记忆正文）：

- 注入轮次：104
- 记忆库：27 条
- 命中轮次：1（约 1%）

样本只有 1 名用户、104 轮，库只有 27 条，**不足以证明效果**，只能说明插件跑通过。需要再做留出集或更大样本的评测。

## 数据与隐私

记忆全部在本地，默认目录：`~/.dsh/memory-assist/`

| 文件 | 内容 |
|---|---|
| `memories.json` | 主库 |
| `forgetful-sea.json` | 遗忘海（归档） |
| `recent.json` | 最近说过的原话（敏感，可关） |
| `stats.json` | 使用统计（只有计数） |
| `debug.log` | 调试日志 |

- **不要把 `memories.json`、`recent.json`、`debug.log` 提交到仓库**（`.gitignore` 已拦）。
- 关闭原话记录：`settings.json` 里设 `"recentLog": false`
- 导出 JSON / Markdown 默认不含 `recent.json`
- 彻底删除：`卸载.cmd` + 手动删除 `~/.dsh/memory-assist/`

## 已知限制（先看这个）

- **字面匹配，不懂语义**：换个说法可能查不到（“画图” ↔ “可视化”）
- 单机 / 单人 / 单文件：不适合群聊、多设备、并发写
- 单库建议 ≤ 1000 条（同主题合并是 O(n²)）
- 不做自动取代；状态变化（“在学” → “学完”）要人 / 模型自己判断

完整版见 [LIMITATIONS.md](LIMITATIONS.md)

## 开发

```bash
node --test test/
```

## License

MIT，见 [LICENSE](LICENSE)。
