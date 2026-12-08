/**
 * Cindy 保底压缩：统一交接重建，不改写原生历史。
 *
 * 问的只有一件事——当前任务还装不装得进约束。装得进就不动。
 * 字节预算破了（可剥的超大内联图）或 token 预算破了 → 交接重建。
 * Codex 的索引历史归原生运行时所有，不再尝试原地剥图。
 * 不确定 → 不动。
 *
 * Codex 能从本地 rollout 主动测量字节预算；Pi 只要历史里出现过图片，下一次发送前
 * 就换窗，并额外用本地原生 JSONL 的保守软上限兜底，避免 base64 内容在 token 未满时
 * 把请求体撑爆。软上限不是对供应商请求上限的猜测，真实 HTTP 413 仍触发同一恢复路径。
 * Claude 的 bytes 仍是 unknown。
 * 工具输出不作为独立一档；图片恢复交接仅保留有界的文本结果，不携带图片数据。
 * 混合型大尾巴（可剥图不足一半）有意不救，等证据再动比例阈值，不加新档。
 *
 * 切模型预检的数学仍在 assessModelSwitchContext。确认切小窗后，main 的统一
 * set-model 事务在目标压力线先走 context_rebuild，再落目标 route；不另造 handoff。
 */

export type CompressionBudgetState = 'ok' | 'violated' | 'unknown';

export type CindyCompressionAction = 'rebuild' | 'none';

export function decideCindyCompression(input: {
  local: boolean;
  bytes: CompressionBudgetState;
  tokens: CompressionBudgetState;
}): CindyCompressionAction {
  if (!input.local) return 'none';
  if (input.bytes === 'violated') return 'rebuild';
  if (input.tokens === 'violated') return 'rebuild';
  return 'none';
}
