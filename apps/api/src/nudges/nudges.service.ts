import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Clock } from '../common/clock.js';
import { DomainError } from '../common/domain-error.js';
import { DbService } from '../db/db.service.js';
import { Logger } from '../logger/logger.js';
import { PlatformAuditService } from '../platform/admin/platform-audit.service.js';
import type { StaffProfile } from '../platform/admin/platform-auth.service.js';
import { PlatformDbService } from '../platform/admin/platform-db.service.js';
import { PushService } from './push.service.js';

type PTx = Parameters<Parameters<PlatformDbService['tx']>[0]>[0];

export const NUDGE_KEYS = ['no_sales', 'no_payments', 'financing_ready', 'new_investment'] as const;
export type NudgeKey = (typeof NUDGE_KEYS)[number];

/** The places in the app a nudge can open. Staff pick one; nothing outside the app can be linked. */
export const NUDGE_LINKS = [
  { path: '/dashboard', label: 'Dashboard' },
  { path: '/accounting/quick-sale', label: 'Quick sale' },
  { path: '/accounting/invoices', label: 'Invoices' },
  { path: '/accounting/receipts/new', label: 'Record a payment received' },
  { path: '/accounting/supplier-payments', label: 'Payments to suppliers' },
  { path: '/accounting/expenses', label: 'Expenses' },
  { path: '/banking', label: 'Banking' },
  { path: '/inventory', label: 'Inventory' },
  { path: '/halal-finance/funding', label: 'Financing' },
  { path: '/halal-finance/investments', label: 'Investments' },
] as const;

/** What each nudge is about, for the console. */
export const NUDGE_ABOUT: Record<NudgeKey, { name: string; trigger: string }> = {
  no_sales: {
    name: 'No invoices or sales',
    trigger: 'No invoice or sale recorded for the set number of days.',
  },
  no_payments: {
    name: 'No payments in or out',
    trigger: 'No payment received and none made to a supplier for the set number of days.',
  },
  financing_ready: {
    name: 'Ready for financing, not applied',
    trigger:
      'The business’s latest Amanah readiness check says it can apply for financing, and it has no application open or made in the last 90 days.',
  },
  new_investment: {
    name: 'Investment opportunity',
    trigger:
      'An investment opportunity is open that the business has not applied to and has not been told about.',
  },
};

interface Rule {
  key: NudgeKey;
  enabled: boolean;
  title: string;
  body: string;
  link: string;
  quiet_days: number;
  repeat_days: number;
  send_hour: number;
  last_run_on: string | null;
}

interface Target {
  tenant_id: string;
  business: string;
  user_id: string;
  subject_id: string | null;
  opportunity: string | null;
}

/** The hour and the date in Lagos (UTC+1 all year). */
export function lagosNow(now: Date): { hour: number; day: string } {
  const l = new Date(now.getTime() + 3_600_000);
  return { hour: l.getUTCHours(), day: l.toISOString().slice(0, 10) };
}

const fill = (text: string, v: Record<string, string>) =>
  text.replace(/\{(business|days|opportunity)\}/g, (_, k: string) => v[k] ?? '');

