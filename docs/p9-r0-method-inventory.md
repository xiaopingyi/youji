# P9 R0：${manifest.methods.length} 方法盘点

- 方法总数：301
- 命名冲突：0
- 分类规则：streaming > binary（download/upload/attachment）> write（POST/PUT/PATCH/DELETE）> read

| 域 | read | write | stream | binary | 合计 |
|---|---:|---:|---:|---:|---:|
| agent | 3 | 7 | 0 | 1 | 11 |
| agents | 2 | 4 | 0 | 0 | 6 |
| approvals | 0 | 1 | 0 | 0 | 1 |
| attachments | 0 | 0 | 0 | 2 | 2 |
| audit-logs | 3 | 0 | 0 | 0 | 3 |
| config-plans | 2 | 1 | 0 | 0 | 3 |
| context-refs | 1 | 0 | 0 | 0 | 1 |
| evaluations | 2 | 0 | 0 | 0 | 2 |
| extensions | 1 | 0 | 0 | 0 | 1 |
| file-checkpoints | 1 | 1 | 0 | 0 | 2 |
| knowledge | 1 | 3 | 0 | 0 | 4 |
| library | 2 | 4 | 0 | 0 | 6 |
| models | 1 | 0 | 0 | 0 | 1 |
| needs-me | 1 | 0 | 0 | 0 | 1 |
| notifications | 3 | 8 | 0 | 0 | 11 |
| ops | 43 | 61 | 0 | 0 | 104 |
| runs | 5 | 6 | 1 | 0 | 12 |
| scheduled-tasks | 2 | 4 | 0 | 0 | 6 |
| sessions | 9 | 13 | 0 | 2 | 24 |
| settings | 21 | 60 | 0 | 0 | 81 |
| skill-presets | 1 | 1 | 0 | 0 | 2 |
| tools | 1 | 0 | 0 | 0 | 1 |
| usage | 2 | 0 | 0 | 0 | 2 |
| workspaces | 4 | 10 | 0 | 0 | 14 |

## 命名冲突处理

- 已通过“最长公共前缀 + 差异后缀”规则消歧，当前 0 冲突。

## R1 第一批 Service

- sessions：list/get/messages（已接）
- runs：list/get/active/history/cancel（下一批）
- approvals：list/decision（下一批）
