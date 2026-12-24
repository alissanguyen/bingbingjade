import { Skeleton } from "./ui";

export default function AccountLoading() {
  return (
    <div className="space-y-6" aria-busy="true" aria-label="Loading your account">
      <Skeleton className="h-10 w-2/3" />
      <Skeleton className="h-40 w-full" />
      <Skeleton className="h-56 w-full" />
      <Skeleton className="h-32 w-full" />
    </div>
  );
}
