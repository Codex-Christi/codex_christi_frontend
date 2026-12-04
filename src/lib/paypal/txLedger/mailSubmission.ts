export function requestDidNotReachMailService(error: unknown) {
  const cause = error instanceof Error ? error.cause : null;
  const readCode = (value: unknown) =>
    value && typeof value === 'object' && 'code' in value ? value.code : null;
  return ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT']
    .includes(String(readCode(cause) ?? readCode(error)));
}
