import type { FastifyInstance } from "fastify";
import type { IncomingMessage } from "node:http";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { WebSocketServer } from "ws";
import type WebSocket from "ws";
import { buildRateLimitKey, checkRateLimit } from "../lib/rate-limit.js";
import { isAllowedWebSocketOrigin } from "../lib/browser-origin.js";
import { env } from "../lib/env.js";
import { apiLogger } from "../lib/logger.js";
import { logSecurityEvent, sanitizeMultiplayerClientError } from "../lib/security-observability.js";
import { prisma } from "../lib/prisma.js";
import { attachConnectionToRoom, detachConnectionFromRoom, registerLiveConnection, sendDirectEvent, unregisterLiveConnection } from "../lib/multiplayer-live-hub.js";
import { resolveAuthContextFromHeaders } from "../lib/auth.js";
import {
  assertMultiplayerRoomMembership,
  leaveMultiplayerRoom,
  setMultiplayerConnectionStatus,
  setMultiplayerReadiness,
  startMultiplayerCountdown,
  touchMultiplayerHeartbeat,
  type MultiplayerActor
} from "../services/multiplayer-service.js";
import { getMultiplayerReconnectSnapshot, getMultiplayerReconnectSnapshotByCode } from "../services/multiplayer-reconnect-service.js";

const GATEWAY_PATH = "/api/v1/multiplayer/ws";
const HEARTBEAT_TIMEOUT_MS = 45_000;
const HEARTBEAT_SCAN_INTERVAL_MS = 10_000;
const TRANSPORT_PING_INTERVAL_MS = 15_000;
const RECONNECT_AUDIT_WINDOW_MS = 60_000;
const RECONNECT_AUDIT_THRESHOLD = 6;
const DISCONNECT_AUDIT_WINDOW_MS = 60_000;
const DISCONNECT_AUDIT_THRESHOLD = 6;

const subscribeSchema = z.object({
  type: z.literal("room.subscribe"),
  roomVersion: z.number().int().nonnegative().optional(),
  payload: z
    .object({
      matchId: z.string().uuid().optional(),
      roomCode: z.string().min(4).max(32).optional()
    })
    .refine((value) => Boolean(value.matchId || value.roomCode), "matchId or roomCode is required.")
});

const readySchema = z.object({
  type: z.literal("player.ready"),
  roomVersion: z.number().int().nonnegative().optional(),
  payload: z.object({}).optional()
});

const unreadySchema = z.object({
  type: z.literal("player.unready"),
  roomVersion: z.number().int().nonnegative().optional(),
  payload: z.object({}).optional()
});

const leaveSchema = z.object({
  type: z.literal("room.leave"),
  roomVersion: z.number().int().nonnegative().optional(),
  payload: z.object({}).optional()
});

const heartbeatSchema = z.object({
  type: z.literal("player.heartbeat"),
  roomVersion: z.number().int().nonnegative().optional(),
  payload: z.object({}).optional()
});

const countdownSchema = z.object({
  type: z.literal("room.start_countdown"),
  roomVersion: z.number().int().nonnegative().optional(),
  payload: z.object({}).optional()
});

const clientEventSchema = z.union([subscribeSchema, readySchema, unreadySchema, leaveSchema, heartbeatSchema, countdownSchema]);

interface GatewayConnectionContext {
  id: string;
  socket: WebSocket;
  actor: MultiplayerActor;
  roomId: string | null;
  lastHeartbeatAt: number;
  lastTransportActivityAt: number;
  lastTransportPingAt: number;
  closed: boolean;
}

const gatewayConnections = new Map<string, GatewayConnectionContext>();

