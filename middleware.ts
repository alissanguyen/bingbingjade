import { NextRequest, NextResponse } from "next/server";
import { STAFF_SESSION_COOKIE, verifyStaffToken } from "./lib/staff-session";
import { isSharedDataTestDeployment, testDeploymentAllows, TEST_DEPLOYMENT_REFUSAL } from "./lib/test-environment";

// Runs on the Node.js runtime (not Edge) so it can verify the staff session
// against public.staff_sessions (lib/staff-session.ts) on protected paths.
// Public storefront paths never touch the database here.
export const runtime = "nodejs";

const MAINTENANCE_ENABLED = process.env.MAINTENANCE_MODE === "true";
const RETRY_AFTER_SECONDS = "1800";

// Legacy admin/partner paths — a catalog_contributor session must NOT pass
// these, even though it holds a validly-signed approved_session cookie.
const PARTNER_PROTECTED = [
  "/add",
  "/addvendor",
  "/edit",
  "/editvendor",
  "/vendors",
  "/orders-admin",
  "/products-admin",
  "/customers-admin",
  "/approved-users",
  "/sourcing-admin",
  "/claims-admin"
];

// Isolated employee portal — only a catalog_contributor (or admin) session
// may pass. A partner session must NOT pass.
const EMPLOYEE_PROTECTED = ["/employee"];

const MAINTENANCE_ALLOWED = [
  "/maintenance",
  "/_next",
  "/images",
  "/fonts",
  "/favicon.ico",
  "/robots.txt",
  "/sitemap.xml",
  "/admin",
  "/admin-login",
  "/approved-login",
  "/orders-admin",
  "/products-admin",
  "/customers-admin",
  "/approved-users",
  "/sourcing-admin",
  "/claims-admin",
  "/api",
  "/add",
  "/addvendor",
  "/edit",
  "/editvendor",
  "/vendors",
  "/employee"
];

function isLocalhost(hostname: string) {
  return (
    hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1"
  );
}

function matchesPrefix(pathname: string, prefixes: string[]) {
  return prefixes.some((p) => pathname === p || pathname.startsWith(p + "/"));
}

export async function middleware(request: NextRequest) {
  const { pathname, hostname } = request.nextUrl;

  // Block /studio outside localhost
  if (pathname === "/studio" || pathname.startsWith("/studio/")) {
    if (!isLocalhost(hostname)) {
      return NextResponse.redirect(new URL("/", request.url));
    }
    const res = NextResponse.next();
    res.headers.set("x-pathname", pathname);
    res.headers.set("x-is-studio", "1");
    return res;
  }

  // Preview shares the production database: refuse every state-changing
  // request except the allowlisted, individually guarded ones. Decided from
  // VERCEL_ENV on the server, never from anything the client sends.
  if (isSharedDataTestDeployment() && !testDeploymentAllows(request.method, pathname)) {
    return NextResponse.json(
      { error: TEST_DEPLOYMENT_REFUSAL },
      { status: 403, headers: { "Cache-Control": "no-store", "x-test-deployment": "restricted" } },
    );
  }

  if (MAINTENANCE_ENABLED && !matchesPrefix(pathname, MAINTENANCE_ALLOWED)) {
    const maintenanceUrl = new URL("/maintenance", request.url);
    const res = NextResponse.redirect(maintenanceUrl, 307);
    res.headers.set("Retry-After", RETRY_AFTER_SECONDS);
    res.headers.set("Cache-Control", "no-store");
    res.headers.set("x-pathname", pathname);
    return res;
  }

  const isEmployeePath = matchesPrefix(pathname, EMPLOYEE_PROTECTED);
  const isPartnerPath = matchesPrefix(pathname, PARTNER_PROTECTED);
  const isProtected = isEmployeePath || isPartnerPath;

  // Customer account pages are private per-customer responses: never let a
  // CDN or shared cache store them. (Authentication itself is verified
  // server-side in app/account/layout.tsx — middleware does no DB work, so
  // public storefront pages pay nothing for customer accounts.)
  const isCustomerPrivatePath = matchesPrefix(pathname, ["/account", "/login"]);

  const withCommonHeaders = (res: NextResponse) => {
    res.headers.set("x-pathname", pathname);
    if (isProtected || isCustomerPrivatePath) res.headers.set("Cache-Control", "private, no-store");
    return res;
  };

  if (!isProtected) {
    return withCommonHeaders(NextResponse.next());
  }

  // Server-side session check (revocation, expiry, active status, current
  // credentials). The legacy admin_session / approved_session cookies are
  // ignored. Pages and API routes re-check through getSessionUser().
  const principal = await verifyStaffToken(request.cookies.get(STAFF_SESSION_COOKIE)?.value);

  // Admin passes every protected path, including /employee.
  if (principal?.type === "admin") {
    return withCommonHeaders(NextResponse.next());
  }

  const role = principal?.type === "approved" ? principal.user.role : null;

  // /employee is catalog-contributor-only; the legacy partner-protected
  // paths are partner-only. A validly-signed cookie for the wrong role must
  // not pass either — a catalog contributor must never reach /products-admin,
  // /orders-admin, /vendors, etc., and a partner must never reach /employee.
  const roleAllowed =
    (isEmployeePath && role === "catalog_contributor") ||
    (isPartnerPath && role === "partner");

  if (roleAllowed) {
    return withCommonHeaders(NextResponse.next());
  }

  const loginUrl = new URL(isEmployeePath ? "/approved-login" : "/admin-login", request.url);
  loginUrl.searchParams.set("from", pathname);
  return NextResponse.redirect(loginUrl);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\..*).*)"]
};
