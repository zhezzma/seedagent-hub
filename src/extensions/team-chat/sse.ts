export function createSerialSSEWriter(stream: { writeSSE: (msg: { event: string; data: string }) => Promise<void> }) {
  let chain = Promise.resolve();
  return {
    write(event: string, data: unknown) {
      const payload = typeof data === "string" ? data : JSON.stringify(data);
      chain = chain.then(() => stream.writeSSE({ event, data: payload })).catch(() => {});
      return chain;
    },
    flush() { return chain; },
  };
}
