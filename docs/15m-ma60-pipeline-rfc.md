# RFC: 核心观察池 15 分钟 MA60 / MA20 强弱分类独立管线

> **状态**：设计定稿（待独立后端 PR 实施）｜ **协同方**：Antigravity + Codex (`gpt-6.3-astra`, `xhigh`)

## 1. 背景与为什么不混入现有日线管线

- 现有 `backend/scripts/refresh.py` 与 `download_only.py` 仅采集全市场 5,585 只股票的首 15 分钟成交量（`09:30–09:45`），未保留全天 16 根连续 15 分钟 K 线，因此无法直接计算 `15m MA60`（需最近 ~65 根 15m K 线，约 4.1 个交易日）与 `15m MA20`。
- 若直接在每日 `chips.yml` 5,585 股流程或浏览器端逐股拉取分钟线，会触发严重请求风暴、限流风险与工作流级联超时。

## 2. 最小安全边界设计（独立模块 · 批量快照）

1. **标的上限锁定**：仅覆盖受控核心池 **100–300 只**（读取 S3 私有配置 `data/sectors/core-watchlist.json`，上限硬编码 `300`）。
2. **仅消费已完成 15 分钟 K 线**：
   - 收盘后（`15:10 CST` 独立 GitHub Actions `core-15m.yml`，不与 `chips.yml` 级联）统一拉取最近 `10` 个交易日不复权 15m K 线；
   - 增量合并到本地/S3 滚动窗口（保留最近 `80` 根已完成 15m 柱，严格剔除未收盘残柱与异常时间戳）。
3. **纯因果三分类口径**：
   - `UP_ABOVE`（**拐头向上站稳**）：`close_15m > ma60_15m` 且 `ma60_15m[t] > ma60_15m[t-4]`（最近 1 小时斜率向上）；
   - `FLAT_NEAR`（**走平贴线临界**）：`|close_15m / ma60_15m - 1| <= 0.008` 或斜率绝对值 `< 0.15%`；
   - `DOWN_PRESS`（**向下压头淘汰**）：`close_15m < ma60_15m` 且 `ma60_15m[t] < ma60_15m[t-4]`；
   - 同步计算 `above_ma20_15m` 与 `ma20_slope` 供板块内日内强弱排序。
4. **单文件批量发布 + 最小 Lambda 白名单**：
   - 仅写出单个预压缩快照 `data/sectors/15m/{dataset_id}/summary.json`（`< 80 KB`）与 `data/sectors/15m/manifest.json`；
   - 在 `deploy/auth/handler.py` 仅精确放行 1 条受 Cognito 校验的只读路径正则：
     `r'/data/sectors/15m/(?:manifest\.json|[a-f0-9]{16}/summary\.json)'`；
   - `/sectors` 按 `as_of === chipsManifest.as_of` 严格对齐融合，缺失或跨日则安全降级为“待同步”。
