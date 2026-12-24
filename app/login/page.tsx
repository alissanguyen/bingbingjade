import { notFound, redirect } from "next/navigation";
import Image from "next/image";
import type { Metadata } from "next";
import { customerAccountsEnabled } from "@/lib/customer-platform/flags";
import { getCustomerSession } from "@/lib/customer-platform/session";
import { safeNextPath } from "@/lib/customer-platform/validation";
import { LoginClient } from "./LoginClient";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Sign in",
  description: "Sign in or create your BingBing Jade account with a one-time email code.",
  robots: { index: false, follow: false },
};

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  if (!customerAccountsEnabled()) notFound();
  const { next } = await searchParams;
  const nextPath = safeNextPath(next);

  if (await getCustomerSession()) redirect(nextPath);

  return (
    <div className="flex flex-col lg:flex-row lg:min-h-[calc(100vh-5rem)]">
      <div className="w-full lg:w-1/2 flex items-start justify-center lg:justify-end px-6 lg:pl-10 lg:pr-14 xl:pr-20 pt-12 lg:pt-16 pb-12">
        <div className="w-full max-w-md">
          <LoginClient nextPath={nextPath} />
        </div>
      </div>
      <div className="relative hidden sm:block w-full h-72 lg:h-auto lg:w-1/2">
        <Image src="/gallery/IMG_6280.jpg" alt="" fill sizes="(min-width: 1024px) 50vw, 100vw" className="object-cover object-center" priority />
      </div>
    </div>
  );
}
