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

function summary(error) {
  const message = String(error?.message ?? error);
  return message.length > 1024 ? message.slice(0, 1024) + "…" : message;
}

export function closeCompiler(cleanup, failure) {
  try {
    cleanup();
  } catch (closeError) {
    if (failure === undefined) throw closeError;
    // Releasing a snapshot writes to the same pipe that may already have failed.
    throw new AggregateError(
      [failure, closeError],
      `${summary(failure)} (also failed to close the TypeScript project: ${summary(closeError)})`,
    );
  }
}

export function withCompilerCleanup(cleanup, run) {
  let failure;
  try {
    return run();
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    closeCompiler(cleanup, failure);
  }
}
