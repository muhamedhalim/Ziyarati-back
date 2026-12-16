import { randomUUID } from 'node:crypto';
import { AI_TOOL } from './ai-tools.constants';
import { type ToolResult } from './ai-tool-args';
import { AiToolHandlerBase, type AiToolRoutes, type AiToolHandlerCore, type AiToolHandlerDeps } from './ai-tool-handler.base';
import type { PublicDiscoveryService } from '../../public-discovery/public-discovery.service';
import type { BranchService } from '../../tenant/branch.service';
import type { ToolContext } from './ai-tool-dispatch.service';
import {
  classificationHint,
  providerFilterFromArgs,
} from './provider-filter-args';

// Moved verbatim out of `AiToolDispatchService` (Phase 4 / S-01).
//
// The F-28 WhatsApp "working set" (`remembered` / `rememberOwnClinicSelection`)
// and its pinned block (`describeOwnClinicContext`) were removed: on WhatsApp
// the booking selection is now owned by the `booking_*` state machine
// (`WhatsappBookingToolHandler`), and these lists are staff/dashboard tools.
export class OwnClinicToolHandler extends AiToolHandlerBase {
  private readonly branches: BranchService;
  private readonly discovery: PublicDiscoveryService;

  constructor(deps: OwnClinicToolDeps) {
    super(deps);
    this.branches = deps.branches;
    this.discovery = deps.discovery;
  }

  /** The own-clinic discovery tools this handler runs (see `AiToolRoute`). */
  routes(): AiToolRoutes {
    return {
      [AI_TOOL.LIST_CLINIC_BRANCHES]: {
        run: (ctx) => this.listClinicBranches(ctx),
      },
      [AI_TOOL.LIST_CLINIC_DOCTORS]: {
        run: (ctx, args) => this.listClinicDoctors(ctx, args),
      },
      [AI_TOOL.LIST_CLINIC_SERVICES]: {
        run: (ctx, args) => this.listClinicServices(ctx, args),
      },
    };
  }
  /**
   * A clinic with ONE active branch has no choice to make, so a call that omits
   * `branchId` means that branch. A guest's branch comes from the booking
   * session instead, and a supplied id is never replaced.
   */
  async withOnlyBranch(
    ctx: ToolContext,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (this.isGuest(ctx) || (args.branchId ?? '') !== '') return args;
    const active = (await this.branches.findAll(ctx.tenantId)).filter(
      (b) => b.is_active,
    );
    return active.length === 1 ? { ...args, branchId: active[0].id } : args;
  }

  /** THIS clinic's own active branches — id, name, address only (no phone/timezone). */
  async listClinicBranches(ctx: ToolContext): Promise<ToolResult> {
    if (this.isGuest(ctx)) {
      return {
        success: false,
        error: 'This tool is not available in this context (no acting user).',
      };
    }
    return this.run(
      ctx,
      AI_TOOL.LIST_CLINIC_BRANCHES,
      `clinic_branches:${randomUUID()}`,
      {},
      async () => {
        const all = await this.branches.findAll(ctx.tenantId);
        const branches = all
          .filter((b) => b.is_active)
          .map((b) => ({
            id: b.id,
            name: b.name,
            address: b.address ?? null,
          }));
        return {
          toolResult: { success: true, count: branches.length, branches },
          resultJson: { count: branches.length },
        };
      },
    );
  }

  /**
   * Doctors at one of THIS clinic's own branches, or — F-24 — across every
   * active branch when `branchId` is omitted, so a multi-branch clinic can
   * answer a general "who are your doctors?" without demanding a branch
   * choice first.
   */
  async listClinicDoctors(
    ctx: ToolContext,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    if (this.isGuest(ctx)) {
      return {
        success: false,
        error: 'This tool is not available in this context (no acting user).',
      };
    }
    const branchArgPresent =
      args.branchId !== undefined &&
      args.branchId !== null &&
      args.branchId !== '';
    const branchId = branchArgPresent ? this.uuid(args.branchId) : undefined;
    if (branchArgPresent && !branchId) {
      return this.badId('branchId', 'list_clinic_branches');
    }

    const filter = providerFilterFromArgs(args);

    return this.run(
      ctx,
      AI_TOOL.LIST_CLINIC_DOCTORS,
      `clinic_doctors:${randomUUID()}`,
      args,
      async () => {
        let doctors: Awaited<
          ReturnType<typeof this.discovery.listTenantDoctors>
        >;
        if (branchId) {
          // Ownership check INSIDE the executor, before the lookup: a branch
          // id from another tenant must refuse plainly (recorded as a normal
          // FAILED_PERMANENT ledger row via AppError, same as getClinicDetails'
          // not-found path) rather than silently returning an empty doctor
          // list — which reads to the model as "this branch has no doctors"
          // and invites a wrong answer to the patient.
          await this.branches.findOne(ctx.tenantId, branchId);
          doctors = await this.discovery.listBranchDoctors(
            ctx.tenantId,
            branchId,
            filter,
          );
        } else {
          doctors = await this.discovery.listTenantDoctors(
            ctx.tenantId,
            filter,
          );
        }
        return {
          toolResult: {
            success: true,
            count: doctors.length,
            doctors,
            ...(await classificationHint(
              this.discovery,
              ctx.tenantId,
              filter,
              doctors.length,
            )),
          },
          resultJson: { branchId: branchId ?? null, count: doctors.length },
        };
      },
    );
  }

  /**
   * Services (with prices) at one of THIS clinic's own branches, or — F-24 —
   * across every active branch when `branchId` is omitted, so a multi-branch
   * clinic can answer a general "what services do you offer?" without
   * demanding a branch choice first.
   */
  async listClinicServices(
    ctx: ToolContext,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    if (this.isGuest(ctx)) {
      return {
        success: false,
        error: 'This tool is not available in this context (no acting user).',
      };
    }
    const branchArgPresent =
      args.branchId !== undefined &&
      args.branchId !== null &&
      args.branchId !== '';
    const branchId = branchArgPresent ? this.uuid(args.branchId) : undefined;
    if (branchArgPresent && !branchId) {
      return this.badId('branchId', 'list_clinic_branches');
    }

    return this.run(
      ctx,
      AI_TOOL.LIST_CLINIC_SERVICES,
      `clinic_services:${randomUUID()}`,
      args,
      async () => {
        let services: Awaited<
          ReturnType<typeof this.discovery.listTenantServices>
        >;
        if (branchId) {
          // See listClinicDoctors' identical comment above.
          await this.branches.findOne(ctx.tenantId, branchId);
          services = await this.discovery.listBranchServices(
            ctx.tenantId,
            branchId,
          );
        } else {
          services = await this.discovery.listTenantServices(ctx.tenantId);
        }
        return {
          toolResult: {
            success: true,
            count: services.length,
            ...this.servicesForModel(services),
          },
          resultJson: { branchId: branchId ?? null, count: services.length },
        };
      },
    );
  }

  // ─────────────────────────────── Tools ─────────────────────────────────── //

}

/** What this handler uses (audit P-05). */
export type OwnClinicToolDeps = AiToolHandlerCore &
  Pick<AiToolHandlerDeps, 'branches' | 'discovery'>;
