# Batch recent PR maintenance

1. 默认取最近更新的开放 PR；保留并标识 Draft。若用户要全部状态则覆盖 closed/merged。
2. 收集标题/正文、关联 Issue、base/head、文件数、增删行、提交、CI/check、Review 和合并状态。
3. 首轮用元数据和描述做目的摘要、风险筛选；不要直接声称已完成代码审查。
4. 对选中的 PR 才读取文件列表和实际 Diff，检查测试和当前 base。
5. 搜索相似 open/closed/merged PR，区分重复、功能重叠、互补和已被实现。
6. 输出：编号、状态、目的、实际改动概述（已读 Diff 才能写）、关联 Issue、风险、测试情况、重复项、合并准备度建议。
7. 不批准、不请求修改、不合并、不关闭。
