import { MultiplayerRoomClient } from "../../../../components/multiplayer-room-client";
import { SiteShell } from "../../../../components/site-shell";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export default async function MultiplayerRoomPage({
  params
}: {
  params: Promise<{ roomCode: string }>;
}) {
  const resolvedParams = await params;

  return (
    <SiteShell>
      <MultiplayerRoomClient key={resolvedParams.roomCode} roomCode={resolvedParams.roomCode} />
    </SiteShell>
  );
}
