import { getSessionUser, isAdmin, isApproved } from "@/lib/approved-auth";
import { getReviewCount } from "@/lib/listings/review-count";
import { AdminBar } from "./AdminBar";

export async function AdminBarServer() {
  const session = await getSessionUser();
  const profileHref = isAdmin(session)
    ? "/admin"
    : isApproved(session)
    ? "/profile"
    : undefined;
  const reviewCount = isAdmin(session) ? await getReviewCount() : null;
  return (
    <AdminBar
      showUsersLink={isAdmin(session)}
      profileHref={profileHref}
      reviewCount={reviewCount}
    />
  );
}
