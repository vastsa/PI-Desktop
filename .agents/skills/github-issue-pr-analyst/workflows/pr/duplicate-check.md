# PR duplicate / overlap check

搜索 open、closed、merged PR 和相关 Issue。按以下维度比较：
- 目标用户问题与关联 Issue；
- 实际修改文件/模块/符号；
- Diff 的行为语义与实现策略；
- 边界处理、状态行为和验收标准；
- 测试覆盖；
- PR 状态、合并提交和当前 base。

分类：`EXACT_DUPLICATE`、`FUNCTIONAL_OVERLAP`、`COMPLEMENTARY`、`SUPERSEDED`、`UNRELATED`、`UNCERTAIN`。

两个 PR 修改同一个文件不等于重复。Closed 未合并不等于已实现。Merged 也不代表当前 base 已包含，需核实分支/提交关系或当前代码。
