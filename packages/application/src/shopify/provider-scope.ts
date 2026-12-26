export type ActiveProviderShopScope = {
  shopId: string;
  shopDomain: string;
  shopifyShopId: string;
  externalInstallationId: string | null;
  installationGeneration: string;
};

export interface ProviderTenantScopePort {
  getActiveProviderScope(input: {
    shopId: string;
    installationGeneration: string;
  }): Promise<ActiveProviderShopScope | null>;
}
