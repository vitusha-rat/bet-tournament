export interface TournamentView {
  id: string;
  name: string;
  startsAt: string;
  endsAt: string;
  status: 'upcoming' | 'running' | 'finished';
}

export interface Leaderboard {
  tournamentId: string;
  top: { rank: number; playerId: string; points: number }[];
  me: { playerId: string; points: number; rank: number | null } | null;
}

async function json<T>(res: Response, what: string): Promise<T> {
  if (!res.ok) throw new Error(`${what}: HTTP ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

export async function createTournament(api: string, adminKey: string, name: string, startsInMs: number, durationMs: number): Promise<TournamentView> {
  const startsAt = new Date(Date.now() + startsInMs).toISOString();
  const endsAt = new Date(Date.now() + startsInMs + durationMs).toISOString();
  const res = await fetch(`${api}/tournaments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-key': adminKey },
    body: JSON.stringify({ name, startsAt, endsAt }),
  });
  return json<TournamentView>(res, 'create tournament');
}

export async function getTournament(api: string, id: string): Promise<TournamentView> {
  return json<TournamentView>(await fetch(`${api}/tournaments/${id}`), 'get tournament');
}

interface WireBoard {
  tournamentId: string;
  top: { rank: number; playerId: string; points: string }[];
  me: { playerId: string; points: string; rank: number | null } | null;
}

/** The API sends points as decimal strings (they can exceed 2^53); the checks here only use small values. */
export async function getLeaderboard(api: string, id: string, playerId?: string): Promise<Leaderboard> {
  const res = await fetch(`${api}/tournaments/${id}/leaderboard`, { headers: playerId ? { 'x-player-id': playerId } : {} });
  const board = await json<WireBoard>(res, 'get leaderboard');
  return {
    tournamentId: board.tournamentId,
    top: board.top.map((e) => ({ ...e, points: Number(e.points) })),
    me: board.me && { ...board.me, points: Number(board.me.points) },
  };
}
