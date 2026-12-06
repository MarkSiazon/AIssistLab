import { createActiveProviderRouteHandlers } from "@/app/api/settings/providers/active/handlers";

export const runtime = "nodejs";

export const { POST } = createActiveProviderRouteHandlers();
