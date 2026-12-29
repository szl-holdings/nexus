import { createFileRoute } from "@tanstack/react-router";
import { idleProbes } from "@/lib/nexus/telemetry";

export const Route = createFileRoute("/api/probes")({
  server: {
    handlers: {
      GET: async () => {
        // Nitro/browser Fetch cannot verify raw framing through an early SSE
        // event. Never promote that observation or initiate a fallback POST.
        return Response.json(idleProbes().map((probe) => ({
          ...probe, detail: "strict source-bound transport unavailable",
        })), { status: 503, headers: { "cache-control": "no-store" } });
      },
    },
  },
});
