# Priority and analyzability rubric

## Priority

默认建议等级：P0 安全/数据丢失/广泛不可用；P1 核心能力严重损坏或大范围回归；P2 有明显用户影响的 Bug 或重要 Feature；P3 普通 Feature/Enhancement 或有绕过方式的局部问题；P4 轻微体验优化/一般咨询。

结合仓库现有 priority 标签/政策校准。不要把类型直接映射到优先级：Bug 不自动是 P1，Feature 不自动是 P3。用户偏好 Bug 优先体现为排查顺序，而非不看影响就给最高级。

## Analyzability

S0 无法理解意图；S1 能理解大意但核心行为/上下文缺失；S2 足以进行维护者初步判断或调查；S3 目标、范围、约束和结果清楚，足以进入具体处理。

S 等级衡量可判断性，不衡量篇幅或是否填满模板字段。
