import Image from "next/image";
import Link from "next/link";
import { productThumbUrl } from "@/lib/storage";

/** Shown at the original URL of a delisted or archived piece. No price, cart, code or reservation controls. */
export function UnavailableProduct({ name, image }: { name: string; image: string | null }) {
  return (
    <div className="mt-8 mb-16 flex flex-col items-center text-center">
      {image && (
        <div className="relative w-48 sm:w-64 aspect-square overflow-hidden rounded-2xl bg-gray-100 dark:bg-gray-900">
          <Image src={productThumbUrl(image)} alt={name} fill unoptimized className="object-cover opacity-60" sizes="256px" />
        </div>
      )}
      <h1 className="mt-6 text-lg sm:text-2xl font-semibold text-gray-900 dark:text-gray-100">{name}</h1>
      <p className="mt-3 max-w-md text-sm sm:text-base leading-relaxed text-gray-500 dark:text-gray-400">
        This piece is currently unavailable for purchase. Please explore our latest collection of natural jadeite.
      </p>
      <Link href="/products" className="mt-6 rounded-full bg-emerald-700 px-7 py-3 text-sm font-medium text-white hover:bg-emerald-800 transition-colors">
        Explore the collection
      </Link>
    </div>
  );
}
