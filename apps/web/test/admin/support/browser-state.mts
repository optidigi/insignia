export {};

declare global {
  interface Window {
    shopify: {
      idToken(): Promise<string>;
      config?: { shop: string; locale?: string };
      user?(): Promise<{ locale?: string }>;
      app?: { extensions(): Promise<unknown> };
      loading?(active: boolean): void;
      scopes?: {
        query(): Promise<{ granted: string[]; required: string[]; optional: string[] }>;
        request(
          scopes: string[],
        ): Promise<{ result?: string; detail?: { granted: string[]; required: string[]; optional: string[] } }>;
      };
      saveBar?: {
        show(id: string): Promise<unknown>;
        hide(id: string): Promise<unknown>;
        leaveConfirmation?(): Promise<void>;
      };
      _internal?: {
        modal?: {
          show(id: string, options?: { title?: string; buttons?: unknown[]; onDismiss?: () => void }): Promise<unknown>;
          hide(id: string): Promise<unknown>;
        };
      };
    };
    dismissShopifyModal(): void;
    finishShopifyModalDismiss(): void;
    syntheticTokenCount: number;
    syntheticTokenRemaining(ms: number): void;
    __tokenCount: number;
    __tokenCalls: number;
    __releaseInitialToken: () => void;
    themeExtensionReads: number;
    hostLoadingEvents: boolean[];
    scopeQueries: number;
    scopeRequests: string[][];
    saveBarEvents: [string, string][];
    previousPageSaveBarEvents: [string, string][];
    created: string[];
    revoked: string[];
    erasurePrivacyGap: boolean;
  }
}
