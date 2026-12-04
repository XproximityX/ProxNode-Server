import fs from 'fs';
import path from 'path';
import { PlanType } from './accounts';

/** Append-only, one JSON object per line. Ignored by git (*.log). */
const PATH = path.resolve(__dirname, '..', 'audit.log');
const MAX_RETURNED = 2000;

export type UpgradeSource = 'admin' | 'voucher' | 'paypal' | 'btcpay';

export interface AuditEntry {
  at: number;
  time: string;
  action: 'TIER_UPGRADE' | 'VOUCHER_CREATED' | 'VOUCHER_REVOKED';
  source: UpgradeSource;
  accountId?: string;
  callsign?: string;
  /** e.g. 'T1 -> T2' */
  transition?: string;
  seats?: number;
  plan?: 'T2 PRO' | 'T3 LIFETIME';
  /** Masked: never the full code. */
  voucher?: string;
}

const RANK: Record<PlanType, number> = { FREE: 1, MONTHLY: 2, LIFETIME: 3 };

/** The change it records has already happened, so a failed write is reported rather than thrown. */
function append(entries: Omit<AuditEntry, 'at' | 'time'>[]) {
  const at = Date.now();
  const time = new Date(at).toISOString();
  try {
    fs.appendFileSync(PATH, entries.map((e) => JSON.stringify({ at, time, ...e }) + '\n').join(''), { encoding: 'utf8', mode: 0o600 });
  } catch (err) {
    console.error('Failed to write audit.log:', err, JSON.stringify(entries));
  }
}

/** Records nothing unless `next` is a higher tier than `previous`. */
export function auditUpgrade(e: {
  accountId: string;
  callsign: string;
  previous: PlanType;
  next: PlanType;
  source: UpgradeSource;
  seats: number;
}) {
  const { previous, next, ...rest } = e;
  if (RANK[next] <= RANK[previous]) return;
  append([{ action: 'TIER_UPGRADE', ...rest, transition: `T${RANK[previous]} -> T${RANK[next]}` }]);
}

export function auditVouchers(action: 'VOUCHER_CREATED' | 'VOUCHER_REVOKED', plan: 'MONTHLY' | 'LIFETIME', codes: string[]) {
  append(codes.map((code) => ({
    action,
    source: 'admin' as const,
    plan: plan === 'MONTHLY' ? ('T2 PRO' as const) : ('T3 LIFETIME' as const),
    voucher: `VCH-****-${code.slice(-4)}`,
  })));
}

/** Newest first. A line cut short by a crash is skipped. */
export function readAudit(): AuditEntry[] {
  let text = '';
  try {
    text = fs.readFileSync(PATH, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const entries: AuditEntry[] = [];
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0 && entries.length < MAX_RETURNED; i--) {
    if (!lines[i]) continue;
    try {
      entries.push(JSON.parse(lines[i]));
    } catch {}
  }
  return entries;
}
