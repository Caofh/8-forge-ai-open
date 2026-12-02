export function sleep(ms: number = 0) {
  return new Promise<void>((resolve) => {
    window.setTimeout(resolve, ms);
  });
}