/** The extra condition that makes a business due for each nudge. $4 is the rule's quiet days. */
const CONDITION: Record<NudgeKey, { join?: string; where: string }> = {
  no_sales: {
    where: `t.created_at < now() - make_interval(days => $4)
      AND NOT EXISTS (SELECT 1 FROM sales_invoices si
                       WHERE si.tenant_id = t.id AND si.created_at > now() - make_interval(days => $4))`,
  },
  no_payments: {
    where: `t.created_at < now() - make_interval(days => $4)
      AND NOT EXISTS (SELECT 1 FROM receipts r
                       WHERE r.tenant_id = t.id AND r.created_at > now() - make_interval(days => $4))
      AND NOT EXISTS (SELECT 1 FROM supplier_payments sp
                       WHERE sp.tenant_id = t.id AND sp.created_at > now() - make_interval(days => $4))`,
  },
  financing_ready: {
    where: `(SELECT a.eligible_to_apply FROM amanah_index_snapshots a
              WHERE a.tenant_id = t.id ORDER BY a.snapshot_date DESC LIMIT 1) IS TRUE
      AND NOT EXISTS (SELECT 1 FROM funding_applications fa
                       WHERE fa.tenant_id = t.id
                         AND (fa.status IN ('draft', 'submitted', 'under_review', 'additional_info_required')
                              OR fa.created_at > now() - interval '90 days'))`,
  },
  new_investment: {
    join: `JOIN LATERAL (
        SELECT il.id, il.title FROM investment_listings il
         WHERE il.status = 'open'
           AND NOT EXISTS (SELECT 1 FROM investment_applications ia WHERE ia.tenant_id = t.id AND ia.listing_id = il.id)
           AND NOT EXISTS (SELECT 1 FROM nudge_sends x WHERE x.tenant_id = t.id AND x.subject_id = il.id)
         ORDER BY il.created_at DESC LIMIT 1) l ON true`,
    where: 'true',
  },
};

/**
 * The people a nudge goes to: the owners and admins of each business that is due for it. A business is due when it
 * is active, can use the app (a trial, a paid plan or the free plan), is not a vendor-only listing, has not had this
 * nudge within the rule's frequency, and meets the rule's condition. People who turned nudges off are left out, and
 * so is anyone who already had the day's limit. $1 rule key, $2 repeat days, $3 Lagos date, $4 quiet days, $5 limit.
 */
function targetSql(key: NudgeKey): string {
  const c = CONDITION[key];
  return `
    WITH due AS (
      SELECT t.id AS tenant_id, t.name AS business,
             ${c.join ? 'l.id' : 'NULL::uuid'} AS subject_id, ${c.join ? 'l.title' : 'NULL::text'} AS opportunity
        FROM tenants t
        ${c.join ?? ''}
       WHERE t.status = 'active'
         AND NOT EXISTS (SELECT 1 FROM vendor_profiles vp WHERE vp.tenant_id = t.id AND vp.vendor_only)
         AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.tenant_id = t.id
                        AND s.status IN ('trialing', 'active', 'past_due')
                        AND (s.status <> 'trialing' OR s.trial_ends_at > now()))
         AND NOT EXISTS (SELECT 1 FROM nudge_sends ns WHERE ns.tenant_id = t.id AND ns.rule_key = $1
                            AND ns.sent_at > now() - make_interval(days => $2))
         AND $4::int > 0 -- typed even when the condition has no use for it
         AND ${c.where}
       LIMIT 5000
    )
    SELECT d.tenant_id, d.business, d.subject_id, d.opportunity, u.id AS user_id
      FROM due d
      JOIN tenant_users tu ON tu.tenant_id = d.tenant_id AND tu.status = 'active'
      JOIN roles ro ON ro.id = tu.role_id AND ro.key IN ('owner', 'admin')
      JOIN users u ON u.id = tu.user_id AND u.nudges_muted_at IS NULL
     WHERE (SELECT count(*) FROM nudge_sends x
             WHERE x.user_id = u.id AND x.sent_at >= ($3 || 'T00:00:00+01:00')::timestamptz) < $5
     ORDER BY d.tenant_id`;
}

@Injectable()
export class NudgesService {
  constructor(
    @Inject(PlatformDbService) private readonly pdb: PlatformDbService,
    @Inject(DbService) private readonly db: DbService,
    @Inject(PushService) private readonly push: PushService,
    @Inject(PlatformAuditService) private readonly audit: PlatformAuditService,
    @Inject(Clock) private readonly clock: Clock,
    @Inject(Logger) private readonly log: Logger,
  ) {}

  // ------------------------------------------------------------------ sending

