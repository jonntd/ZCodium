/**
 * patch 侧内容口径对齐（bugfix：CRLF 文件 diff 显示全删 + 改动前无法重构）。
 *
 * 根因：CLI Edit/Write 工具读文件时把 CRLF 归一化成 LF（edit.ts / fs adapter
 * normalizeLineEndings），before/after 与 structuredPatch 全程 LF 口径；写盘时才按
 * detectLineEndings 还原 CRLF。扩展端读磁盘拿到的是原始 CRLF 字节，直接拿 LF 口径
 * patch 逐行校验时每行尾部 \r 对不上 → diff 呈现整文件「全删全加」，
 * reverseApplyPatches 也 fail-closed 返回 null（「改动前内容无法重构」）。
 *
 * 修复依据：扩展端所有参与 patch 校验/重构的磁盘读取统一剥 \r（LF 口径），
 * 与 CLI patch 生产口径对齐。仅用于 diff 展示面，不回写磁盘。
 */

export function normalizePatchSideContent(content: string): string {
  return content.replaceAll("\r\n", "\n");
}
