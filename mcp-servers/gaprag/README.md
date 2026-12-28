# gaprag — 本地知识库（内置 RAG MCP）

一个独立的小服务：把纯文本切块、向量化、落盘，然后以 MCP 工具的形式给 agent 检索。
**它不属于主程序的任何子系统** —— 单独一个进程、单独一个端口、单独一份数据，
主程序只在 MCP 配置里加了一条指向它的 URL。

- 管理界面（浏览器打开）：<http://127.0.0.1:3930/>
- MCP 端点（Streamable HTTP）：`http://127.0.0.1:3930/mcp`
- 数据目录：`~/.mindthegap-harness/rag`（`GAPRAG_DATA` 可改）

## 为什么分成「界面」和「MCP」两半

入库是个人工活：选文件、试切法、看切片、确认向量化。
这些动作需要一个能上传文件、能实时预览的界面，而 MCP 协议本身不承载这些
（也不用 `ui://` 那套规范）。所以：

- **预处理**：浏览器 → `/api/*`（普通 REST，JSON 传纯文本）
- **检索**：agent → `/mcp`（JSON-RPC）

两边共用 `lib/` 里同一套切分与检索代码，界面上测到的命中就是模型拿到的内容。

## 启动

```bash
node mcp-servers/gaprag/index.js
# 或指定端口 / 数据目录
GAPRAG_PORT=3930 GAPRAG_DATA=D:/rag node mcp-servers/gaprag/index.js
```

被主程序托管时（`McpServerConfig.launch`）由后端按需拉起，不需要手动启动；
此时端口占用会被 `ensureAlive()` 的探活先发现，不会重复拉进程。

## 第一次使用

1. 本机装了 ollama 的话，先拉一个 embedding 模型：

   ```bash
   ollama pull qwen3-embedding:0.6b    # 639MB，1024 维，中英都可以
   ```

   6G 显存（如 GTX 1660）建议不超过 1GB 的模型；纯 CPU 跑 0.6B 也能用，只是慢。
2. 打开 <http://127.0.0.1:3930/>，在「Embedding 模型」里确认地址/模型名，点「测试连接」。
3. 拖入文件 → 选切分方式 → 「预览切片」→ 满意后「生成 Embedding 并入库存」。
4. 在「检索测试」里输入问题，看命中分数与出处。

## MCP 工具

| 工具 | 参数 | 说明 |
|---|---|---|
| `rag_search` | `query`(必填) `topK` `score` `collection` | 语义检索，返回分数 / 来源文件 / 章节 / 原文 |
| `rag_list_collections` | — | 列出已有知识库（名字、片段数、维度、模型） |

`score` 是余弦相似度下限。`qwen3-embedding` 上强相关通常落在 0.55~0.75，
0.4 左右开始出现「同主题但不是答案」的片段，可以按需调。

## 目录

```
index.js            HTTP 服务：静态界面 + /api/* + /mcp
lib/chunk.js        两种切分策略（定长重叠 / markdown 标题）
lib/embed.js        调 ollama 或 OpenAI 兼容接口，输出归一化向量
lib/store.js        配置与知识集落盘（vectors.bin 用 Float32 连续存放）
lib/search.js       编码 query → 点积 → topK + 阈值
public/             管理界面（原生 HTML/CSS/JS，无构建）
```

## 已知取舍

- 只支持纯文本。PDF / 图片要先自己转成文本。
- 一次检索会把涉及的知识集向量全读进内存做线性扫描。几千片段没问题，
  上万片段再考虑加索引（当前没有）。
- 换 embedding 模型后旧知识集不会自动重建：维度不同会被跳过，并在结果里给出提示。
- 没有鉴权，默认只监听 `127.0.0.1`。改成 `GAPRAG_HOST=0.0.0.0` 前请自己想清楚。
