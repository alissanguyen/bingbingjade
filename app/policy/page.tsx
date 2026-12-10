import { Accordion } from "@/app/components/Accordion";

const sections = [
  {
    id: "purchasing",
    title: "Purchasing",
    body: "Jade is natural and often one of a kind, so every purchase is subject to these terms. By completing payment, you confirm that you've reviewed the item's photos, videos, description, sizing, price, order type, and estimated timeline, and that you'll contact us within the stated timeframes if anything is wrong.",
  },
  {
    id: "authenticity-guarantee",
    title: "Authenticity & Lifetime Type A Guarantee",
    body: "Every piece we sell is natural jadeite, and pieces sold as Type A are guaranteed for life. We never sell jade that is dyed, bleached, polymer-filled, or chemically enhanced without disclosure. Any treatment is clearly stated before purchase. If an independent lab ever finds that a piece isn't as guaranteed, please send us the report. Once the result is verified (re-certification may be required), we'll provide a refund or another appropriate resolution.",
  },
  {
    id: "certification",
    title: "Certification",
    body: "Pieces can be certified by trusted independent gemological labs. GIA or NGTC certification is available on request for an added fee, and may be included with pieces over $5,000. Timing depends on the piece and the lab.",
  },
  {
    id: "natural-variation",
    title: "Natural Variation",
    body: "Jade is a natural material and can look different depending on lighting, camera, surroundings, and skin tone. We show each piece in multiple photos, videos, and lighting conditions whenever possible. Slight differences in color, glow, translucency, texture, or natural features are part of jade's character and are not considered misrepresentation.",
  },
  {
    id: "sizing-responsibility",
    title: "Sizing",
    body: "We're happy to help with sizing, and sizing guides are available throughout the site. Final size selection is the buyer's responsibility.",
  },
  {
    id: "orders-shipping",
    title: "Order Types & Shipping",
    body: "“Ship Now” pieces are in our U.S. inventory and typically ship within 2–5 business days. “Sourced for You” pieces are special-order pieces from our sourcing network and arrive in about 2–4 weeks, allowing time for sourcing, review, and certification to ensure the highest level of quality control. Standard U.S. shipping is free. Priority Sourcing for Sourced for You items is $100 (plus $10 per additional item) and moves your order to the front of the queue. Delivery estimates may shift due to customs, carriers, holidays, weather, or supplier timelines.",
  },
  {
    id: "shipping-insurance",
    title: "Shipping Insurance & High-Value Orders",
    body: "Shipping insurance is available for an added fee and must be requested before shipment. For high-value pieces, we strongly recommend insurance and signature confirmation. Without them, our options are limited if a package is lost, stolen, or damaged in transit. High-value orders may also require additional verification, wire transfer, or special handling.",
  },
  {
    id: "payment-tax",
    title: "Payment & Tax",
    body: "We accept Stripe (online or by invoice), and Zelle or wire transfer when approved. Processing fees may apply. Sales tax is charged based on the delivery address where required by law.",
  },
  {
    id: "returns-exchanges",
    title: "Returns & Exchanges",
    body: "Ship Now pieces may be returned or exchanged if requested within 48 hours of confirmed delivery. Items must be unworn, unaltered, and in the condition received, with all packaging, certificates, accessories, and gifts. Restocking fee, shipping, and payment processing fees may apply. Items returned worn, damaged, altered, or incomplete may be declined or partially refunded. The following are final sale and can't be returned, exchanged, or cancelled: Sourced for You orders, custom, resized, altered, made-to-order, specially requested, and clearance pieces.",
  },
  {
    id: "damage-claims",
    title: "Damaged or Not-As-Described Items",
    body: "If your item arrives damaged, incorrect, or materially different from what you approved, please contact us within 24 hours of confirmed delivery. Include clear photos of the item, packaging, and shipping label. An unboxing video is strongly recommended and will help speed up your refund process. Material differences include receiving the wrong item, undisclosed major damage, or a clear mismatch with the approved details. Lighting differences, natural variation, personal preference, and size regret don't qualify. We review each claim using our order records, pre-shipment documentation, delivery details, and your evidence. Damage after delivery, such as impact, improper handling, wear, alteration, attempted resizing, or third-party repair, isn't covered.",
  },
  {
    id: "refund-processing",
    title: "Refunds",
    body: "Refunds are issued once the returned item is received, inspected, and confirmed eligible. After an extended period of time, some pieces may require verification or re-certification. Original shipping, return shipping, payment processing, insurance, expedited, certification, and restocking fees may apply.",
  },
  {
    id: "care-services",
    title: "Care & Lifetime Services",
    body: "At BingBing Jade, we support you long after purchase: eligible bead bracelets include complimentary restringing (shipping apply), and we offer polishing and repair for eligible pieces when the work won't compromise the jade. Please send photos for an evaluation first. For high-value pieces, we recommend personal jewelry insurance. Homeowners, renters, or specialty policies often cover accidental damage, loss, or theft.",
  },
  {
    id: "right-to-refuse-service",
    title: "Right to Refuse Service",
    body: "To protect our clients, our team, and our sourcing process, we may decline, limit, or cancel any order or request at our discretion. Reasons may include unverifiable information, payment or fraud concerns, policy misuse, abusive communication, or requests beyond what we can confidently fulfill. If we cancel, we'll issue a refund where applicable.",
  },
];

export default function Returns() {
  return (
    <div className="mx-auto max-w-3xl px-6 py-16">
      <h1 className="text-2xl sm:text-3xl font-bold text-gray-900 dark:text-gray-100">Store Policy</h1>
      <p className="mt-2 text-gray-500 dark:text-gray-400 text-md">
        Your satisfaction is our priority. Here&apos;s everything you need to know about our store policy.
      </p>
      <div className="mt-10">
        <Accordion items={sections.map((s) => ({ id: s.id, heading: s.title, content: s.body }))} />
      </div>

      <p className="mt-2 text-xs italic text-gray-200 dark:text-gray-600">Last revised on 4/28/26.</p>
    </div>
  );
}
