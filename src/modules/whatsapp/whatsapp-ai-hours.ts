/**
 * The AI schedule reads branch hours through the ONE shared rule in
 * `scheduling/branch-hours.ts`, the same rule booking uses, so "is the clinic
 * open?" can never get two answers. Re-exported under the names this module
 * has always exported.
 */
export {
  isOpenAt,
  type BranchHoursRow as HoursRow,
} from '../scheduling/branch-hours';
