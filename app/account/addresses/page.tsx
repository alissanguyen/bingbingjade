import type { Metadata } from "next";
import { requireCustomer } from "@/lib/customer-platform/session";
import { listSavedAddresses, pastOrderAddresses } from "@/lib/customer-platform/addresses";
import { ALLOWED_COUNTRIES } from "@/lib/shipping";
import { PageHeader } from "../ui";
import { AddressBookClient } from "./AddressBookClient";

export const metadata: Metadata = { title: "My Addresses" };

export default async function AddressesPage() {
  const session = await requireCustomer("/account/addresses");
  const saved = await listSavedAddresses(session.customer.id);
  const past = await pastOrderAddresses(session.customer.id, saved);

  return (
    <div>
      <PageHeader
        eyebrow="My Account"
        title="My Addresses"
        intro="Save addresses for faster checkout. You can always enter a different address — for a gift, for example — when you check out."
      />
      <AddressBookClient initial={saved} past={past} countries={ALLOWED_COUNTRIES} />
    </div>
  );
}
