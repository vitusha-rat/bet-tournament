import { sql, type SQL } from 'drizzle-orm';
import type { Tx } from '../db/db.module.js';

export const START_BALANCE = '1000.00';
/** The smallest stake the demo API accepts; below it the player can only top up. */
export const MIN_STAKE = '1.00';

export class InsufficientFundsError extends Error {
  constructor(readonly balance: string) {
    super('Insufficient funds');
  }
}

export class TopUpNotNeededError extends Error {}

/** Gives every listed player without a wallet the starting balance, booked as a grant. `players` yields one text column. */
export async function ensureWallets(tx: Tx, players: SQL): Promise<void> {
  await tx.execute(sql`
    WITH created AS (
      INSERT INTO game.wallets (player_id, balance)
      SELECT p, ${START_BALANCE}::numeric FROM (${players}) AS s(p)
      ON CONFLICT (player_id) DO NOTHING
      RETURNING player_id
    )
    INSERT INTO game.wallet_ops (player_id, kind, amount) SELECT player_id, 'grant', ${START_BALANCE}::numeric FROM created`);
}

/**
 * Books ledger entries and moves the balances by them in one statement. An entry the bet already has is skipped,
 * so a repeated call cannot move money twice. `entries` yields (player_id, kind, amount, bet_id).
 */
export async function book(tx: Tx, entries: SQL): Promise<void> {
  await tx.execute(sql`
    WITH booked AS (
      INSERT INTO game.wallet_ops (player_id, kind, amount, bet_id)
      SELECT player_id, kind, amount, bet_id FROM (${entries}) AS e(player_id, kind, amount, bet_id)
      ON CONFLICT (bet_id, kind) WHERE bet_id IS NOT NULL DO NOTHING
      RETURNING player_id, amount
    )
    UPDATE game.wallets w SET balance = w.balance + t.total, updated_at = clock_timestamp()
    FROM (SELECT player_id, sum(amount) AS total FROM booked GROUP BY player_id) t
    WHERE w.player_id = t.player_id`);
}

/** Creates the wallet if needed and locks it for the rest of the transaction. */
export async function lockWallet(tx: Tx, playerId: string): Promise<string> {
  await ensureWallets(tx, sql`VALUES (${playerId}::text)`);
  const { rows } = await tx.execute<{ balance: string }>(
    sql`SELECT balance::text FROM game.wallets WHERE player_id = ${playerId} FOR UPDATE`,
  );
  return rows[0]!.balance;
}

/** Refills an empty wallet back to the starting balance; refused while the player can still afford the smallest stake. */
export async function topUp(tx: Tx, playerId: string): Promise<string> {
  await lockWallet(tx, playerId);
  const { rows } = await tx.execute<{ balance: string }>(sql`
    WITH w AS (SELECT balance FROM game.wallets WHERE player_id = ${playerId} AND balance < ${MIN_STAKE}::numeric),
    booked AS (
      INSERT INTO game.wallet_ops (player_id, kind, amount)
      SELECT ${playerId}, 'topup', ${START_BALANCE}::numeric - balance FROM w
      RETURNING amount
    )
    UPDATE game.wallets SET balance = ${START_BALANCE}::numeric, updated_at = clock_timestamp()
    WHERE player_id = ${playerId} AND EXISTS (SELECT 1 FROM booked)
    RETURNING balance::text`);
  if (!rows[0]) throw new TopUpNotNeededError();
  return rows[0].balance;
}
