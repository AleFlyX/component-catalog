import { API } from "typescript/unstable/sync";

export function createCompiler(options) {
  const api = new API(options);
  // TypeScript 7.0.2 inherits stderr and sends SIGTERM after closing the
  // transport. If the compiler handles the signal before observing EOF, it
  // logs "context canceled". Keep API.close() in charge of disposing snapshots
  // and closing pipes. Change only the final signal to this compiler process.
  const child = api.client.channel.child;
  const kill = child.kill.bind(child);
  child.kill = (signal = "SIGKILL") => kill(signal);
  return api;
}
