// The public origin of a gadgets instance. Routes by path prefix to the workshop backend and
// whichever gatekeepers are bound, and serves the workshop frontend for everything else.
//
// Routing config IS the binding set: gatekeepers are discovered by scanning `GATEKEEPER_*` env
// keys, so installing a gatekeeper only requires re-deploying this worker with one more service
// binding — no code or config changes here.
//
// The same worker doubles as the dev router (`pnpm dev-server` at the repo root): dev has no
// `ASSETS` binding, so frontend requests fall through to the backend instead.

// gatekeeper-email's entrypoint: a WorkerEntrypoint whose optional email() handler is present.
type EmailEntrypoint = CloudflareWorkersModule.WorkerEntrypoint &
    Required<Pick<CloudflareWorkersModule.WorkerEntrypoint, "email">>;

export interface Env {
  WORKSHOP_BACKEND: Fetcher;
  /** Present in production (wrangler.jsonc assets stanza); absent in dev. */
  ASSETS?: Fetcher;
  /** Dormant until custom domains + Email Routing exist; the handler ships anyway. */
  GATEKEEPER_EMAIL?: Service<EmailEntrypoint>;
  /**
   * This Worker's version, injected by the service that installed the deployment (no config here
   * declares it). Typed structurally because its shape is not ours to guarantee.
   */
  CF_VERSION_METADATA?: { tag?: unknown };
  /**
   * The path the instance is mounted under on its host, such as `/os`, when another Worker owns
   * the rest of the origin and forwards this prefix here. Unset or empty mounts it at the root.
   */
  BASE_PATH?: string;
  [key: string]: unknown;
}

/** One or more path segments, each led by a slash, with no trailing slash. */
const BASE_PATH_SHAPE = /^(\/[A-Za-z0-9._~-]+)+$/;

/** The instance's mount path from BASE_PATH, "" at the root, or null when it is malformed. */
function basePath(env: Env): string | null {
  if (env.BASE_PATH === undefined) return "";
  if (typeof env.BASE_PATH !== "string") return null;
  const raw = env.BASE_PATH.trim().replace(/\/+$/, "");
  return raw === "" || BASE_PATH_SHAPE.test(raw) ? raw : null;
}

/**
 * Carries the router's version tag to the backend, which reports it to admins as part of the
 * deployment's "modified" check. The backend's copy of this name is ROUTER_VERSION_HEADER in
 * packages/workshop-backend/src/deployment-updates.ts (the router does not depend on
 * workshop-shared). It is a display label, never authority: any request reaching the backend could
 * carry it, which is why the router overwrites whatever value a client sent.
 */
const ROUTER_VERSION_HEADER = "Cloudflare-OS-Router-Version";

/** Forwards `req` to the backend, stamped with this router's version tag. */
function forwardToBackend(req: Request, env: Env): Promise<Response> {
  const tag = env.CF_VERSION_METADATA?.tag;
  const headers = new Headers(req.headers);
  headers.set(ROUTER_VERSION_HEADER, typeof tag === "string" ? tag : "");
  return env.WORKSHOP_BACKEND.fetch(new Request(req, { headers }));
}

/**
 * Where a Workshop browser asks what a fresh request reaches; the copy of VERSION_PATH in
 * workshop-shared. The backend answers its own version, to which a router serving the frontend
 * adds `assets`, the build id of the frontend it serves.
 */
const VERSION_PATH = "/api/version";

/** The file holding the build id, at the root of the assets (ASSETS_BUILD_ID_FILE in scripts/assets-build-id.ts). */
const ASSETS_BUILD_ID_PATH = "/assets-build-id";

/** A build id as scripts/assets-build-id.ts names one. */
const ASSETS_BUILD_ID = /^[0-9a-f]+$/;

/** Answers VERSION_PATH: the backend's answer, with the build id of the frontend `assets` serve. */
async function answerVersion(req: Request, env: Env, assets: Fetcher): Promise<Response> {
  const [backend, build] = await Promise.all([
    forwardToBackend(req, env),
    assets.fetch(new URL(ASSETS_BUILD_ID_PATH, req.url)),
  ]);
  if (!backend.ok) return backend;
  // A build without the file is answered with its index.html, which is no build id.
  const id = build.ok ? (await build.text()).trim() : "";
  return Response.json({ ...await backend.json<object>(), assets: ASSETS_BUILD_ID.test(id) ? id : null },
      { headers: { "Cache-Control": "no-store" } });
}

export default {
  async fetch(req, env) {
    const base = basePath(env);
    if (base === null) {
      return new Response("BASE_PATH must be a path such as /os.", { status: 500 });
    }
    const url = new URL(req.url);
    if (base) {
      if (url.pathname !== base && !url.pathname.startsWith(base + "/")) {
        return new Response("Not Found", { status: 404 });
      }
      url.pathname = url.pathname.slice(base.length) || "/";
    }

    for (const key of Object.keys(env)) {
      if (!key.startsWith("GATEKEEPER_")) continue;
      const suffix = key.slice("GATEKEEPER_".length).toLowerCase().replaceAll("_", "-");
      const prefix = `/gatekeeper/${suffix}`;
      if (url.pathname === prefix || url.pathname.startsWith(prefix + "/")) {
        // A gatekeeper's BASE_URL includes BASE_PATH, and it builds its OAuth redirect URI from
        // it, so it gets the request as it came.
        return (env[key] as Fetcher).fetch(req);
      }
    }

    // The backend and the assets match their routes at the root.
    if (base) req = new Request(url, req);

    if (url.pathname === VERSION_PATH && req.method === "GET" && env.ASSETS) {
      return answerVersion(req, env, env.ASSETS);
    }

    if (url.pathname === "/api" || url.pathname.startsWith("/api/") ||
        url.pathname === "/blueprint-screenshot" ||
        url.pathname.startsWith("/blueprint-screenshot/")) {
      return forwardToBackend(req, env);
    }

    // Note: gatekeeper OAuth redirects land on the gatekeeper Workers themselves, at
    // `/gatekeeper/<name>/oauth` (handled by the loop above) — there are no backend /auth
    // callbacks.

    if (env.ASSETS) {
      return env.ASSETS.fetch(req);
    }

    // Dev only: with no assets binding here, everything else goes to the backend.
    //
    // In `run-local` mode the backend has a static `assets` binding configured (with
    // `run_worker_first` for the API routes), so it serves the pre-built single-page app for these
    // frontend requests. In normal dev mode the backend has no assets and frontend requests aren't
    // expected here -- run the Vite dev server with `pnpm dev-client` and open localhost:3000
    // directly instead. (We don't try to forward to localhost:3000 becaues it doesn't work well:
    // Vite's HMR socket gets disconnected every time wrangler restarts workerd.)
    return forwardToBackend(req, env);
  },

  async email(message, env) {
    if (!env.GATEKEEPER_EMAIL) {
      message.setReject("No email gatekeeper is installed on this instance.");
      return;
    }
    await env.GATEKEEPER_EMAIL.email(message);
  },
} satisfies ExportedHandler<Env>;
