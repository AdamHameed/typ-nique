"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import type {
  GameSessionState,
  MultiplayerGatewayServerEvent,
  MultiplayerRoomCountdownEventPayload,
  MultiplayerRoomFinishedEventPayload,
  MultiplayerRoomPreview,
  MultiplayerRoomSnapshotEventPayload,
  MultiplayerRoomStandingsEventPayload,
  MultiplayerRoomState
} from "@typ-nique/types";
import {
  ApiError,
  encodeGatewayEvent,
  getMultiplayerGatewayUrl,
  getMultiplayerReconnectSnapshot,
  getMultiplayerRoomPreview,
  joinMultiplayerRoom,
  leaveMultiplayerRoom,
  resetMultiplayerRoom,
  setMultiplayerReady,
  startMultiplayerCountdown
} from "../lib/api";
import {
  commitRoomEvent,
  createInitialRoomEventCursor,
  getRoomEventRejectionReason,
  type RoomEventRejectionReason
} from "../lib/multiplayer-room-sync";
import { multiplayerDiagnosticsEnabled } from "../lib/runtime-flags";

type ConnectionState = "connecting" | "connected" | "reconnecting" | "disconnected";
type HydrationState = "loading" | "preview" | "ready" | "error";

const HEARTBEAT_INTERVAL_MS = 15_000;
const RECONNECT_BASE_DELAY_MS = 750;
const RECONNECT_MAX_DELAY_MS = 10_000;
const RECONNECT_JITTER_MS = 250;
const STALE_EVENT_LOG_SAMPLE_RATE = 5;

