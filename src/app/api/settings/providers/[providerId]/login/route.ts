import { createProviderLoginRouteHandlers } from "@/app/api/settings/providers/[providerId]/login/handlers";

export const runtime = "nodejs";

export const { POST } = createProviderLoginRouteHandlers();
