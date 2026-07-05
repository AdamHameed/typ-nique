-- DropIndex
DROP INDEX "MultiplayerMatchPlayer_multiplayerMatchId_idx";

-- AlterTable
ALTER TABLE "MultiplayerMatch" ALTER COLUMN "challengeIds" DROP DEFAULT,
ALTER COLUMN "updatedAt" DROP DEFAULT;

-- RenameIndex
ALTER INDEX "MultiplayerMatchPlayer_matchId_connectionStatus_lastHeartbeatAt" RENAME TO "MultiplayerMatchPlayer_multiplayerMatchId_connectionStatus__idx";

-- RenameIndex
ALTER INDEX "MultiplayerMatchPlayer_matchId_finalPlace_idx" RENAME TO "MultiplayerMatchPlayer_multiplayerMatchId_finalPlace_idx";

-- RenameIndex
ALTER INDEX "MultiplayerMatchPlayer_matchId_finalPlace_key" RENAME TO "MultiplayerMatchPlayer_multiplayerMatchId_finalPlace_key";

-- RenameIndex
ALTER INDEX "MultiplayerMatchPlayer_matchId_gameSessionId_key" RENAME TO "MultiplayerMatchPlayer_multiplayerMatchId_gameSessionId_key";

-- RenameIndex
ALTER INDEX "MultiplayerMatchPlayer_matchId_joinedAt_idx" RENAME TO "MultiplayerMatchPlayer_multiplayerMatchId_joinedAt_idx";

-- RenameIndex
ALTER INDEX "MultiplayerMatchPlayer_matchId_playerSessionId_key" RENAME TO "MultiplayerMatchPlayer_multiplayerMatchId_playerSessionId_key";

-- RenameIndex
ALTER INDEX "MultiplayerMatchPlayer_matchId_userId_key" RENAME TO "MultiplayerMatchPlayer_multiplayerMatchId_userId_key";
