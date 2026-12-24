/**
 * Where the mobile dock appears. Staff pages keep the plain header; checkout
 * pins its own action bar to the bottom of the screen.
 */
export const STAFF_PREFIXES = [
  "/orders-admin", "/customers-admin", "/edit", "/add", "/admin", "/products-admin", "/vendors", "/profile",
  "/coupons-admin", "/subscribers-admin", "/upload-bingbing-gallery",
];

const NO_DOCK_PREFIXES = [...STAFF_PREFIXES, "/checkout", "/studio"];

export function mobileDockVisible(pathname: string): boolean {
  return !NO_DOCK_PREFIXES.some((p) => pathname === p || pathname.startsWith(p + "/"));
}
