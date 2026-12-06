import { createProviderTestRouteHandlers } from "@/app/api/settings/providers/[providerId]/test/handlers";

export const runtime = "nodejs";

export const { POST } = createProviderTestRouteHandlers();
