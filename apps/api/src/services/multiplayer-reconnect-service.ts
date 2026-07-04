import type { MultiplayerRoomReconnectSnapshot } from "@typ-nique/types";
import { getGameSessionState } from "./game-service.js";
import {
  getMultiplayerRoom,
  getMultiplayerRoomByCode,
  type MultiplayerActor
} from "./multiplayer-service.js";

export async function getMultiplayerReconnectSnapshot(matchId: string, actor: MultiplayerActor): Promise<MultiplayerRoomReconnectSnapshot> {
  const room = await getMultiplayerRoom(matchId, actor);
  const sessionState = room.localSessionId
    ? await getGameSessionState(room.localSessionId, actor).catch(() => null)
    : null;

  return {
    reason: "reconnect-sync",
    room,
    sessionState
  };
}

export async function getMultiplayerReconnectSnapshotByCode(
  roomCode: string,
  actor: MultiplayerActor
): Promise<MultiplayerRoomReconnectSnapshot> {
  const room = await getMultiplayerRoomByCode(roomCode, actor);
  const sessionState = room.localSessionId
    ? await getGameSessionState(room.localSessionId, actor).catch(() => null)
    : null;

  return {
    reason: "reconnect-sync",
    room,
    sessionState
  };
}
