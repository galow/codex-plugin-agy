#!/usr/bin/env node
// Modified for the Antigravity port of OpenAI codex-plugin-cc.

import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";

import { parseArgs } from "./lib/args.mjs";
import { BROKER_BUSY_RPC_CODE, CodexAppServerClient } from "./lib/app-server.mjs";
import { parseBrokerEndpoint } from "./lib/broker-endpoint.mjs";
import { BROKER_IDLE_TIMEOUT_ENV } from "./lib/broker-lifecycle.mjs";

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const ABANDONED_INTERRUPT_TIMEOUT_MS = 2000;
const STREAMING_METHODS = new Set(["turn/start", "review/start", "thread/compact/start"]);

function buildStreamThreadIds(method, params, result) {
  const threadIds = new Set();
  if (params?.threadId) {
    threadIds.add(params.threadId);
  }
  if (method === "review/start" && result?.reviewThreadId) {
    threadIds.add(result.reviewThreadId);
  }
  return threadIds;
}

function buildJsonRpcError(code, message, data) {
  return data === undefined ? { code, message } : { code, message, data };
}

function send(socket, message) {
  if (socket.destroyed) {
    return;
  }
  socket.write(`${JSON.stringify(message)}\n`);
}

function isInterruptRequest(message) {
  return message?.method === "turn/interrupt";
}

