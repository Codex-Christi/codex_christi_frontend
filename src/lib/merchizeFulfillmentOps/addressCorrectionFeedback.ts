type AddressCorrectionReadiness =
  | { ok: false }
  | {
      ok: true;
      readiness: {
        ready: boolean;
        primaryBlocker?: { message?: string | null } | null;
      };
    };

/** Describe the saved correction without treating a failed check as release approval. */
export function getAddressCorrectionFeedback({
  providerUpdated,
  readiness,
}: {
  providerUpdated: boolean;
  readiness?: AddressCorrectionReadiness | null;
}): { tone: 'success' | 'warning'; message: string } {
  if (!providerUpdated) {
    return {
      tone: 'success',
      message: 'Address correction and receipt were saved for the initial provider import.',
    };
  }

  if (readiness?.ok !== true) {
    return {
      tone: 'warning',
      message:
        'Merchize and the corrected receipt were updated. We couldn’t confirm that the order is ready for production. Refresh Merchize state before releasing it.',
    };
  }

  if (readiness.readiness.ready !== true) {
    const reason = readiness.readiness.primaryBlocker?.message?.trim();
    return {
      tone: 'warning',
      message: `Merchize and the receipt were updated. The order remains blocked: ${reason || 'readiness checks are incomplete.'}`,
    };
  }

  return {
    tone: 'success',
    message: 'Merchize and the corrected receipt were updated. Production readiness passed.',
  };
}
