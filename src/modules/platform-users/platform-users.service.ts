import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';

import { User } from '../../entities/Auth&RBAC/User';
import { AppError, ErrorCode } from '../../common/errors';
import { isUniqueViolation } from '../../common/errors/typeorm-error.mapper';
import { ROLE } from '../../rbac/rbac.constants';
import { seededAdminEmail } from '../../seed/admin.seed';
import { AuthService } from '../auth/auth.service';
import {
  PLATFORM_ADMIN_AUDIT_ACTION,
  PlatformAdminAuditService,
} from '../platform/platform-admin-audit.service';

import { QueryPlatformUsersDto } from './dto/query-platform-users.dto';
import { UpdateUserEmailDto } from './dto/update-user-email.dto';

export interface PlatformUserSummary {
  id: string;
  fullName: string | null;
  email: string | null;
  roles: string[];
  tenant: { id: string; name: string } | null;
  isActive: boolean;
  lastLoginAt: Date | null;
  createdAt: Date;
}

/** Why an email change was refused with 422 — the UI keys its message on this. */
export type EmailChangeRefusal = 'SAME_EMAIL' | 'BOOTSTRAP_ADMIN';

/**
 * Super Admin directory of EVERY login account on the platform (`users`, all
 * tenants plus platform scope) and the one mutation it offers: correcting a
 * user's login email.
 *
 * `users.email` is the single source of truth for the login identifier —
 * authentication is first-party (bcrypt + JWT, no external identity
 * provider), the JWT carries only `sub` (the user id), and every request
 * re-reads the principal by id. Changing the column is therefore the whole
 * change: the old address stops matching at login immediately, and every
 * relation (tenant, roles, bookings, records, audit history) hangs off the
 * unchanged id.
 *
 * Excluded on purpose:
 *  - Per-clinic AI-bot actors (`ai-bot` role): not people, never log in, and
 *    `WhatsappBotActorService` finds them BY EMAIL — renaming one would make it
 *    mint a duplicate bot. They are invisible here and 404 on mutation.
 *  - B2C patients (`patients` table): a separate identity store, not RBAC users.
 */
