export interface TransactionRunner<Tx> {
  run<T>(work: (transaction: Tx) => Promise<T>): Promise<T>;
}