  /**
   * Sends every nudge whose hour has come today (Lagos time) and has not gone out yet today. A nudge is claimed
   * before it is sent, so two copies of the API never send it twice. A nudge whose hour passed more than three hours
   * ago waits for tomorrow, so a late restart does not send morning nudges at night.
   */
  async runDue(): Promise<{ sent: number; rules: string[] }> {
    const { hour, day } = lagosNow(this.clock.now());
    const claimed = await this.pdb.tx(async (tx) => {
      const s = (await tx.query(`SELECT paused, daily_limit FROM nudge_settings`)).rows[0];
      if (!s || s.paused) return { rules: [] as Rule[], limit: 0 };
      const r = await tx.query<Rule>(
        `UPDATE nudge_rules SET last_run_on = $1::date
          WHERE enabled AND send_hour <= $2 AND send_hour >= $2 - 3
            AND last_run_on IS DISTINCT FROM $1::date
          RETURNING *`,
        [day, hour],
      );
      return { rules: r.rows, limit: s.daily_limit as number };
    });
    let sent = 0;
    for (const rule of claimed.rules) sent += await this.sendRule(rule, claimed.limit, day);
    if (sent) this.log.info({ sent, rules: claimed.rules.map((r) => r.key) }, 'nudges sent');
    return { sent, rules: claimed.rules.map((r) => r.key) };
  }

  private async targets(tx: PTx, rule: Rule, limit: number, day: string): Promise<Target[]> {
    return (
      await tx.query<Target>(targetSql(rule.key), [
        rule.key,
        rule.repeat_days,
        day,
        rule.quiet_days,
        limit,
      ])
    ).rows;
  }

  /** Sends one nudge to everyone due for it now. Returns how many people it went to. */
  private async sendRule(rule: Rule, limit: number, day: string): Promise<number> {
    const targets = await this.pdb.tx((tx) => this.targets(tx, rule, limit, day));
    if (targets.length === 0) return 0;
    // one nudge of the day per person even when they run several businesses
    const perUser = new Map<string, number>();
    const chosen = targets.filter((t) => {
      const n = (perUser.get(t.user_id) ?? 0) + 1;
      perUser.set(t.user_id, n);
      return n === 1;
    });
    const devices = await this.pdb.tx(
      async (tx) =>
        (
          await tx.query<{
            id: string;
            user_id: string;
            endpoint: string;
            p256dh: string;
            auth: string;
          }>(
            `SELECT id, user_id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ANY($1::uuid[])`,
            [chosen.map((t) => t.user_id)],
          )
        ).rows,
    );
    let sent = 0;
    for (const t of chosen) {
      const values = {
        business: t.business,
        days: String(rule.quiet_days),
        opportunity: t.opportunity ?? 'An investment',
      };
      const title = fill(rule.title, values);
      const body = fill(rule.body, values);
      const mine = devices.filter((d) => d.user_id === t.user_id);
      const pushed = await this.push.sendTo(mine, {
        title,
        body,
        url: rule.link,
        tag: `nudge-${rule.key}`,
      });
      try {
        await this.pdb.tx(async (tx) => {
          await tx.query(
            `INSERT INTO notifications (id, tenant_id, user_id, category, title, body, link, data)
             VALUES ($1, $2, $3, 'reminders', $4, $5, $6, jsonb_build_object('kind', 'nudge', 'rule', $7::text))`,
            [randomUUID(), t.tenant_id, t.user_id, title, body, rule.link, rule.key],
          );
          await tx.query(
            `INSERT INTO nudge_sends (rule_key, tenant_id, user_id, devices, subject_id) VALUES ($1, $2, $3, $4, $5)`,
            [rule.key, t.tenant_id, t.user_id, pushed.reached.length, t.subject_id],
          );
          if (pushed.reached.length)
            await tx.query(
              `UPDATE push_subscriptions SET last_sent_at = now() WHERE id = ANY($1::uuid[])`,
              [pushed.reached],
            );
          if (pushed.gone.length)
            await tx.query(`DELETE FROM push_subscriptions WHERE id = ANY($1::uuid[])`, [
              pushed.gone,
            ]);
        });
        sent += 1;
      } catch (err) {
        this.log.error({ err, rule: rule.key, tenantId: t.tenant_id }, 'nudge not recorded');
      }
    }
    return sent;
  }