@Injectable()
export class PlatformUsersService {
  private readonly logger = new Logger(PlatformUsersService.name);

  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly dataSource: DataSource,
    private readonly authService: AuthService,
    private readonly audit: PlatformAdminAuditService,
  ) {}

  // ────────────────────────────────── Reads ──────────────────────────────── //

  async list(query: QueryPlatformUsersDto): Promise<{
    data: PlatformUserSummary[];
    total: number;
    page: number;
    limit: number;
  }> {
    const qb = this.users
      .createQueryBuilder('u')
      .leftJoin('u.tenant', 't')
      .select(['u.id', 'u.full_name', 'u.email', 'u.is_active'])
      .addSelect(['u.last_login_at', 'u.created_at', 't.id', 't.name'])
      .where(this.notBotClause('u'), { botRole: ROLE.AI_BOT });

    if (query.search?.trim()) {
      const term = `%${escapeLike(query.search.trim())}%`;
      qb.andWhere(
        `(u.email ILIKE :term ESCAPE '\\' OR u.full_name ILIKE :term ESCAPE '\\')`,
        { term },
      );
    }
    if (query.role) {
      qb.andWhere(
        `EXISTS (
          SELECT 1 FROM user_roles urf
          INNER JOIN roles rf ON rf.id = urf."roleId"
          WHERE urf."userId" = u.id AND rf.slug = :roleFilter
        )`,
        { roleFilter: query.role },
      );
    }

    // `id` tiebreaker keeps LIMIT/OFFSET pages stable when timestamps collide.
    qb.orderBy('u.created_at', 'DESC')
      .addOrderBy('u.id', 'DESC')
      .skip((query.page - 1) * query.limit)
      .take(query.limit);

    const [rows, total] = await qb.getManyAndCount();
    const roles = await this.rolesFor(rows.map((r) => r.id));

    return {
      data: rows.map((u) => this.toSummary(u, roles.get(u.id) ?? [])),
      total,
      page: query.page,
      limit: query.limit,
    };
  }

  /** Distinct role slugs actually held by listed users — feeds the role filter. */
  async listRoleSlugs(): Promise<string[]> {
    const rows: Array<{ slug: string }> = await this.dataSource.query(
      `SELECT DISTINCT r.slug
         FROM user_roles ur
         INNER JOIN roles r ON r.id = ur."roleId"
         INNER JOIN users u ON u.id = ur."userId" AND u.deleted_at IS NULL
        WHERE r.slug <> $1
        ORDER BY r.slug`,
      [ROLE.AI_BOT],
    );
    return rows.map((r) => r.slug);
  }

  // ──────────────────────────────── Mutation ─────────────────────────────── //

  /**
   * Replaces a user's login email in place. One transaction:
   *
   *  1. `SELECT … FOR UPDATE` on the target row — two Super Admins editing the
   *     same user serialize, and `before` in the audit row is the real value.
   *  2. Case-insensitive clash check against every other live user, for a
   *     clean 409. It cannot survive concurrency alone: the partial unique
   *     index `uq_user_email_global` is the actual guarantee, and a raced
   *     UNIQUE violation is mapped to the same 409.
   *  3. UPDATE `users.email` only (id, tenant, roles, every relation untouched).
   *  4. Burn every unused password-reset / invitation link: they were mailed
   *     to the OLD address — if that was a typo, someone else's inbox may hold
   *     a working link to this account.
   *  5. Audit row written in the SAME transaction (mandatory trail: no audit,
   *     no change). Records actor, target, tenant, old/new email — never any
   *     password, hash or token.
   *
   * After commit: every refresh-token family is revoked, which also kills
   * live access tokens on their next request (`isSessionLive` checks the
   * family) — anyone who signed in through a mis-addressed invitation is out,
   * and the real owner signs back in with the new address. The principal
   * cache drops this user automatically (its TypeORM subscriber fires on the
   * committed `users` update, on every replica).
   */
  async updateEmail(
    targetId: string,
    dto: UpdateUserEmailDto,
    actorUserId: string,
  ): Promise<PlatformUserSummary> {
    const newEmail = dto.email.trim().toLowerCase();

    const result = await this.dataSource
      .transaction(async (manager) => {
        const locked = await manager
          .getRepository(User)
          .createQueryBuilder('u')
          .select(['u.id', 'u.email'])
          .addSelect('u."tenantId"', 'tenant_id')
          .where('u.id = :id', { id: targetId })
          .andWhere(this.notBotClause('u'), { botRole: ROLE.AI_BOT })
          .setLock('pessimistic_write')
          .getRawOne<{
            u_id: string;
            u_email: string | null;
            tenant_id: string | null;
          }>();

        // A bot, a soft-deleted user and a random UUID are indistinguishable.
        if (!locked) throw new AppError(ErrorCode.USER_NOT_FOUND);

        const oldEmail = locked.u_email ?? null;
        if (oldEmail && oldEmail.toLowerCase() === newEmail) {
          throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
            message: 'The new email is the same as the current one',
            publicContext: {
              reason: 'SAME_EMAIL' satisfies EmailChangeRefusal,
            },
          });
        }
        const bootstrap = seededAdminEmail();
        if (bootstrap && oldEmail?.toLowerCase() === bootstrap) {
          throw new AppError(ErrorCode.UNPROCESSABLE_ENTITY, {
            message:
              'This is the bootstrap Super Admin defined by ADMIN_EMAIL; change that setting instead',
            publicContext: {
              reason: 'BOOTSTRAP_ADMIN' satisfies EmailChangeRefusal,
            },
          });
        }

        const clash = await manager
          .getRepository(User)
          .createQueryBuilder('o')
          .select('o.id')
          .where('LOWER(o.email) = :email', { email: newEmail })
          .andWhere('o.id <> :id', { id: targetId })
          .getOne();
        if (clash) throw new AppError(ErrorCode.EMAIL_ALREADY_EXISTS);

        await manager
          .getRepository(User)
          .update({ id: targetId }, { email: newEmail });
        await this.authService.invalidatePasswordSetupTokens(targetId, manager);

        await this.audit.record(
          {
            action: PLATFORM_ADMIN_AUDIT_ACTION.USER_EMAIL_CHANGED,
            userId: actorUserId,
            entityType: 'User',
            entityId: targetId,
            tenantId: locked.tenant_id,
            before: { email: oldEmail },
            after: { email: newEmail },
          },
          manager,
        );
        return { oldEmail };
      })
      .catch((err: unknown) => {
        if (isUniqueViolation(err)) {
          throw new AppError(ErrorCode.EMAIL_ALREADY_EXISTS, { cause: err });
        }
        throw err;
      });

    await this.authService.revokeAllForUser(targetId);
    // Ids only — the addresses live in the audit row, not in log streams.
    this.logger.log(
      `User login email changed: target=${targetId} actor=${actorUserId} hadEmail=${result.oldEmail !== null}`,
    );

    return this.summaryFor(targetId);
  }

  // ──────────────────────────────── Helpers ──────────────────────────────── //

  private notBotClause(alias: string): string {
    return `NOT EXISTS (
      SELECT 1 FROM user_roles urb
      INNER JOIN roles rb ON rb.id = urb."roleId"
      WHERE urb."userId" = ${alias}.id AND rb.slug = :botRole
    )`;
  }

  private async summaryFor(id: string): Promise<PlatformUserSummary> {
    const user = await this.users
      .createQueryBuilder('u')
      .leftJoin('u.tenant', 't')
      .select(['u.id', 'u.full_name', 'u.email', 'u.is_active'])
      .addSelect(['u.last_login_at', 'u.created_at', 't.id', 't.name'])
      .where('u.id = :id', { id })
      .getOne();
    if (!user) throw new AppError(ErrorCode.USER_NOT_FOUND);
    const roles = await this.rolesFor([id]);
    return this.toSummary(user, roles.get(id) ?? []);
  }

  private async rolesFor(userIds: string[]): Promise<Map<string, string[]>> {
    const map = new Map<string, string[]>();
    if (!userIds.length) return map;
    const rows: Array<{ user_id: string; slug: string }> =
      await this.dataSource.query(
        `SELECT ur."userId" AS user_id, r.slug
           FROM user_roles ur
           INNER JOIN roles r ON r.id = ur."roleId"
          WHERE ur."userId" = ANY($1::uuid[])
          ORDER BY r.slug`,
        [userIds],
      );
    for (const row of rows) {
      const list = map.get(row.user_id) ?? [];
      if (!list.includes(row.slug)) list.push(row.slug);
      map.set(row.user_id, list);
    }
    return map;
  }

  private toSummary(u: User, roles: string[]): PlatformUserSummary {
    return {
      id: u.id,
      fullName: u.full_name ?? null,
      email: u.email ?? null,
      roles,
      tenant: u.tenant ? { id: u.tenant.id, name: u.tenant.name } : null,
      isActive: u.is_active,
      lastLoginAt: u.last_login_at ?? null,
      createdAt: u.created_at,
    };
  }
}

/** Escapes LIKE metacharacters so a search for `a_b` or `50%` is literal. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}