export function registerMultiplayerGateway(app: FastifyInstance) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: env.WEBSOCKET_MAX_PAYLOAD_BYTES
  });

  app.server.on("upgrade", async (request, socket, head) => {
    const pathname = extractPathname(request);
    const ip = extractClientIp(request);

    if (pathname !== GATEWAY_PATH) {
      return;
    }

    if (!isAllowedWebSocketOrigin(request.headers.origin, env.ALLOWED_BROWSER_ORIGINS)) {
      logSecurityEvent("multiplayer-ws-origin-rejected", {
        ip,
        origin: request.headers.origin ?? null
      });
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    const connectionLimiter = await checkRateLimit(
      buildRateLimitKey("multiplayer-ws-connect", null, ip),
      env.MULTIPLAYER_WS_CONNECTION_RATE_LIMIT_MAX,
      env.MULTIPLAYER_WS_CONNECTION_RATE_LIMIT_WINDOW_MS
    );

    if (!connectionLimiter.allowed) {
      logSecurityEvent("multiplayer-ws-connection-rate-limit-exceeded", {
        ip,
        origin: request.headers.origin ?? null
      });
      socket.write(`HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${Math.max(1, Math.ceil((connectionLimiter.resetsAt - Date.now()) / 1000))}\r\n\r\n`);
      socket.destroy();
      return;
    }

    try {
      const actor = await resolveAuthContextFromHeaders(request.headers);

      if (!actor.playerSessionId) {
        logSecurityEvent("multiplayer-ws-auth-rejected", {
          ip,
          origin: request.headers.origin ?? null
        });
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }

      wss.handleUpgrade(request, socket, head, (ws) => {
        const connection = createGatewayConnection(ws, actor);
        gatewayConnections.set(connection.id, connection);
        registerLiveConnection({
          id: connection.id,
          socket: ws,
          roomId: null,
          actor
        });

        wireGatewayConnection(connection);

        sendDirectEvent(ws, "connection.ready", {
          connectionId: connection.id,
          heartbeatIntervalMs: HEARTBEAT_TIMEOUT_MS
        });
      });
    } catch {
      socket.write("HTTP/1.1 500 Internal Server Error\r\n\r\n");
      socket.destroy();
    }
  });

  const heartbeatTimer = setInterval(() => {
    void scanForHeartbeatTimeouts();
  }, HEARTBEAT_SCAN_INTERVAL_MS);

  app.addHook("onClose", async () => {
    clearInterval(heartbeatTimer);
    wss.close();
  });
}

function createGatewayConnection(socket: WebSocket, actor: MultiplayerActor): GatewayConnectionContext {
  return {
    id: randomUUID(),
    socket,
    actor,
    roomId: null,
    lastHeartbeatAt: Date.now(),
    lastTransportActivityAt: Date.now(),
    lastTransportPingAt: 0,
    closed: false
  };
}

function wireGatewayConnection(connection: GatewayConnectionContext) {
  connection.socket.on("message", (raw) => {
    connection.lastTransportActivityAt = Date.now();
    void handleClientMessage(connection, raw.toString());
  });

  connection.socket.on("pong", () => {
    connection.lastTransportActivityAt = Date.now();
  });

  connection.socket.on("close", (code, reason) => {
    void handleConnectionClosed(connection, code, reason.toString());
  });

  connection.socket.on("error", (error) => {
    apiLogger.warn(
      {
        category: "multiplayer",
        event: "multiplayer-ws-socket-error",
        roomId: connection.roomId,
        actor: {
          userId: connection.actor.userId,
          playerSessionId: connection.actor.playerSessionId
        },
        error: error instanceof Error ? error.message : String(error)
      },
      "multiplayer-ws-socket-error"
    );
  });
}