export function useMultiplayerRoom(roomCode: string) {
  const normalizedRoomCode = roomCode.trim().toUpperCase();
  const [room, setRoom] = useState<MultiplayerRoomState | null>(null);
  const [preview, setPreview] = useState<MultiplayerRoomPreview | null>(null);
  const [hydratedSessionState, setHydratedSessionState] = useState<GameSessionState | null>(null);
  const [hydrationState, setHydrationState] = useState<HydrationState>("loading");
  const [connectionState, setConnectionState] = useState<ConnectionState>("disconnected");
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const socketRef = useRef<WebSocket | null>(null);
  const intentionalSocketRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const heartbeatTimerRef = useRef<number | null>(null);
  const shouldReconnectRef = useRef(true);
  const reconnectAttemptRef = useRef(0);
  const roomRouteTokenRef = useRef(0);
  const socketTokenRef = useRef(0);
  const eventCursorRef = useRef(createInitialRoomEventCursor());
  const latestRoomRef = useRef<MultiplayerRoomState | null>(null);
  const staleEventCountsRef = useRef<Record<RoomEventRejectionReason, number>>({
    "room-mismatch": 0,
    "stale-event-sequence": 0,
    "stale-room-version": 0
  });

  useEffect(() => {
    latestRoomRef.current = room;
  }, [room]);

  useEffect(() => {
    const routeToken = ++roomRouteTokenRef.current;
    shouldReconnectRef.current = true;
    reconnectAttemptRef.current = 0;
    eventCursorRef.current = createInitialRoomEventCursor();
    staleEventCountsRef.current = {
      "room-mismatch": 0,
      "stale-event-sequence": 0,
      "stale-room-version": 0
    };
    latestRoomRef.current = null;
    setRoom(null);
    setPreview(null);
    setHydratedSessionState(null);
    setError(null);
    setHydrationState("loading");
    setConnectionState("disconnected");

    void hydrateRouteRoom(routeToken);

    return () => {
      shouldReconnectRef.current = false;
      clearTimers();
      disconnectSocket();
    };
  }, [normalizedRoomCode]);

  useEffect(() => {
    if (!room) {
      disconnectSocket();
      setConnectionState("disconnected");
      return;
    }

    connectSocket();

    return () => {
      disconnectSocket();
    };
  }, [room?.id, normalizedRoomCode]);

  useEffect(() => {
    if (!room?.countdownEndsAt || room.status !== "countdown") {
      return;
    }

    const refreshDelayMs = Math.max(0, new Date(room.countdownEndsAt).getTime() - Date.now()) + 150;
    const timeoutId = window.setTimeout(() => {
      void hydrateRouteRoom(roomRouteTokenRef.current, true);
    }, refreshDelayMs);

    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [room?.countdownEndsAt, room?.status]);

  async function hydrateRouteRoom(routeToken: number, preserveCurrentRoom = false) {
    if (!preserveCurrentRoom) {
      setHydrationState("loading");
    }

    setError(null);

    try {
      const snapshot = await getMultiplayerReconnectSnapshot(normalizedRoomCode);

      if (!isActiveRoute(routeToken)) {
        return;
      }

      applyAuthoritativeRoom(snapshot.data.room, snapshot.data.sessionState, 0);
      rememberRoomCode(normalizedRoomCode);
      return;
    } catch (snapshotError) {
      if (!isActiveRoute(routeToken)) {
        return;
      }

      if (snapshotError instanceof ApiError && snapshotError.status === 404) {
        clearRememberedRoomCode(normalizedRoomCode);
        setRoom(null);
        setPreview(null);
        setHydratedSessionState(null);
        setError("That room code does not exist.");
        setHydrationState("error");
        return;
      }

      if (!(snapshotError instanceof ApiError) || snapshotError.status !== 403) {
        if (preserveCurrentRoom) {
          setError(snapshotError instanceof Error ? snapshotError.message : "Unable to refresh the live room.");
          return;
        }

        const message = snapshotError instanceof Error ? snapshotError.message : "Unable to load room.";
        setError(message);
        setHydrationState("error");
        return;
      }
    }

    try {
      const previewResponse = await getMultiplayerRoomPreview(normalizedRoomCode);

      if (!isActiveRoute(routeToken)) {
        return;
      }

      clearRememberedRoomCode(normalizedRoomCode);
      eventCursorRef.current = createInitialRoomEventCursor();
      latestRoomRef.current = null;
      setPreview(previewResponse.data);
      setRoom(null);
      setHydratedSessionState(null);
      setHydrationState("preview");
    } catch (previewError) {
      if (!isActiveRoute(routeToken)) {
        return;
      }

      const message = previewError instanceof Error ? previewError.message : "Unable to load room.";
      setError(message);
      setHydrationState("error");
    }
  }

  async function rehydrateRoomAfterReconnect(routeToken: number, socketToken: number) {
    const snapshot = await getMultiplayerReconnectSnapshot(normalizedRoomCode);

    if (!isActiveSocket(routeToken, socketToken)) {
      return false;
    }

    applyAuthoritativeRoom(snapshot.data.room, snapshot.data.sessionState, 0);
    rememberRoomCode(normalizedRoomCode);
    return true;
  }

  function connectSocket() {
    if (typeof window === "undefined" || !latestRoomRef.current) {
      return;
    }

    if (socketRef.current && (socketRef.current.readyState === WebSocket.OPEN || socketRef.current.readyState === WebSocket.CONNECTING)) {
      return;
    }

    clearTimers();

    const socket = new WebSocket(getMultiplayerGatewayUrl());
    const socketToken = ++socketTokenRef.current;
    socketRef.current = socket;
    intentionalSocketRef.current = null;
    setConnectionState(reconnectAttemptRef.current > 0 ? "reconnecting" : "connecting");

    socket.addEventListener("open", () => {
      if (!isActiveSocket(roomRouteTokenRef.current, socketToken)) {
        return;
      }

      setConnectionState(reconnectAttemptRef.current > 0 ? "reconnecting" : "connecting");
    });

    socket.addEventListener("message", (event) => {
      if (!isActiveSocket(roomRouteTokenRef.current, socketToken)) {
        return;
      }

      void handleGatewayMessage(event.data, socketToken);
    });

    socket.addEventListener("close", () => {
      clearTimers();

      if (intentionalSocketRef.current === socket) {
        intentionalSocketRef.current = null;
        return;
      }

      if (!isActiveSocket(roomRouteTokenRef.current, socketToken)) {
        return;
      }

      socketRef.current = null;

      if (!shouldReconnectRef.current || !latestRoomRef.current) {
        setConnectionState("disconnected");
        return;
      }

      scheduleReconnect();
    });

    socket.addEventListener("error", () => {
      if (!isActiveSocket(roomRouteTokenRef.current, socketToken)) {
        return;
      }

      setConnectionState(reconnectAttemptRef.current > 0 ? "reconnecting" : "connecting");
    });
  }

  function disconnectSocket() {
    clearTimers();

    if (socketRef.current) {
      intentionalSocketRef.current = socketRef.current;
      const socket = socketRef.current;
      socketRef.current = null;
      socket.close();
    }
  }

  function clearTimers() {
    if (reconnectTimerRef.current) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }

    if (heartbeatTimerRef.current) {
      window.clearInterval(heartbeatTimerRef.current);
      heartbeatTimerRef.current = null;
    }
  }

  function scheduleReconnect() {
    clearTimers();
    reconnectAttemptRef.current += 1;

    const delayMs = getReconnectDelayMs(reconnectAttemptRef.current);
    setConnectionState("reconnecting");

    reconnectTimerRef.current = window.setTimeout(() => {
      if (!shouldReconnectRef.current || !latestRoomRef.current) {
        setConnectionState("disconnected");
        return;
      }

      connectSocket();
    }, delayMs);
  }

  function startHeartbeatLoop(socketToken: number) {
    if (heartbeatTimerRef.current) {
      window.clearInterval(heartbeatTimerRef.current);
    }

    heartbeatTimerRef.current = window.setInterval(() => {
      if (!isActiveSocket(roomRouteTokenRef.current, socketToken)) {
        clearTimers();
        return;
      }

      sendGatewayEvent({ type: "player.heartbeat", payload: {} });
    }, HEARTBEAT_INTERVAL_MS);
  }

  async function handleGatewayMessage(raw: string, socketToken: number) {
    let event: MultiplayerGatewayServerEvent<unknown>;

    try {
      event = JSON.parse(raw) as MultiplayerGatewayServerEvent<unknown>;
    } catch {
      return;
    }

    if (event.type === "connection.ready") {
      try {
        setConnectionState(reconnectAttemptRef.current > 0 ? "reconnecting" : "connecting");
        const rehydrated = await rehydrateRoomAfterReconnect(roomRouteTokenRef.current, socketToken);

        if (!rehydrated || !isActiveSocket(roomRouteTokenRef.current, socketToken)) {
          return;
        }

        subscribeToRoom();
        startHeartbeatLoop(socketToken);
        reconnectAttemptRef.current = 0;
        setConnectionState("connected");
        return;
      } catch (rehydrationError) {
        if (!isActiveSocket(roomRouteTokenRef.current, socketToken)) {
          return;
        }

        if (rehydrationError instanceof ApiError && (rehydrationError.status === 403 || rehydrationError.status === 404)) {
          disconnectSocket();
          await hydrateRouteRoom(roomRouteTokenRef.current);
          setConnectionState("disconnected");
          return;
        }

        setError(rehydrationError instanceof Error ? rehydrationError.message : "Unable to recover the live room.");
        disconnectSocket();
        scheduleReconnect();
        return;
      }
    }

    if (event.type === "connection.heartbeat_ack") {
      setConnectionState("connected");
      return;
    }

    const rejectionReason = getRoomEventRejectionReason(eventCursorRef.current, event);

    if (rejectionReason) {
      staleEventCountsRef.current[rejectionReason] += 1;

      if (multiplayerDiagnosticsEnabled && staleEventCountsRef.current[rejectionReason] % STALE_EVENT_LOG_SAMPLE_RATE === 0) {
        console.warn("Ignored stale multiplayer room event.", {
          rejectionReason,
          roomCode: normalizedRoomCode,
          event,
          cursor: eventCursorRef.current,
          staleCounts: staleEventCountsRef.current
        });
      }

      return;
    }

    eventCursorRef.current = commitRoomEvent(eventCursorRef.current, event);

    switch (event.type) {
      case "room.snapshot": {
        const payload = event.payload as MultiplayerRoomSnapshotEventPayload;
        applyAuthoritativeRoom(payload.room, payload.sessionState, event.eventSequence);
        return;
      }

      case "room.countdown": {
        const payload = event.payload as MultiplayerRoomCountdownEventPayload;
        setRoom((current) => {
          if (!current) {
            return current;
          }

          const nextRoom: MultiplayerRoomState = {
            ...current,
            roomVersion: event.roomVersion,
            status: "countdown",
            countdownEndsAt: payload.countdownEndsAt,
            countdownRemainingMs: payload.countdownRemainingMs,
            raceStartsAt: payload.raceStartsAt,
            startedRoundIndex: payload.startedRoundIndex,
            isLocked: payload.isLocked
          };

          latestRoomRef.current = nextRoom;
          return nextRoom;
        });
        return;
      }

      case "room.standings": {
        const payload = event.payload as MultiplayerRoomStandingsEventPayload;
        setRoom((current) => {
          if (!current) {
            return current;
          }

          const nextRoom: MultiplayerRoomState = {
            ...current,
            roomVersion: event.roomVersion,
            standings: payload.standings,
            finalPlacements:
              current.status === "completed"
                ? payload.standings.filter((entry) => entry.finalPlace !== null)
                : current.finalPlacements
          };

          latestRoomRef.current = nextRoom;
          return nextRoom;
        });
        return;
      }

      case "room.finished": {
        const payload = event.payload as MultiplayerRoomFinishedEventPayload;
        setRoom((current) => {
          if (!current) {
            return current;
          }

          const nextRoom: MultiplayerRoomState = {
            ...current,
            roomVersion: event.roomVersion,
            status: "completed",
            endedAt: payload.finishedAt,
            finalPlacements: payload.placements
          };

          latestRoomRef.current = nextRoom;
          return nextRoom;
        });
        return;
      }

      case "room.left":
        clearRememberedRoomCode(normalizedRoomCode);
        eventCursorRef.current = createInitialRoomEventCursor();
        latestRoomRef.current = null;
        setRoom(null);
        setHydratedSessionState(null);
        setPreview(null);
        setHydrationState("preview");
        setConnectionState("disconnected");
        disconnectSocket();
        return;

      case "room.error": {
        const payload = event.payload as { message?: string };
        setError(payload.message ?? "Multiplayer connection error.");
        return;
      }
    }
  }

  function applyAuthoritativeRoom(nextRoom: MultiplayerRoomState, sessionState: GameSessionState | null | undefined, eventSequence: number) {
    const currentRoom = latestRoomRef.current;
    const hydratedRoom: MultiplayerRoomState = {
      ...nextRoom,
      localPlayerId: nextRoom.localPlayerId ?? currentRoom?.localPlayerId ?? null,
      localSessionId: nextRoom.localSessionId ?? currentRoom?.localSessionId ?? sessionState?.id ?? null
    };

    eventCursorRef.current = {
      roomId: hydratedRoom.id,
      roomVersion: hydratedRoom.roomVersion,
      eventSequence
    };
    latestRoomRef.current = hydratedRoom;
    setRoom(hydratedRoom);

    if (sessionState !== undefined) {
      setHydratedSessionState(sessionState);
    }

    setPreview(null);
    setHydrationState("ready");
    setError(null);
  }

  function subscribeToRoom() {
    sendGatewayEvent({
      type: "room.subscribe",
      roomVersion: latestRoomRef.current ? eventCursorRef.current.roomVersion : undefined,
      payload: {
        roomCode: normalizedRoomCode
      }
    });
  }

  function sendGatewayEvent(event: { type: string; roomVersion?: number; payload?: Record<string, unknown> }) {
    const socket = socketRef.current;

    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return;
    }

    socket.send(
      encodeGatewayEvent({
        type: event.type as never,
        roomVersion: event.roomVersion ?? (latestRoomRef.current ? eventCursorRef.current.roomVersion : undefined),
        payload: event.payload ?? {}
      })
    );
  }

  function join() {
    startTransition(async () => {
      setError(null);

      try {
        const currentRoomVersion = latestRoomRef.current?.roomVersion ?? eventCursorRef.current.roomVersion;
        const response = await joinMultiplayerRoom(normalizedRoomCode, currentRoomVersion > 0 ? currentRoomVersion : undefined);
        rememberRoomCode(normalizedRoomCode);
        applyAuthoritativeRoom(response.data, null, 0);
      } catch (joinError) {
        setError(joinError instanceof Error ? joinError.message : "Unable to join room.");
      }
    });
  }

  function leave() {
    const currentRoom = latestRoomRef.current;

    if (!currentRoom) {
      return;
    }

    startTransition(async () => {
      try {
        await leaveMultiplayerRoom(currentRoom.id, currentRoom.roomVersion);
        clearRememberedRoomCode(normalizedRoomCode);
        eventCursorRef.current = createInitialRoomEventCursor();
        latestRoomRef.current = null;
        setPreview(null);
        setRoom(null);
        setHydratedSessionState(null);
        setHydrationState("loading");
        setConnectionState("disconnected");
        disconnectSocket();
        window.location.assign("/multiplayer");
      } catch (leaveError) {
        setError(leaveError instanceof Error ? leaveError.message : "Unable to leave room.");
      }
    });
  }

  function resetToLobby() {
    const currentRoom = latestRoomRef.current;

    if (!currentRoom) {
      return;
    }

    startTransition(async () => {
      try {
        const response = await resetMultiplayerRoom(currentRoom.id, currentRoom.roomVersion);
        applyAuthoritativeRoom(response.data, undefined, 0);
      } catch (resetError) {
        setError(resetError instanceof Error ? resetError.message : "Unable to reopen the lobby.");
      }
    });
  }

  function toggleReady(ready: boolean) {
    const currentRoom = latestRoomRef.current;

    if (!currentRoom) {
      return;
    }

    startTransition(async () => {
      try {
        const response = await setMultiplayerReady(currentRoom.id, ready, currentRoom.roomVersion);
        applyAuthoritativeRoom(response.data, undefined, 0);
      } catch (readyError) {
        setError(readyError instanceof Error ? readyError.message : "Unable to update readiness.");
      }
    });
  }

  function startCountdown() {
    const currentRoom = latestRoomRef.current;

    if (!currentRoom) {
      return;
    }

    startTransition(async () => {
      try {
        const response = await startMultiplayerCountdown(currentRoom.id, currentRoom.roomVersion);
        applyAuthoritativeRoom(response.data, undefined, 0);
      } catch (countdownError) {
        setError(countdownError instanceof Error ? countdownError.message : "Unable to start countdown.");
      }
    });
  }

  return {
    room,
    preview,
    hydratedSessionState,
    hydrationState,
    connectionState,
    error,
    isPending,
    join,
    leave,
    resetToLobby,
    toggleReady,
    startCountdown,
    refresh: () => hydrateRouteRoom(roomRouteTokenRef.current, true)
  };

  function isActiveRoute(routeToken: number) {
    return routeToken === roomRouteTokenRef.current;
  }

  function isActiveSocket(routeToken: number, socketToken: number) {
    return isActiveRoute(routeToken) && socketToken === socketTokenRef.current;
  }
}

function getReconnectDelayMs(attempt: number) {
  const baseDelay = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1));
  return baseDelay + Math.floor(Math.random() * RECONNECT_JITTER_MS);
}

function getRememberedRoomCode() {
  if (typeof window === "undefined") {
    return null;
  }

  return window.localStorage.getItem("typ-nique:last-multiplayer-room");
}

function rememberRoomCode(roomCode: string) {
  if (typeof window === "undefined") {
    return;
  }

  window.localStorage.setItem("typ-nique:last-multiplayer-room", roomCode);
}

function clearRememberedRoomCode(roomCode?: string) {
  if (typeof window === "undefined") {
    return;
  }

  const remembered = getRememberedRoomCode();

  if (!roomCode || remembered === roomCode) {
    window.localStorage.removeItem("typ-nique:last-multiplayer-room");
  }
}