  // ------------------------------------------------------------------ admin console

  async overview() {
    const { day } = lagosNow(this.clock.now());
    return this.pdb.tx(async (tx) => {
      const settings = (await tx.query(`SELECT paused, daily_limit FROM nudge_settings`)).rows[0];
      const rules = (await tx.query<Rule & { updated_at: Date }>(`SELECT * FROM nudge_rules`)).rows;
      const sent = (
        await tx.query<{ rule_key: string; people: number; businesses: number; pushed: number }>(
          `SELECT rule_key, count(*)::int AS people, count(DISTINCT tenant_id)::int AS businesses,
                  count(*) FILTER (WHERE devices > 0)::int AS pushed
             FROM nudge_sends WHERE sent_at > now() - interval '7 days' GROUP BY rule_key`,
        )
      ).rows;
      const devices = (
        await tx.query<{ people: number; devices: number }>(
          `SELECT count(DISTINCT user_id)::int AS people, count(*)::int AS devices FROM push_subscriptions`,
        )
      ).rows[0]!;
      const out = [];
      for (const key of NUDGE_KEYS) {
        const r = rules.find((x) => x.key === key)!;
        // who would get it if it went out now: the same rules the sending uses
        const due = await this.targets(tx, r, settings.daily_limit as number, day);
        const s = sent.find((x) => x.rule_key === key);
        out.push({
          key,
          ...NUDGE_ABOUT[key],
          enabled: r.enabled,
          title: r.title,
          body: r.body,
          link: r.link,
          quietDays: r.quiet_days,
          repeatDays: r.repeat_days,
          sendHour: r.send_hour,
          lastRunOn: r.last_run_on ? String(r.last_run_on).slice(0, 10) : null,
          dueNow: { businesses: new Set(due.map((d) => d.tenant_id)).size, people: due.length },
          lastWeek: {
            people: s?.people ?? 0,
            businesses: s?.businesses ?? 0,
            pushed: s?.pushed ?? 0,
          },
        });
      }
      return {
        settings: {
          paused: settings.paused as boolean,
          dailyLimit: settings.daily_limit as number,
        },
        pushEnabled: this.push.enabled,
        devices,
        links: NUDGE_LINKS,
        rules: out,
      };
    });
  }

  async updateRule(
    staff: StaffProfile,
    key: NudgeKey,
    patch: Partial<{
      enabled: boolean;
      title: string;
      body: string;
      link: string;
      quietDays: number;
      repeatDays: number;
      sendHour: number;
    }>,
    ip?: string,
  ) {
    if (patch.link !== undefined && !NUDGE_LINKS.some((l) => l.path === patch.link))
      throw new DomainError('VALIDATION_ERROR', 422, 'Choose one of the places in the app', [
        { path: 'link', message: 'Choose one of the places in the app', code: 'INVALID' },
      ]);
    await this.pdb.tx(async (tx) => {
      const r = await tx.query(
        `UPDATE nudge_rules
            SET enabled = COALESCE($2, enabled),
                title = COALESCE($3, title),
                body = COALESCE($4, body),
                link = COALESCE($5, link),
                quiet_days = COALESCE($6, quiet_days),
                repeat_days = COALESCE($7, repeat_days),
                send_hour = COALESCE($8, send_hour),
                updated_by = $9,
                updated_at = now()
          WHERE key = $1`,
        [
          key,
          patch.enabled ?? null,
          patch.title ?? null,
          patch.body ?? null,
          patch.link ?? null,
          patch.quietDays ?? null,
          patch.repeatDays ?? null,
          patch.sendHour ?? null,
          staff.id,
        ],
      );
      if (!r.rowCount) throw new DomainError('NOT_FOUND', 404, 'No such nudge');
      await this.audit.record(tx, staff, {
        action: 'nudge.updated',
        entityType: 'nudge_rule',
        entityId: key,
        summary: `Changed the "${NUDGE_ABOUT[key].name}" nudge (${Object.keys(patch).join(', ')})`,
        ip,
      });
    });
  }

