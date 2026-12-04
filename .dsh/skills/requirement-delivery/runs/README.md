# runs — 需求交付留痕

每个需求一个目录：`<yyyyMMdd>-<slug>/`，内含 `00-goal.md`、`01-scope.md`、`02-tests.md`、
`03-review.md`、`04-acceptance.md`。用 `scripts/new-run.mjs` 生成，规则见
`references/artifacts.md`。

在下面追加索引行（新的在上）：

| 日期 | slug | 结论 | commit | 发布 |
|---|---|---|---|---|
