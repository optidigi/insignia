import assert from 'node:assert/strict';
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function object(value: unknown): Record<string, unknown> {
  assert(isRecord(value), 'Object required');
  return value;
}
export function text(value: unknown): string {
  assert(typeof value === 'string', 'String required');
  return value;
}
export function array(value: unknown): unknown[] {
  assert(Array.isArray(value), 'Array required');
  return value;
}
export function number(value: unknown): number {
  assert(typeof value === 'number' && Number.isFinite(value), 'Finite number required');
  return value;
}
export function required<T>(value: T | null | undefined): T {
  assert(value !== null && value !== undefined, 'Required boundary value absent');
  return value;
}
export function json(value: string): unknown {
  return JSON.parse(value);
}
