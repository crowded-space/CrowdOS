import {
  createRequest,
  createPendingRequest,
  createApprovedRequest,
  getById,
  findPendingByRun,
  listByRun,
  findReusableGrant,
  decide,
  expirePendingApprovals,
  sweepExpired,
  findPending,
  listPendingForWorkspace,
} from "./approval-repository.js";
import type { ApprovalRow, pendingApprovalWithRun } from "./approval-repository.js";
import type {
  ApprovalRequest,
  ApprovalRiskClass,
  ApprovalStatus,
  CreateApprovalInput,
  DecideApprovalInput,
} from "./approval-types.js";
import {
  isApprovalsEnabled,
  computeScopeHash,
  mapVerdictToRiskClass,
  argsPreviewFromCommand,
  APPROVAL_PENDING_TTL_MS,
  APPROVAL_REUSABLE_TTL_MS,
} from "./approval-types.js";

import {
  sweepApprovalsOnce,
  startApprovalSweeper,
  stopApprovalSweeper,
} from "./approval-sweeper.js";
import { emitDecided, type ApprovalDecidedPayload } from "./approval-events.js";

export type { ApprovalRow, pendingApprovalWithRun, ApprovalRequest, ApprovalRiskClass, ApprovalStatus, CreateApprovalInput, DecideApprovalInput, ApprovalDecidedPayload };
export {
  isApprovalsEnabled,
  computeScopeHash,
  mapVerdictToRiskClass,
  argsPreviewFromCommand,
  APPROVAL_PENDING_TTL_MS,
  APPROVAL_REUSABLE_TTL_MS,
  emitDecided,
  sweepApprovalsOnce,
  startApprovalSweeper,
  stopApprovalSweeper,
};

export const approvalGate = {
  create: createRequest,
  createPending: createPendingRequest,
  createApproved: createApprovedRequest,
  getById,
  findPending,
  findPendingByRun,
  listPendingForWorkspace,
  listByRun,
  findReusableGrant,
  decide,
  expirePendingApprovals,
  sweepExpired,
  sweepOnce: sweepApprovalsOnce,
  startSweeper: startApprovalSweeper,
  stopSweeper: stopApprovalSweeper,
  isEnabled: isApprovalsEnabled,
  computeScopeHash,
  mapRisk: mapVerdictToRiskClass,
  argsPreview: argsPreviewFromCommand,
};