  async updateSettings(
    staff: StaffProfile,
    patch: Partial<{ paused: boolean; dailyLimit: number }>,
    ip?: string,
  ) {
    await this.pdb.tx(async (tx) => {
      await tx.query(
        `UPDATE nudge_settings SET paused = COALESCE($1, paused), daily_limit = COALESCE($2, daily_limit),
                updated_by = $3, updated_at = now()`,
        [patch.paused ?? null, patch.dailyLimit ?? null, staff.id],
      );
      await this.audit.record(tx, staff, {
        action: 'nudge.settings_updated',
        entityType: 'nudge_settings',
        summary:
          patch.paused === true
            ? 'Paused every nudge'
            : patch.paused === false
              ? 'Started the nudges again'
              : `Set the nudges to at most ${patch.dailyLimit} a person a day`,
        ip,
      });
    });
  }

  /**
   * Sends one nudge now to everyone due for it, whatever its hour. Its frequency and the daily limit still apply,
   * so a business that just had it is not sent it again.
   */
  async sendNow(staff: StaffProfile, key: NudgeKey, ip?: string): Promise<{ sent: number }> {
    const { day } = lagosNow(this.clock.now());
    const { rule, limit } = await this.pdb.tx(async (tx) => ({
      rule: (await tx.query<Rule>(`SELECT * FROM nudge_rules WHERE key = $1`, [key])).rows[0]!,
      limit: (await tx.query(`SELECT daily_limit FROM nudge_settings`)).rows[0]!
        .daily_limit as number,
    }));
    const sent = await this.sendRule(rule, limit, day);
    await this.pdb.tx((tx) =>
      this.audit.record(tx, staff, {
        action: 'nudge.sent_now',
        entityType: 'nudge_rule',
        entityId: key,
        summary: `Sent the "${NUDGE_ABOUT[key].name}" nudge now, to ${sent} ${sent === 1 ? 'person' : 'people'}`,
        ip,
      }),
    );
    return { sent };
  }

  // ------------------------------------------------------------------ a person's own devices

  async mine(userId: string) {
    const muted = await this.db.forUser(
      userId,
      async (tx) =>
        (await tx.query(`SELECT nudges_muted_at FROM users WHERE id = $1`, [userId])).rows[0]
          ?.nudges_muted_at ?? null,
    );
    const devices = await this.pdb.tx(
      async (tx) =>
        (
          await tx.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM push_subscriptions WHERE user_id = $1`,
            [userId],
          )
        ).rows[0]!.n,
    );
    return { publicKey: this.push.publicKey, nudgesOn: muted === null, devices };
  }

  /** Remembers a device this person allowed notifications on. A device signed in as someone else moves to them. */
  async addDevice(
    userId: string,
    d: { endpoint: string; keys: { p256dh: string; auth: string } },
    userAgent?: string,
  ) {
    if (!this.push.enabled)
      throw new DomainError('PUSH_OFF', 409, 'Notifications on devices are not available yet');
    await this.pdb.tx((tx) =>
      tx.query(
        `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (endpoint) DO UPDATE
            SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth,
                user_agent = EXCLUDED.user_agent`,
        [userId, d.endpoint, d.keys.p256dh, d.keys.auth, userAgent?.slice(0, 300) ?? null],
      ),
    );
  }

  async removeDevice(userId: string, endpoint: string) {
    await this.pdb.tx((tx) =>
      tx.query(`DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2`, [
        userId,
        endpoint,
      ]),
    );
  }

  async setNudgesOn(userId: string, on: boolean) {
    await this.db.forUser(userId, (tx) =>
      tx.query(
        `UPDATE users SET nudges_muted_at = CASE WHEN $2 THEN NULL ELSE COALESCE(nudges_muted_at, now()) END
          WHERE id = $1`,
        [userId, on],
      ),
    );
  }
}