async function handleClientMessage(connection: GatewayConnectionContext, raw: string) {
  const limiter = await checkRateLimit(
    buildRateLimitKey("multiplayer-ws-message", connection.actor.userId ?? connection.actor.playerSessionId, connection.id),
    env.MULTIPLAYER_WS_MESSAGE_RATE_LIMIT_MAX,
    env.MULTIPLAYER_WS_MESSAGE_RATE_LIMIT_WINDOW_MS
  );

  if (!limiter.allowed) {
    logSecurityEvent("multiplayer-ws-message-rate-limit-exceeded", {
      roomId: connection.roomId,
      actor: {
        userId: connection.actor.userId,
        playerSessionId: connection.actor.playerSessionId
      }
    });

    try {
      connection.socket.close(4008, "Rate limit exceeded");
    } catch {
      // no-op
    }

    return;
  }

  let message: z.infer<typeof clientEventSchema>;

  try {
    message = clientEventSchema.parse(JSON.parse(raw));
  } catch {
    await sendGatewayError(connection.socket, connection.roomId, "Invalid WebSocket payload.");
    return;
  }

  try {
    switch (message.type) {
      case "room.subscribe": {
        const reconnectPayload = message.payload.matchId
          ? await getMultiplayerReconnectSnapshot(message.payload.matchId, connection.actor)
          : await getMultiplayerReconnectSnapshotByCode(message.payload.roomCode!, connection.actor);

        await auditReconnectBehavior(connection, reconnectPayload.room.id);
        auditSharedSessionToken(connection, reconnectPayload.room.id);
        connection.roomId = reconnectPayload.room.id;
        connection.lastHeartbeatAt = Date.now();
        connection.lastTransportActivityAt = Date.now();
        attachConnectionToRoom(connection.id, reconnectPayload.room.id);
        await setMultiplayerConnectionStatus(reconnectPayload.room.id, connection.actor, "CONNECTED");
        sendDirectEvent(connection.socket, "room.snapshot", reconnectPayload, {
          roomId: reconnectPayload.room.id,
          roomVersion: reconnectPayload.room.roomVersion
        });

        if ((message.roomVersion ?? 0) > 0) {
          apiLogger.info(
            {
              category: "multiplayer",
              event: "multiplayer-reconnect-succeeded",
              roomId: reconnectPayload.room.id,
              clientRoomVersion: message.roomVersion,
              serverRoomVersion: reconnectPayload.room.roomVersion,
              actor: {
                userId: connection.actor.userId,
                playerSessionId: connection.actor.playerSessionId
              }
            },
            "multiplayer-reconnect-succeeded"
          );
        }
        break;
      }

      case "room.leave": {
        const roomId = await requireSubscribedRoom(connection);
        const room = await leaveMultiplayerRoom(roomId, connection.actor, {
          expectedRoomVersion: message.roomVersion
        });
        detachConnectionFromRoom(connection.id);
        connection.roomId = null;
        sendDirectEvent(connection.socket, "room.left", { reason: "player-left" }, { roomId: null, roomVersion: room.roomVersion });
        break;
      }

      case "player.ready": {
        const roomId = await requireSubscribedRoom(connection);
        await setMultiplayerReadiness(roomId, connection.actor, true, {
          expectedRoomVersion: message.roomVersion
        });
        break;
      }

      case "player.unready": {
        const roomId = await requireSubscribedRoom(connection);
        await setMultiplayerReadiness(roomId, connection.actor, false, {
          expectedRoomVersion: message.roomVersion
        });
        break;
      }

      case "room.start_countdown": {
        const roomId = await requireSubscribedRoom(connection);
        await startMultiplayerCountdown(roomId, connection.actor, {
          expectedRoomVersion: message.roomVersion
        });
        break;
      }

      case "player.heartbeat": {
        const roomId = await requireSubscribedRoom(connection);
        connection.lastHeartbeatAt = Date.now();
        await touchMultiplayerHeartbeat(roomId, connection.actor);
        sendDirectEvent(connection.socket, "connection.heartbeat_ack", { ok: true }, {
          roomId,
          roomVersion: await getRoomVersion(roomId)
        });
        break;
      }
    }
  } catch (error) {
    const sanitizedError = error instanceof Error ? error.message : "Gateway event failed.";

    if (sanitizedError === "Room version conflict.") {
      const currentRoomVersion = connection.roomId ? await getRoomVersion(connection.roomId) : 0;
      apiLogger.info(
        {
          category: "multiplayer",
          event: "multiplayer-stale-room-version",
          roomId: connection.roomId,
          currentRoomVersion,
          clientRoomVersion: message.roomVersion ?? null,
          actor: {
            userId: connection.actor.userId,
            playerSessionId: connection.actor.playerSessionId
          }
        },
        "multiplayer-stale-room-version"
      );
    }

    logSecurityEvent("multiplayer-gateway-error", {
      roomId: connection.roomId,
      actor: {
        userId: connection.actor.userId,
        playerSessionId: connection.actor.playerSessionId
      },
      error: sanitizedError
    });
    await sendGatewayError(connection.socket, connection.roomId, sanitizedError);
  }
}

async function handleConnectionClosed(connection: GatewayConnectionContext, code: number, reason: string) {
  if (connection.closed || !gatewayConnections.has(connection.id)) {
    return;
  }

  connection.closed = true;
  gatewayConnections.delete(connection.id);
  unregisterLiveConnection(connection.id);

  apiLogger.info(
    {
      category: "multiplayer",
      event: "multiplayer-ws-disconnected",
      roomId: connection.roomId,
      code,
      reason: reason || null,
      actor: {
        userId: connection.actor.userId,
        playerSessionId: connection.actor.playerSessionId
      }
    },
    "multiplayer-ws-disconnected"
  );

  await auditDisconnectFrequency(connection, code, reason);

  if (connection.roomId) {
    await setMultiplayerConnectionStatus(connection.roomId, connection.actor, "DISCONNECTED").catch(() => undefined);
  }
}

