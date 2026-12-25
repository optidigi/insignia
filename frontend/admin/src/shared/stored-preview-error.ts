export class StoredPreviewUnreadableError extends Error {
  constructor(options?: ErrorOptions) {
    super('Stored preview unreadable', options);
  }
}
