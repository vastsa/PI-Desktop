---
name: ds-components
description: 复用：插入已有实例或按要求把选中内容提取为组件时加载。
---
1. 查 components 和目标元素的 source，对照结构、文案槽与状态。只改文案时保持实例边界，避免影响其他画布。
2. 匹配则用 design_component 的 insert。用户明确要提取且无匹配时，选单一静态根，用 extract；动态内容先说明限制。
3. 用返回的 ID 复查组件目录或实例。区分「已提取」「已插入」与「尚未绑定」；不自动建库。
