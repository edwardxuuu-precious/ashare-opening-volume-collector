# 私有行情桶的手动清理

在仓库根目录使用安装了本项目依赖的 Python。默认只读，标准输出为 JSON，标准错误显示进度和分组汇总。

```sh
python tooling/s3_dataset_gc.py --profile dev --region us-east-1 --dry-run
```

统计口径为一次完整分页 LIST 中的当前可见对象。每个对象只计一次。目录计数按前缀及 16 位小写十六进制 ID 去重。根文件、辅助目录、保留策略覆盖项计入保护对象数。汇总中的 GiB 按字节除以 2³⁰ 计算。历史版本和删除标记不在这次 LIST 中。多页读取期间可能发生发布，先看 `active_leases` 和 `changed_controls`，任何一项非空都不能据此执行清理。

## 引用与保留范围

| 入口与消费者 | 依赖与处理 |
| --- | --- |
| `backend/server/actions_runner.py`、`cloud_worker.py`、`refresh_worker.py`、`deploy/auth/handler.py` | 保留 `data/manifest.json`、日期文件、stocks、collection-status，以及 collector 根下的 checkpoint、actions、dispatcher、refresh 状态和租约。导入、部署、探测、发布、种子、观测目录均不参加 GC。`deploy/collector/observe_daily.py` 会在历史观测中找最早基线。 |
| `backend/chips/runner.py`、`tooling/apply_chip_repairs.py` | 校准样本 `data/chips/<id>/` 整体保留。每日 manifest、status、concentration-publication、私有 state 独立固定 ID，包括 active_slot、previous_slot、嵌套路径和 quote_refresh_parent_checkpoint。模型缓存的 `_source_raw_key` 独立于发布指针。保留 full-frames、recovery、model、pools、closing-pools、limits、references、reference-*、suspension-inputs、rejected 与 universe-verified。 |
| `backend/chips/history.py`、`concentration*_runner.py` | 对保留的每日股票帧直接调用 `archive_keys`。候选包含 same_session_cached_raw_key、dataset_id 和 reused_from_generation 各自的普通与 -current-quote 路径、original_history_raw_key。保留散列别名、prior_source_raw_key 和整个命中代。repair 日期目录永不删除。回放按来源摘要查找，不能假定第一候选可用。 |
| `backend/chips/concentration_publication.py`、`tooling/chip_followup_guard.py` | 保留独立发布的 source、payload_key 与同代数据。旧版 concentration 分块仍可供 v2 验证，two 可复用已验证摘要和分块。automatic-slots、followup-repair 是防重复执行凭据。保留全部私有检查点，不扩大原有 concentration-two-v1 的生命周期。 |
| `backend/golden_projection/daily.py`、`index_sources.py` | 递归跟踪当前及历史 manifest 的 previous_dataset_id、archives 和每代 batch 的 source_dataset_id。即使根列表限制 60 项，早期快照仍可保留更老的批次。index_source_dataset_id 指向 index-snapshots，日期缓存 index-inputs 指向 index-raw，三个目录全部保留。 |
| `src/lib/video-space.ts`、`tooling/verify_chip_performance.py` | 保留冻结投影 31c3b953170dd239、历史芯片来源 b6b7196f317c4f9f、旧种子 105823211e44568a、回放基准 c9b4155a3e9c87e4。另保留 f251f47 读取的两个特殊投影目录 d570337576bcd4a5、e7f5881700000001，按独立股票帧检查其原始输入。 |
| `backend/trend_volume/daily.py`、`src/app/trend/page.tsx` | 当前及受保护 screening 的 source_dataset_id 指向芯片股票帧。独立的非 daily 研究目录保留。 |
| `backend/triangles/daily.py` | 从站点 manifest、股票清单和按日期保存的行情重建。每日 ID 保护对应 screening、bundle 和代内 manifest。 |
| `backend/golden/daily.py`、`update.py`、`annotations.py`、`deploy/auth/handler.py` | Workbench 的历史清单、人工标注历史、drawing_snapshot 与 auto_context 固定旧代。旧实现可指向芯片来源，新实现使用独立 source。标注可以不经更新租约写入，故所有工作台文件只盘点。 |
| `backend/cycle_bottom/daily.py` | manifest.version 选择 analysis，原始数据按摘要存储。发布没有独立租约，整族只盘点。 |

仅四类 daily 生成目录（chips、golden-projection、trend-volume、triangles）和 chips/raw 的已知文件布局可以进入候选。任一对象在最近 48 小时内修改，保留整代。`--min-age-hours` 可延长保护期。必须先证明没有保护路径才可回收。生成目录之外的未知键默认保留。网关允许持 ID 直接查询历史文件，离线书签或未登记的消费者无法通过 S3 自动发现。上线新固定样本或变更命名规则时先更新引用表与离线用例。

## 成本与执行边界

- screening 和 state 里的行不能还原每只股票的来源。先按代码反查尚有候选的 raw 代，再检查相关帧和模型。该代码能命中的代均已保护时跳过剩余读取。不会下载原始行情正文。保护范围较大时仍可能读取多 GiB，宜在同区域手动运行。当前 Actions 发布包和角色维持原有白名单与权限。
- 清理要单独授权，并安排所有发布、修复和人工写入暂停的维护窗口。届时显式选择 `--apply`。每次重新计算，不读旧计划。程序检查版本控制、控制文件、模型缓存、标注和六个租约，逐批复核目录成员、大小、修改时间和 ETag。Actions 用 expiresAt，其余租约用 expires。没有跨键事务，最后一次检查与删除之间仍有竞争窗口。
- 每批最多 1,000 个当前键，按 [S3 条件删除](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-deletes.html) 提交 ETag。先清理公开数据，再清理原始输入。拒绝部分成功、缺少确认或状态漂移。出现错误时以回执中的已确认数量为下界，重新只读核对，不重放旧批次。
- 不提交 VersionId。删除标记下的旧内容仍占空间。上线前应独立确认 raw 的七天非当前版本规则已部署。仅有保留最近若干版本的规则时，单次写入的对象可能一直达不到[非当前版本数量条件](https://docs.aws.amazon.com/AmazonS3/latest/userguide/intro-lifecycle-rules.html)。生命周期生效后另核对版本数量及实际账单。
