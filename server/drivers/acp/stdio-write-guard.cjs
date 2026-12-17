"use strict";

// Node reports a stdio write that cannot finish immediately as `write EAGAIN` from
// WriteWrap.onWriteComplete (node:internal/stream_base_commons). With no 'error'
// listener that is an uncaught exception. Qwen Code's handler then prints
// "Fatal: uncaught exception (logged to debug file)" and exits 1, which ends the
// run. process.stdout's destroy is a no-op that undoes itself, so ignoring this
// error leaves the pipe usable. Qwen registers its own uncaughtException handler
// later and would still exit, so that registration has to ignore the same errors.

function benignStdioWrite(error) {
  if (!error || typeof error !== "object") return false;
  const code = error.code;
  if (code !== "EAGAIN" && code !== "EWOULDBLOCK" && code !== "EPIPE" && code !== "EIO") return false;
  const message = typeof error.message === "string" ? error.message : "";
  return message.length === 0 || message.startsWith("write ") || message.startsWith("read ");
}

function ignoreBenign(stream) {
  stream.on("error", function onError(error) {
    if (benignStdioWrite(error)) return;
    stream.removeListener("error", onError);
    stream.emit("error", error);
  });
}

for (const stream of [process.stdout, process.stderr, process.stdin]) ignoreBenign(stream);

function wrapUncaught(handler) {
  if (typeof handler !== "function" || handler.ombIgnoresBenignStdioWrite) return handler;
  function wrapped(error, origin) {
    if (benignStdioWrite(error)) return;
    return handler.call(this, error, origin);
  }
  wrapped.ombIgnoresBenignStdioWrite = true;
  return wrapped;
}

function patch(method) {
  const original = process[method];
  if (typeof original !== "function" || original.ombPatched) return;
  function patched(event, handler) {
    if (event === "uncaughtException") handler = wrapUncaught(handler);
    return original.call(this, event, handler);
  }
  patched.ombPatched = true;
  process[method] = patched;
}

patch("on");
patch("addListener");
