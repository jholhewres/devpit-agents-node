/** Reads and tells; of readings that overlap, none is told after a newer one was. */
export function newestOnly<T>(read: () => Promise<T>, tell: (value: T) => void) {
  let begun = 0;
  let told = 0;
  return async (): Promise<void> => {
    const mine = ++begun;
    const value = await read();
    if (mine < told) return;
    told = mine;
    tell(value);
  };
}