async function scanForHeartbeatTimeouts() {
  const now = Date.now();

  for (const connection of gatewayConnections.values()) {
    if (!connection.roomId) {
      continue;
    }

    if (now - connection.lastTransportPingAt >= TRANSPORT_PING_INTERVAL_MS && connection.socket.readyState === connection.socket.OPEN) {
      connection.lastTransportPingAt = now;

      try {
        connection.socket.ping();
      } catch {
        // The close path will handle cleanup if the socket is already unhealthy.
      }
    }

    if (now - Math.max(connection.lastHeartbeatAt, connection.lastTransportActivityAt) <= HEARTBEAT_TIMEOUT_MS) {
      continue;
    }

    logSecurityEvent("multiplayer-heartbeat-timeout", {
      roomId: connection.roomId,
      actor: {
        userId: connection.actor.userId,
        playerSessionId: connection.actor.playerSessionId
      },
      lastHeartbeatAt: new Date(connection.lastHeartbeatAt).toISOString(),
      timeoutMs: HEARTBEAT_TIMEOUT_MS
    });
    await setMultiplayerConnectionStatus(connection.roomId, connection.actor, "DISCONNECTED").catch(() => undefined);
    try {
      connection.socket.close(4000, "Heartbeat timeout");
    } catch {
      // no-op
    }
  }
}

async function requireSubscribedRoom(connection: GatewayConnectionContext) {
  if (!connection.roomId) {
    throw new Error("No room subscription is active.");
  }

  await assertMultiplayerRoomMembership(connection.roomId, connection.actor);
  return connection.roomId;
}

async function sendGatewayError(socket: WebSocket, roomId: string | null, message: string) {
  const roomVersion = roomId ? await getRoomVersion(roomId) : 0;
  sendDirectEvent(socket, "room.error", { message: sanitizeMultiplayerClientError(message) }, {
    roomId,
    roomVersion
  });
}

async function getRoomVersion(roomId: string) {
  const match = await prisma.multiplayerMatch.findUnique({
    where: { id: roomId },
    select: { roomVersion: true }
  });

  return match?.roomVersion ?? 0;
}

function extractPathname(request: IncomingMessage) {
  const url = new URL(request.url ?? "/", "http://localhost");
  return url.pathname;
}

function extractClientIp(request: IncomingMessage) {
  const forwardedFor = request.headers["x-forwarded-for"];

  if (typeof forwardedFor === "string" && forwardedFor.trim()) {
    return forwardedFor.split(",")[0]?.trim() ?? "unknown";
  }

  return request.socket.remoteAddress ?? "unknown";
}

async function auditReconnectBehavior(connection: GatewayConnectionContext, roomId: string) {
  const limiter = await checkRateLimit(
    buildRateLimitKey(`multiplayer-reconnect:${roomId}`, connection.actor.userId ?? connection.actor.playerSessionId, connection.id),
    RECONNECT_AUDIT_THRESHOLD,
    RECONNECT_AUDIT_WINDOW_MS
  );

  if (!limiter.allowed) {
    logSecurityEvent("multiplayer-unusual-reconnect", {
      roomId,
      actor: {
        userId: connection.actor.userId,
        playerSessionId: connection.actor.playerSessionId
      },
      windowMs: RECONNECT_AUDIT_WINDOW_MS,
      threshold: RECONNECT_AUDIT_THRESHOLD
    });
  }
}

async function auditDisconnectFrequency(connection: GatewayConnectionContext, code: number, reason: string) {
  const limiter = await checkRateLimit(
    buildRateLimitKey(`multiplayer-disconnect:${connection.roomId ?? "none"}`, connection.actor.userId ?? connection.actor.playerSessionId, "disconnect"),
    DISCONNECT_AUDIT_THRESHOLD,
    DISCONNECT_AUDIT_WINDOW_MS
  );

  if (!limiter.allowed) {
    logSecurityEvent("multiplayer-frequent-disconnects", {
      roomId: connection.roomId,
      code,
      reason: reason || null,
      actor: {
        userId: connection.actor.userId,
        playerSessionId: connection.actor.playerSessionId
      },
      windowMs: DISCONNECT_AUDIT_WINDOW_MS,
      threshold: DISCONNECT_AUDIT_THRESHOLD
    });
  }
}

function auditSharedSessionToken(connection: GatewayConnectionContext, roomId: string) {
  const activeMatches = [...gatewayConnections.values()].filter((candidate) => {
    if (candidate.id === connection.id) {
      return false;
    }

    if (!candidate.actor.playerSessionId || !connection.actor.playerSessionId) {
      return false;
    }

    return candidate.actor.playerSessionId === connection.actor.playerSessionId && candidate.roomId !== null;
  });

  if (activeMatches.length === 0) {
    return;
  }

  logSecurityEvent("multiplayer-shared-session-token", {
    roomId,
    playerSessionId: connection.actor.playerSessionId,
    activeConnections: activeMatches.map((candidate) => ({
      connectionId: candidate.id,
      roomId: candidate.roomId
    })),
    newConnectionId: connection.id
  });
}
