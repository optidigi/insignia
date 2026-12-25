globalThis.fetch = async () => {
  throw new Error('external_requests_denied_in_local_test');
};