function writePidFile(pidFile) {
  if (!pidFile) {
    return;
  }
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.writeFileSync(pidFile, `${process.pid}\n`, "utf8");
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (subcommand !== "serve") {
    throw new Error("Usage: node scripts/app-server-broker.mjs serve --endpoint <value> [--cwd <path>] [--pid-file <path>] [--idle-timeout-ms <ms>]");
  }

  const { options } = parseArgs(argv, {
    valueOptions: ["cwd", "pid-file", "endpoint", "idle-timeout-ms"]
  });

  if (!options.endpoint) {
    throw new Error("Missing required --endpoint.");
  }
  const idleTimeoutMs = Number(options["idle-timeout-ms"] ?? process.env[BROKER_IDLE_TIMEOUT_ENV] ?? DEFAULT_IDLE_TIMEOUT_MS);
  if (!Number.isInteger(idleTimeoutMs) || idleTimeoutMs < 0 || idleTimeoutMs > 2 ** 31 - 1) {
    throw new Error("Broker idle timeout must be a whole number of milliseconds from 0 to 2147483647.");
  }

  const cwd = options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
  const endpoint = String(options.endpoint);
  const listenTarget = parseBrokerEndpoint(endpoint);
  const pidFile = options["pid-file"] ? path.resolve(options["pid-file"]) : null;

  const appClient = await CodexAppServerClient.connect(cwd, { disableBroker: true });
  let activeRequestSocket = null;
  let activeStreamSocket = null;
  let activeStreamThreadIds = null;
  let activeStreamTurn = null;
  let abandoningTurn = false;
  let pendingRequests = 0;
  let idleTimer = null;
  let shuttingDown = false;
  const sockets = new Set();

  function scheduleIdleShutdown() {
    if (!idleTimeoutMs || idleTimer || shuttingDown || sockets.size || pendingRequests || activeStreamSocket) {
      return;
    }
    idleTimer = setTimeout(() => void shutdown(server).catch(fail), idleTimeoutMs);
  }

  function clearSocketOwnership(socket) {
    if (activeRequestSocket === socket) {
      activeRequestSocket = null;
    }
    if (activeStreamSocket === socket) {
      activeStreamSocket = null;
      activeStreamThreadIds = null;
      activeStreamTurn = null;
    }
  }

  function routeNotification(message) {
    const target = activeRequestSocket ?? activeStreamSocket;
    if (!target) {
      return;
    }
    send(target, message);
    if (message.method === "turn/completed" && activeStreamSocket === target) {
      const threadId = message.params?.threadId ?? null;
      const turnId = message.params?.turn?.id;
      const matchesTurn = !activeStreamTurn || activeStreamTurn.turnId === turnId;
      if (matchesTurn && (!threadId || !activeStreamThreadIds || activeStreamThreadIds.has(threadId))) {
        activeStreamSocket = null;
        activeStreamThreadIds = null;
        activeStreamTurn = null;
        if (activeRequestSocket === target) {
          activeRequestSocket = null;
        }
      }
    }
  }

  function interruptAbandonedTurn(turn) {
    if (!turn || turn.interruptRequested || shuttingDown) return;
    abandoningTurn = true;
    pendingRequests += 1;
    // Keep new turns off this App Server while we try to stop the orphan.
    const timeout = setTimeout(() => void shutdown(server).catch(fail), ABANDONED_INTERRUPT_TIMEOUT_MS);
    void requestTurnInterrupt(turn).catch((error) => {
      process.stderr.write(`Could not interrupt a disconnected Codex turn: ${error.message}\n`);
    }).finally(() => {
      clearTimeout(timeout);
      abandoningTurn = false;
      pendingRequests -= 1;
      scheduleIdleShutdown();
    });
  }

  function requestTurnInterrupt(turn) {
    const { threadId, turnId } = turn;
    return turn.interruptRequest ??= appClient.request("turn/interrupt", { threadId, turnId })
      .then((result) => {
        turn.interruptRequested = true;
        return result;
      })
      .catch((error) => {
        turn.interruptRequest = null;
        throw error;
      });
  }

  async function shutdown(server, requester = null, requestId = null) {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    clearTimeout(idleTimer);
    // Closing the listening server also unlinks its Unix socket.
    const closed = new Promise((resolve) => server.close(resolve));
    for (const socket of sockets) {
      if (socket !== requester) {
        socket.destroy();
      }
    }
    await appClient.close().catch(() => {});
    if (pidFile) {
      fs.rmSync(pidFile, { force: true });
    }
    if (requester && !requester.destroyed) {
      requester.end(`${JSON.stringify({ id: requestId, result: {} })}\n`, () => requester.destroy());
    }
    await closed;
    process.exit(0);
  }

  appClient.setNotificationHandler(routeNotification);

  const server = net.createServer((socket) => {
    sockets.add(socket);
    clearTimeout(idleTimer);
    idleTimer = null;
    socket.setEncoding("utf8");
    let buffer = "";

    socket.on("data", async (chunk) => {
      buffer += chunk;
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1 && !socket.destroyed && !shuttingDown) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf("\n");

        if (!line.trim()) {
          continue;
        }

        let message;
        try {
          message = JSON.parse(line);
        } catch (error) {
          send(socket, {
            id: null,
            error: buildJsonRpcError(-32700, `Invalid JSON: ${error.message}`)
          });
          continue;
        }

        if (message.id !== undefined && message.method === "initialize") {
          send(socket, {
            id: message.id,
            result: {
              userAgent: "codex-companion-broker"
            }
          });
          continue;
        }

        if (message.method === "initialized" && message.id === undefined) {
          continue;
        }

        if (message.id !== undefined && message.method === "broker/shutdown") {
          await shutdown(server, socket, message.id).catch(fail);
          return;
        }

        if (message.id === undefined) {
          continue;
        }

        const allowInterruptDuringActiveStream =
          isInterruptRequest(message) && activeStreamSocket && activeStreamSocket !== socket && !activeRequestSocket;

        const busy = (activeRequestSocket && activeRequestSocket !== socket) ||
          (activeStreamSocket && activeStreamSocket !== socket);
        if (abandoningTurn || (busy && !allowInterruptDuringActiveStream)) {
          send(socket, {
            id: message.id,
            error: buildJsonRpcError(BROKER_BUSY_RPC_CODE, "Shared Codex broker is busy.")
          });
          continue;
        }

        if (allowInterruptDuringActiveStream) {
          pendingRequests += 1;
          try {
            const matchesTurn = activeStreamTurn && activeStreamTurn.threadId === message.params?.threadId &&
              activeStreamTurn.turnId === message.params?.turnId;
            const result = matchesTurn
              ? await requestTurnInterrupt(activeStreamTurn)
              : await appClient.request(message.method, message.params ?? {});
            send(socket, { id: message.id, result });
          } catch (error) {
            send(socket, {
              id: message.id,
              error: buildJsonRpcError(error.rpcCode ?? -32000, error.message)
            });
          } finally {
            pendingRequests -= 1;
            scheduleIdleShutdown();
          }
          continue;
        }

        const isStreaming = STREAMING_METHODS.has(message.method);
        activeRequestSocket = socket;
        pendingRequests += 1;

        try {
          const result = await appClient.request(message.method, message.params ?? {});
          send(socket, { id: message.id, result });
          if (isStreaming) {
            const threadId = result?.reviewThreadId ?? message.params?.threadId;
            const turn = threadId && result?.turn?.status === "inProgress"
              ? { threadId, turnId: result.turn.id }
              : null;
            if (sockets.has(socket) && !socket.destroyed) {
              activeStreamSocket = socket;
              activeStreamThreadIds = buildStreamThreadIds(message.method, message.params ?? {}, result);
              activeStreamTurn = turn;
            } else {
              interruptAbandonedTurn(turn);
            }
          }
          if (activeRequestSocket === socket) {
            activeRequestSocket = null;
          }
        } catch (error) {
          send(socket, {
            id: message.id,
            error: buildJsonRpcError(error.rpcCode ?? -32000, error.message)
          });
          if (activeRequestSocket === socket) {
            activeRequestSocket = null;
          }
          if (activeStreamSocket === socket && !isStreaming) {
            clearSocketOwnership(socket);
          }
        } finally {
          pendingRequests -= 1;
          scheduleIdleShutdown();
        }
      }
    });

    socket.on("close", () => {
      sockets.delete(socket);
      const abandoned = activeStreamSocket === socket ? activeStreamTurn : null;
      clearSocketOwnership(socket);
      interruptAbandonedTurn(abandoned);
      scheduleIdleShutdown();
    });

    socket.on("error", () => socket.destroy());
  });

  process.on("SIGTERM", () => void shutdown(server).catch(fail));
  process.on("SIGINT", () => void shutdown(server).catch(fail));

  try {
    server.listen(listenTarget.path);
    await once(server, "listening");
    writePidFile(pidFile);
  } catch (error) {
    server.close();
    await appClient.close().catch(() => {});
    throw error;
  }
  scheduleIdleShutdown();
}

function fail(error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}

main().catch(fail);
