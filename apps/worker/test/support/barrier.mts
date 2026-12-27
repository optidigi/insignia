export function barrier<T = void>() {
  let release!: (value: T) => void;
  const reached = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { reached, release };
}
