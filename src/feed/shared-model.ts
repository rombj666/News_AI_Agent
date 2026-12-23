// 「共享」的 AI 调用：生成推荐流卡片、翻译标题。不属于任何一个用户，
// 但一样先写预留记录再调用，所以受数据库全站月度上限、频率和并发限制。
import type { Database } from '../db/database.js';
import type { LanguageModel } from '../domain/ports.js';
import { LUNA_MODEL } from '../config/index.js';
import { recordUsageInTransaction } from '../usage/ledger.js';
import { estimateLunaCost, LUNA_TEXT_RATES } from '../usage/pricing.js';
import { ModelError } from '../ai/openai.js';
import { modelInputBound } from '../ai/metered.js';
import { providerAdmissionCode } from '../usage/admission.js';
import { untilAborted } from '../jobs/deadline.js';

export type SharedJobType = 'feed_card' | 'feed_translation';

export async function runSharedModel<T>(collector: Database, model: LanguageModel, request: {
  operationId: string; jobType: SharedJobType; instructions: string; context: string; schema: Record<string, unknown>;
  maxInputTokens: number; maxOutputTokens: number; timeoutMs?: number; now: Date; parse: (value: unknown) => T;
}): Promise<T> {
  if (model.model !== LUNA_MODEL) throw new ModelError('MODEL_NOT_ALLOWED');
  if (modelInputBound(request.instructions, request.context, request.schema) > request.maxInputTokens) throw new ModelError('INPUT_TOKEN_LIMIT');
  const timeoutMs = Math.min(request.timeoutMs ?? 45000, 55000);
  const reserve = BigInt(request.maxInputTokens) * 250n + BigInt(request.maxOutputTokens) * 1200n;
  const createdAt = request.now;
  await collector.transaction(async (tx) => {
    await recordUsageInTransaction(tx, null, {
      operationId: request.operationId, attempt: 1, provider: 'openai', model: LUNA_MODEL, jobType: request.jobType, requestId: null,
      status: 'unknown', inputTokens: null, cachedInputTokens: null, outputTokens: null, searchCalls: 0, estimatedCostNanodollars: null,
      rateSnapshot: { version: LUNA_TEXT_RATES.version, inputPerToken: '200', cachedInputPerToken: '20', outputPerToken: '1200' },
      executionTimeMs: 0, createdAt,
    });
    // 预留金额与截止时间一起写入，触发器在这一步检查全站上限。
    await tx.query(`UPDATE ai_usage SET reserved_cost_nanodollars=$2,request_deadline_at=$3
      WHERE scope='shared' AND user_id IS NULL AND operation_id=$1 AND provider='openai' AND attempt=1`,
    [request.operationId, reserve.toString(), new Date(+createdAt + timeoutMs).toISOString()]);
  }).catch((error) => { const code = providerAdmissionCode(error); throw new ModelError(code ?? 'SHARED_USAGE_RESERVATION_FAILED'); });

  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new ModelError('MODEL_TIMEOUT')), timeoutMs);
  let reply: Awaited<ReturnType<LanguageModel['generate']>> | null = null;
  let output: T | null = null;
  let errorCode: string | null = null;
  try {
    reply = await untilAborted(() => model.generate({ instructions: request.instructions, context: request.context,
      maxOutputTokens: request.maxOutputTokens, responseSchema: request.schema, signal: controller.signal }), controller.signal);
    if (reply.usage && (reply.usage.inputTokens > request.maxInputTokens || reply.usage.outputTokens > request.maxOutputTokens)) throw new ModelError('PROVIDER_TOKEN_LIMIT_EXCEEDED');
    output = request.parse(JSON.parse(reply.text));
  } catch (error) {
    if (error instanceof ModelError) { errorCode = /^[A-Z0-9_]{1,80}$/.test(error.code) ? error.code : 'MODEL_PROVIDER_ERROR'; reply = error.reply ?? reply; }
    else errorCode = controller.signal.aborted ? 'MODEL_TIMEOUT' : 'MODEL_OUTPUT_OR_PROVIDER_ERROR';
  } finally { clearTimeout(timer); }

  const usage = reply?.usage ?? null;
  let cost: bigint | null = null;
  if (usage && usage.cachedInputTokens !== null) {
    try { cost = estimateLunaCost({ ...usage, cachedInputTokens: usage.cachedInputTokens }); } catch { errorCode = 'MODEL_USAGE_INVALID'; output = null; }
  }
  await collector.query(`UPDATE ai_usage SET status=$2,input_tokens=$3,cached_input_tokens=$4,output_tokens=$5,
    estimated_cost_nanodollars=$6,execution_time_ms=$7,request_id=$8,error_code=$9,attempt_finished_at=$10
    WHERE scope='shared' AND user_id IS NULL AND operation_id=$1 AND provider='openai' AND attempt=1`,
  [request.operationId, cost === null ? 'unknown' : errorCode ? 'failed' : 'succeeded', usage?.inputTokens ?? null,
    usage?.cachedInputTokens ?? null, usage?.outputTokens ?? null, cost?.toString() ?? null, Math.max(0, Date.now() - started),
    reply?.requestId ?? null, errorCode, new Date().toISOString()]);
  if (errorCode || output === null) throw new ModelError(errorCode ?? 'MODEL_OUTPUT_OR_PROVIDER_ERROR');
  return output;
}
