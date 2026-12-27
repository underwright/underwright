/** Public `underwright/boards` surface (ADR-0015): the per-repo rollup read
 *  plus the board renderer and dashboard session helpers, so a plugin route
 *  (ServeDeps.extraRoutes) can serve board pages behind the same sign-in. */
export { buildRepoBoards, loadRepoBoards, repoBoardData } from "./repo-boards.js";
export type { RepoBoardInputs, RepoBoardRollup, RepoBoards, RepoBoardTask } from "./repo-boards.js";
export { dashboardAuth, parseTaskQuery, renderDashboard, sessionCookie } from "./dashboard.js";
export type { BoardScope, DashboardAuth, DashboardData, TaskListQuery } from "./dashboard.js";
