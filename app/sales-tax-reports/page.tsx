import { redirect } from "next/navigation";
import { getSessionUser, isAdmin } from "@/lib/approved-auth";
import { AdminBarServer } from "@/app/components/AdminBarServer";
import { SalesTaxReportsClient } from "./SalesTaxReportsClient";
import { BufferPerformanceCard } from "./BufferPerformanceCard";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Sales & Tax Reports — BingBing Jade Admin",
  robots: "noindex, nofollow",
};

export default async function SalesTaxReportsPage() {
  const session = await getSessionUser();
  if (!session || !isAdmin(session)) {
    redirect("/admin");
  }

  return (
    <>
      <AdminBarServer />
      <SalesTaxReportsClient />
      <BufferPerformanceCard />
    </>
  );
}
