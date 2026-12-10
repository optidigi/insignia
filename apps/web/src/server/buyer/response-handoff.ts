// Guarded buyer responses carry their cutoff privately into Astro middleware.
const issuanceHandoffs = new WeakMap<Response, () => Response>();

export function registerBuyerHandoff(response: Response, finalize: () => Response): void {
  issuanceHandoffs.set(response, finalize);
}

export function finalizeBuyerResponse(response: Response): Response {
  const finalize = issuanceHandoffs.get(response);
  if (!finalize) return response;
  issuanceHandoffs.delete(response);
  return finalize();
}
