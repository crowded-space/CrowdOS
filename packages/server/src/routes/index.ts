import type { FastifyInstance } from "fastify";

import { agentRoutes } from "./agents.js";
import { browserRoutes } from "./browser.js";
import { healthRoutes } from "./health.js";
import { metricsRoutes } from "./metrics.js";
import { moduleRoutes } from "./modules.js";
import { providerRoutes } from "./providers.js";
import { workspaceRoutes } from "./workspace.js";
import { categoryRoutes } from "./categories.js";
import { channelRoutes } from "./channels.js";
import { channelMountRoutes } from "./channel-mounts.js";
import { messageRoutes } from "./messages.js";
import { threadRoutes } from "./threads.js";
import { filesystemRoutes } from "./filesystem.js";
import { skillRoutes } from "./skills.js";
import { toolRoutes } from "./tools.js";
import { mcpRoutes } from "./mcp.js";
import { studioRoutes } from "./studio.js";
import { eventRoutes } from "./events.js";
import { queueRoutes } from "./queue.js";
import { runsRoutes } from "./runs.js";
import { artifactsRoutes } from "./artifacts.js";
import { approvalsRoutes } from "./approvals.js";
import { searchRoutes } from "./search.js";
import { observabilityRoutes } from "./observability.js";
import { safetyRoutes } from "./safety.js";

export async function registerRoutes(app: FastifyInstance) {
  await app.register(healthRoutes);
  await app.register(metricsRoutes);
  await app.register(agentRoutes);
  await app.register(moduleRoutes);
  await app.register(providerRoutes);
  await app.register(workspaceRoutes);
  await app.register(categoryRoutes);
  await app.register(channelRoutes);
  // ChannelMounts transport: mount get/set, jailed browse, and allowed roots.
  await app.register(channelMountRoutes);
  await app.register(messageRoutes);
  await app.register(threadRoutes);
  await app.register(filesystemRoutes);
  await app.register(skillRoutes);
  await app.register(toolRoutes);
  await app.register(mcpRoutes);
  await app.register(studioRoutes);
  await app.register(eventRoutes);
  await app.register(queueRoutes);
  await app.register(runsRoutes);
  await app.register(artifactsRoutes);
  await app.register(approvalsRoutes);
  await app.register(searchRoutes);
  await app.register(observabilityRoutes);
  // Safety transport: channel/workspace fsPolicy + approval-grant management.
  await app.register(safetyRoutes);
  // Browser transport: live-view state/action/open/close for the operator panel.
  await app.register(browserRoutes);
}
