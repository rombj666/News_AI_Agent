const admissionCodes=new Set(['PROVIDER_ACCOUNT_BUDGET_EXCEEDED','PROVIDER_RATE_LIMIT',
  'PROVIDER_CONCURRENCY_LIMIT','PROVIDER_USER_CONCURRENCY_LIMIT','PROVIDER_DEADLINE_INVALID']);

// Never expose arbitrary PostgreSQL details/parameters in a provider error.
export function providerAdmissionCode(error:unknown):string|null {
  return error instanceof Error&&admissionCodes.has(error.message)?error.message:null;
}
