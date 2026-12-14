import { authenticatedJson } from './admin-request.js';

/**
 * Chooses a product for Free (store owner on Free only). `expectedProductId` is the choice the page last read, as
 * a compare-and-set: when another choice was made meanwhile, the server changes nothing and this resolves
 * `'changed'`. A staff member without store owner access resolves `'owner-required'`. Any other failure rejects.
 */
export async function chooseFreeProduct(
  productNumber: string,
  expectedProductId: string | null,
): Promise<'selected' | 'changed' | 'owner-required'> {
  try {
    await authenticatedJson(
      `/api/admin/products/${productNumber}/config`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ action: 'choose-free-product', expectedProductId }),
      },
      true,
    );
    return 'selected';
  } catch (error) {
    if (error && typeof error === 'object' && 'status' in error) {
      if (error.status === 409) return 'changed';
      if (error.status === 403 && 'code' in error && error.code === 'STORE_OWNER_REQUIRED') return 'owner-required';
    }
    throw error;
  }
}
